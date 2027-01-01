// A pairing is never lost because its operator has no folder on this computer.
// Real files in a temp folder, the real ECHOCAT server object, the real save
// (main/echocat-pairing.js) and the real load (lib/paired-device-store.js). That
// archiving an operator calls keepDevicesOf first is checked in log-as-test.js.
// Run: node test/paired-device-store-test.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadAll } = require('../lib/paired-device-store');
const { RemoteServer } = require('../lib/remote-server');
const { profileDirName, profileCallFromDirName } = require('../lib/profile-dirs');

let passed = 0;
function test(name, fn) {
  const quiet = console.log; console.log = () => {};
  try { fn(); passed++; quiet('  ok ' + name); }
  catch (e) { console.error('  FAIL ' + name + '\n    ' + (e && e.stack || e)); process.exitCode = 1; }
  finally { console.log = quiet; }
}

const roots = [];

/** One computer: files on disk. start() is POTACAT starting, with the operator the pointer names. */
function computer(calls, active) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-pairs-'));
  roots.push(root);
  const PROFILES_DIR = path.join(root, 'profiles'), ROOT = path.join(root, 'settings.json');
  const profileDir = (c) => path.join(PROFILES_DIR, profileDirName(c));
  const file = (c) => path.join(profileDir(c), 'settings.json');
  const read = (p, f) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return f; } };
  const write = (p, o) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o)); };
  for (const c of calls) write(file(c), { myCallsign: c, grid: 'FN20' });
  write(ROOT, { activeProfile: active });
  const pc = { root, profileDir, file, read, write, log: [], rows: (c) => read(file(c), {}).pairedDevices || [],
    remove: (c) => fs.rmSync(profileDir(c), { recursive: true }),
    point: (c) => write(ROOT, { activeProfile: c }) };
  pc.start = ({ server = true } = {}) => {
    const call = read(ROOT, {}).activeProfile;
    const settings = { ...read(file(call), {}), activeProfile: call };
    const saveSettings = (s) => { const { activeProfile, ...profile } = s; write(ROOT, { activeProfile }); write(file(activeProfile), profile); };
    const hooks = [];
    const pairing = require('../main/echocat-pairing')({
      onRemoteServer: (fn) => hooks.push(fn), getSettings: () => settings, saveSettings, getWin: () => null,
      profileDir, profileSettingsPath: file, _readJsonSafe: read, _writeJsonAtomic: write,
    });
    const archive = (c) => {
      pairing.keepDevicesOf(c);
      const dest = path.join(PROFILES_DIR, '_archived', profileDirName(c));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(profileDir(c), dest);
      return { archivedAs: dest };
    };
    if (!server) return { settings, archive };
    const rs = new RemoteServer();
    rs.on('log', (l) => pc.log.push(String(l)));
    hooks.forEach((h) => h(rs));
    const operators = fs.readdirSync(PROFILES_DIR).filter((n) => !n.startsWith('_')).map(profileCallFromDirName);
    rs.setPairedDevices(loadAll(operators, (c) => read(file(c), {}).pairedDevices, () => read(ROOT, {}).pairedDevices));
    return { rs, settings, archive,
      ids: () => rs.exportPairedDevices().map((d) => d.id).sort(),
      change: () => rs.emit('paired-devices-changed', rs.listPairedDevices()) }; // what each connecting phone causes
  };
  return pc;
}
/** Two operators, a phone each, K1AAA active again. */
function twoPhones() {
  const pc = computer(['K1AAA', 'K2BBB'], 'K1AAA');
  const a = pc.start().rs.mintPairedDevice({ deviceName: 'Phone A' });
  pc.point('K2BBB');
  const b = pc.start().rs.mintPairedDevice({ deviceName: 'Phone B' });
  pc.point('K1AAA');
  return { pc, a, b };
}

test('two operators with a phone each: each phone stays in its own operator\'s file', () => {
  const { pc, a, b } = twoPhones();
  const run = pc.start();
  run.change();
  assert.deepStrictEqual(run.ids(), [a.id, b.id].sort());
  assert.deepStrictEqual(pc.rows('K1AAA').map((d) => d.id), [a.id]);
  assert.deepStrictEqual(pc.rows('K2BBB').map((d) => d.id), [b.id]);
  assert.deepStrictEqual(pc.log, []);
});

test('the operator\'s folder is gone: the phone is still paired after a restart, unchanged', () => {
  const { pc, a, b } = twoPhones();
  const run = pc.start();
  const before = { ...run.rs.exportPairedDevices().find((d) => d.id === b.id) };
  pc.remove('K2BBB');
  run.change(); run.change();
  assert.ok(!fs.existsSync(pc.profileDir('K2BBB')), 'the folder is not made again');
  const again = pc.start();
  assert.deepStrictEqual(again.ids(), [a.id, b.id].sort());
  const after = again.rs.exportPairedDevices().find((d) => d.id === b.id);
  assert.deepStrictEqual({ ...after }, before, 'same token, expiry, trust and operator');
  assert.strictEqual(after.trusted, false);
  assert.strictEqual(after.accountLinked, false);
  assert.ok(after.expiresAt > Date.now(), 'it still expires');
  assert.strictEqual(after.profileCallsign, 'K2BBB', 'not turned into the other operator\'s phone');
  assert.strictEqual(pc.log.length, 1, 'said once');
  for (const secret of [b.token, b.id, b.name]) assert.ok(!pc.log[0].includes(secret));
});

test('operator archived in the app: the phone stays paired, also when POTACAT closes at once', () => {
  for (const server of [true, false]) {
    const { pc, a, b } = twoPhones();
    pc.start({ server }).archive('K2BBB');
    assert.ok(!fs.existsSync(pc.profileDir('K2BBB')));
    assert.deepStrictEqual(pc.start().ids(), [a.id, b.id].sort(), 'server ' + server);
  }
});

test('archived, then the phone is revoked, then the folder is put back: still revoked', () => {
  const { pc, a, b } = twoPhones();
  const run = pc.start();
  const { archivedAs } = run.archive('K2BBB');
  assert.ok(run.rs.revokeDevice(b.id));
  fs.renameSync(archivedAs, pc.profileDir('K2BBB'));
  assert.deepStrictEqual(pc.start().ids(), [a.id]);
});

test('archived, then the folder is put back: the phone goes back to its own operator', () => {
  const { pc, a, b } = twoPhones();
  const { archivedAs } = pc.start().archive('K2BBB');
  fs.renameSync(archivedAs, pc.profileDir('K2BBB'));
  pc.start().change();
  assert.deepStrictEqual(pc.rows('K2BBB').map((d) => d.id), [b.id]);
  assert.deepStrictEqual(pc.rows('K1AAA').map((d) => d.id), [a.id]);
});

test('operator switched while a phone has no folder: kept once, with the operator now active', () => {
  const pc = computer(['K1AAA', 'K2BBB', 'K3CCC'], 'K2BBB');
  const b = pc.start().rs.mintPairedDevice({ deviceName: 'Phone B' });
  pc.point('K1AAA');
  const run = pc.start();
  pc.remove('K2BBB'); run.change();
  pc.point('K3CCC');
  const next = pc.start();
  next.change();
  assert.deepStrictEqual(pc.rows('K3CCC').map((d) => d.id), [b.id]);
  assert.deepStrictEqual(pc.rows('K1AAA'), [], 'no old copy left behind');
  next.rs.revokeDevice(b.id);
  assert.deepStrictEqual(pc.start().ids(), []);
});

test('revoking the only phone of an operator who is not active lasts past a restart', () => {
  const { pc, a, b } = twoPhones();
  pc.start().rs.revokeDevice(b.id);
  assert.deepStrictEqual(pc.rows('K2BBB'), []);
  assert.deepStrictEqual(pc.start().ids(), [a.id]);
  assert.strictEqual(pc.read(pc.file('K2BBB'), {}).grid, 'FN20', 'the rest of the file is untouched');
});

test('an expired pairing stays expired', () => {
  const { pc, b } = twoPhones();
  const s = pc.read(pc.file('K2BBB'), {}); s.pairedDevices[0].expiresAt = 1000; pc.write(pc.file('K2BBB'), s);
  const run = pc.start();
  pc.remove('K2BBB'); run.change();
  assert.strictEqual(pc.start().rs.exportPairedDevices().find((d) => d.id === b.id).expiresAt, 1000);
});

test('a Guest Pass session is not saved as a pairing', () => {
  const pc = computer(['K1AAA'], 'K1AAA');
  const run = pc.start();
  run.rs._clients.add({ readyState: 1, _authenticated: true, _passSession: { code: 'PASS' } });
  run.change();
  assert.deepStrictEqual(pc.rows('K1AAA'), []);
  run.rs._clients.clear();
});

test('a file that cannot be read at start is not emptied', () => {
  const { pc } = twoPhones();
  const good = fs.readFileSync(pc.file('K2BBB'), 'utf8');
  fs.writeFileSync(pc.file('K2BBB'), good.slice(0, -5));
  const run = pc.start();
  fs.writeFileSync(pc.file('K2BBB'), good); // readable again
  run.change();
  assert.strictEqual(fs.readFileSync(pc.file('K2BBB'), 'utf8'), good);
});

test('rows saved by older versions load as before', () => {
  const pc = computer(['K1AAA', 'K2BBB'], 'K1AAA');
  const old = { id: 'old1', name: 'Old phone', token: 't-old', addedAt: '2026-01-01T00:00:00Z', lastSeen: null };
  pc.write(pc.file('K2BBB'), { myCallsign: 'K2BBB', pairedDevices: [old] });
  const run = pc.start();
  run.change();
  const d = pc.rows('K2BBB')[0];
  assert.deepStrictEqual(d, { ...old, profileCallsign: 'K2BBB', expiresAt: null, accountLinked: false, trusted: true });
  assert.deepStrictEqual(pc.rows('K1AAA'), []);
});

for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
console.log(`\n${passed} passed${process.exitCode ? ', with failures' : ''}`);
