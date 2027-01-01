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
const { createRevokedPairings, FILE_NAME, RETRY_MS } = require('../lib/revoked-pairings');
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
  const broken = { read: new Set(), write: new Set() }; // operators whose file another program holds
  const held = (set, p) => [...set].some((c) => file(c) === p);
  const read = (p, f) => { if (held(broken.read, p)) return f; try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return f; } };
  const write = (p, o) => { if (held(broken.write, p)) throw Object.assign(new Error('EPERM: ' + p), { code: 'EPERM' }); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o)); };
  for (const c of calls) write(file(c), { myCallsign: c, grid: 'FN20' });
  write(ROOT, { activeProfile: active });
  const pc = { root, broken, revokedFile: path.join(PROFILES_DIR, FILE_NAME), profileDir, file, read, write, log: [], rows: (c) => read(file(c), {}).pairedDevices || [],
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
    rs.setPairedDevices(loadAll(operators, (c) => read(file(c), {}).pairedDevices, () => read(ROOT, {}).pairedDevices, pairing.revokedIds()));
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

/** The log holds nothing of a device that should stay private, and no folder name. */
function logIsClean(pc, ...devs) {
  for (const l of pc.log) for (const s of [pc.root, ...devs.flatMap((d) => [d.token, d.id, d.name])]) assert.ok(!l.includes(s), l);
}

test('a revoke holds when the operator\'s file cannot be written or read, and is taken out later', () => {
  for (const how of ['write', 'read']) {
    const { pc, a, b } = twoPhones();
    const run = pc.start();
    pc.broken[how].add('K2BBB');
    run.rs.revokeDevice(b.id);
    pc.broken[how].clear();
    assert.strictEqual(pc.rows('K2BBB').length, 1, how + ': the old row is still on disk');
    assert.strictEqual(pc.log.filter((l) => /K2BBB could not be used/.test(l)).length, 1, how + ': said');
    logIsClean(pc, a, b);
    const next = pc.start();
    assert.deepStrictEqual(next.ids(), [a.id], how + ': still revoked after a restart');
    next.change();
    assert.deepStrictEqual(pc.rows('K2BBB'), [], how + ': tried again');
  }
});

test('archiving does not bring back a revoke that could not be written', () => {
  for (const server of [true, false]) {
    const { pc, a, b } = twoPhones();
    const run = pc.start();
    pc.broken.write.add('K2BBB');
    run.rs.revokeDevice(b.id);
    pc.broken.write.clear();
    const { archivedAs } = pc.start({ server }).archive('K2BBB');
    assert.deepStrictEqual(pc.rows('K1AAA').map((d) => d.id), [a.id]);
    assert.ok(!fs.readFileSync(path.join(archivedAs, 'settings.json'), 'utf8').includes(b.id));
    assert.deepStrictEqual(pc.start().ids(), [a.id]);
  }
});

test('the list of revoked devices holds ids only; not saved: said, tried again, then it holds', () => {
  const { pc, a, b } = twoPhones();
  const run = pc.start();
  fs.mkdirSync(pc.revokedFile + '.tmp'); // the save fails
  pc.broken.write.add('K2BBB');
  run.rs.revokeDevice(b.id);
  assert.ok(!fs.existsSync(pc.revokedFile));
  run.change();
  assert.strictEqual(pc.log.filter((l) => /could not be saved/.test(l)).length, 1, 'said once');
  fs.rmdirSync(pc.revokedFile + '.tmp');
  run.change(); // the next phone to connect
  assert.ok(/is saved now/.test(pc.log[pc.log.length - 1]));
  logIsClean(pc, a, b);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(pc.revokedFile, 'utf8')), { ids: [b.id] });
  pc.broken.write.clear();
  assert.deepStrictEqual(pc.start().ids(), [a.id]);
});

test('the list of revoked devices is saved again by itself, and a damaged one comes from its copy', () => {
  const { pc } = twoPhones();
  const real = global.setTimeout, waits = [];
  global.setTimeout = (fn, ms) => { waits.push({ fn, ms }); return { unref() {} }; };
  try {
    const list = createRevokedPairings(pc.revokedFile, () => {});
    fs.mkdirSync(pc.revokedFile + '.tmp');
    list.add('one');
    assert.deepStrictEqual(waits.map((w) => w.ms), [RETRY_MS]);
    waits[0].fn();
    assert.strictEqual(waits.length, 2, 'and again');
    fs.rmdirSync(pc.revokedFile + '.tmp');
    waits[1].fn();
    assert.strictEqual(waits.length, 2, 'saved: no more tries');
  } finally { global.setTimeout = real; }
  fs.writeFileSync(pc.revokedFile, '{"ids":["o');
  assert.deepStrictEqual([...createRevokedPairings(pc.revokedFile, () => {}).ids()], ['one']);
});

test('a list of revoked devices that cannot be read is never written over', () => {
  const { pc } = twoPhones();
  createRevokedPairings(pc.revokedFile, () => {}).add('one');
  fs.rmSync(pc.revokedFile + '.bak');
  const real = fs.readFileSync, lines = [];
  const list = createRevokedPairings(pc.revokedFile, (l) => lines.push(l));
  fs.readFileSync = (p, ...a) => { if (p === pc.revokedFile) throw Object.assign(new Error(), { code: 'EBUSY' }); return real(p, ...a); };
  try { list.add('two'); } finally { fs.readFileSync = real; }
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(pc.revokedFile, 'utf8')).ids, ['one']);
  assert.strictEqual(lines.length, 1);
  list.save();
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(pc.revokedFile, 'utf8')).ids.sort(), ['one', 'two']);
});

test('the list of revoked devices could not be read at start: the device is out again at the next change', () => {
  const { pc, a, b } = twoPhones();
  const run = pc.start();
  pc.broken.write.add('K2BBB'); run.rs.revokeDevice(b.id); pc.broken.write.clear();
  const list = fs.readFileSync(pc.revokedFile);
  for (const f of [pc.revokedFile, pc.revokedFile + '.bak']) { fs.rmSync(f); fs.mkdirSync(f); }
  const next = pc.start();
  assert.deepStrictEqual(next.ids(), [a.id, b.id].sort());
  for (const f of [pc.revokedFile, pc.revokedFile + '.bak']) fs.rmdirSync(f);
  fs.writeFileSync(pc.revokedFile, list);
  next.change();
  assert.deepStrictEqual(next.ids(), [a.id]);
  assert.deepStrictEqual(pc.rows('K2BBB'), []);
});

test('archiving moves the row exactly, and the server\'s copy wins over the file\'s', () => {
  const { pc, b } = twoPhones();
  const run = pc.start();
  run.change();
  const live = run.rs.exportPairedDevices().find((d) => d.id === b.id);
  live.expiresAt += 5000; live.lastSeen = '2026-12-31T00:00:00.000Z'; live.name = 'Renamed'; // newer than the file
  run.archive('K2BBB');
  const row = pc.rows('K1AAA').find((d) => d.id === b.id);
  assert.deepStrictEqual(row, { ...live });
  assert.strictEqual(row.trusted, false);
  assert.ok(row.expiresAt > Date.now());
});

test('archiving with the server off moves the file\'s row exactly, stamped with its operator', () => {
  const { pc, b } = twoPhones();
  const row = { ...pc.rows('K2BBB')[0] };
  assert.ok(!row.profileCallsign && row.expiresAt > Date.now() && row.trusted === false, 'a limited pairing, not stamped yet');
  pc.start({ server: false }).archive('K2BBB');
  assert.deepStrictEqual(pc.rows('K1AAA').find((d) => d.id === b.id), { ...row, profileCallsign: 'K2BBB' });
});

test('an operator\'s folder is back with a damaged settings file: the phone is kept with the active operator', () => {
  const { pc, a, b } = twoPhones();
  const run = pc.start();
  fs.writeFileSync(pc.file('K2BBB'), '{"myCall');
  run.change(); run.change();
  assert.strictEqual(fs.readFileSync(pc.file('K2BBB'), 'utf8'), '{"myCall', 'the damaged file is not replaced');
  assert.strictEqual(pc.log.filter((l) => /K2BBB could not be used/.test(l)).length, 1);
  logIsClean(pc, a, b);
  const next = pc.start();
  assert.deepStrictEqual(next.ids(), [a.id, b.id].sort());
  pc.write(pc.file('K2BBB'), { myCallsign: 'K2BBB' }); // repaired
  next.change();
  assert.deepStrictEqual(pc.rows('K2BBB').map((d) => d.id), [b.id]);
  assert.deepStrictEqual(pc.rows('K1AAA').map((d) => d.id), [a.id]);
});

test('the only saved copy is with a third operator when that file is damaged: not lost', () => {
  const pc = computer(['K1AAA', 'K2BBB', 'K3CCC'], 'K2BBB');
  const b = pc.start().rs.mintPairedDevice({ deviceName: 'Phone B' });
  pc.point('K1AAA');
  const run = pc.start();
  fs.writeFileSync(pc.file('K2BBB'), '{"myCall'); run.change(); // now kept with K1AAA
  pc.point('K3CCC');
  pc.start().change();
  assert.deepStrictEqual(pc.rows('K3CCC').map((d) => d.id), [b.id]);
  assert.deepStrictEqual(pc.rows('K1AAA'), []);
  assert.deepStrictEqual(pc.start().ids(), [b.id]);
});

test('two copies: the one kept with the active operator is newer than the one in the file that could not be written', () => {
  const { pc, b } = twoPhones();
  const run = pc.start();
  pc.broken.write.add('K2BBB');
  run.rs.setDeviceTrusted(b.id, true); run.rs.setDeviceTrusted(b.id, false); run.rs.renameDevice(b.id, 'Renamed');
  pc.broken.write.clear();
  assert.strictEqual(pc.start().rs.exportPairedDevices().find((d) => d.id === b.id).name, 'Renamed');
  pc.write(pc.file('K9ZZZ'), pc.read(pc.file('K1AAA'), {})); // read after the older copy, not before: the same
  pc.remove('K1AAA');
  assert.strictEqual(pc.start().rs.exportPairedDevices().find((d) => d.id === b.id).name, 'Renamed');
});

for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
console.log(`\n${passed} passed${process.exitCode ? ', with failures' : ''}`);
