// A pairing is never lost because its operator has no folder on this computer.
// Real files in a temp folder, the real ECHOCAT server object, the real save
// (main/echocat-pairing.js) and the real load (lib/paired-device-store.js). That
// archiving an operator calls unpairOnArchive around the move is checked in log-as-test.js.
// Run: node test/paired-device-store-test.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadAll, archiveNote } = require('../lib/paired-device-store');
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
    let rs = null;
    const archive = (c, { fails = false } = {}) => { // as archiveProfile in main.js
      const unpair = pairing.unpairOnArchive(c, rs);
      if (fails) return { ok: false };
      const dest = path.join(PROFILES_DIR, '_archived', profileDirName(c));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(profileDir(c), dest);
      unpair();
      return { ok: true, archivedAs: dest };
    };
    const notes = () => pairing.archiveNotes(rs);
    if (!server) return { settings, archive, notes };
    rs = new RemoteServer();
    rs.on('log', (l) => pc.log.push(String(l)));
    hooks.forEach((h) => h(rs));
    const operators = fs.readdirSync(PROFILES_DIR).filter((n) => !n.startsWith('_')).map(profileCallFromDirName);
    rs.setPairedDevices(loadAll(operators, (c) => read(file(c), {}).pairedDevices, () => read(ROOT, {}).pairedDevices, pairing.revokedIds()));
    return { rs, settings, archive, notes,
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

test('a folder taken away by hand and put back: the phone is kept, then goes back to its own operator', () => {
  const { pc, a, b } = twoPhones();
  const away = path.join(pc.root, 'away');
  const run = pc.start();
  fs.renameSync(pc.profileDir('K2BBB'), away); run.change();
  assert.deepStrictEqual(pc.start().ids(), [a.id, b.id].sort());
  fs.renameSync(away, pc.profileDir('K2BBB'));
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

/** A connected device's socket, as the server holds it. */
function connect(rs, extra) {
  const ws = { readyState: 1, _authenticated: true, _socket: { remoteAddress: '127.0.0.1' }, sent: [], closed: null, ...extra };
  ws.send = (m) => ws.sent.push(JSON.parse(m));
  ws.close = (code) => { ws.closed = code; ws.readyState = 2; };
  rs._clients.add(ws);
  rs._client = rs._client || ws;
  return ws;
}

test('archiving an operator unpairs their phones, for good: also after the folder is put back', () => {
  for (const server of [true, false]) {
    const { pc, a, b } = twoPhones();
    const run = pc.start({ server });
    const { archivedAs } = run.archive('K2BBB');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(pc.revokedFile, 'utf8')).ids, [b.id], 'on the list, server ' + server);
    if (server) assert.deepStrictEqual(run.ids(), [a.id], 'at once');
    assert.deepStrictEqual(pc.start().ids(), [a.id]);
    fs.renameSync(archivedAs, pc.profileDir('K2BBB'));
    const back = pc.start();
    assert.deepStrictEqual(back.ids(), [a.id], 'the operator is back, the phone is not');
    pc.point('K2BBB');
    const c = pc.start().rs.mintPairedDevice({ deviceName: 'Phone B' });
    assert.deepStrictEqual(pc.start().ids(), [a.id, c.id].sort(), 'paired again, it stays');
    logIsClean(pc, a, b, c);
  }
});

test('archiving drops that operator\'s connected phones at once, all of them, and nobody else', () => {
  const { pc, a, b } = twoPhones();
  pc.point('K2BBB');
  const b2 = pc.start().rs.mintPairedDevice({ deviceName: 'Tablet B' });
  pc.point('K1AAA');
  const run = pc.start();
  run.rs.setMultiClient(true);
  const dev = (d) => run.rs.exportPairedDevices().find((x) => x.id === d.id);
  const guest = connect(run.rs, { _passSession: { code: 'PASS' } });
  const mine = connect(run.rs, { _pairedDevice: dev(a) });
  const theirs = [b, b2].map((d) => connect(run.rs, { _pairedDevice: dev(d) }));
  run.archive('K2BBB');
  for (const ws of theirs) {
    assert.strictEqual(ws.closed, 4004);
    assert.strictEqual(ws._authenticated, false);
    assert.ok(ws.sent.some((m) => m.type === 'revoked'));
  }
  for (const ws of [mine, guest]) {
    assert.strictEqual(ws.closed, null);
    assert.strictEqual(ws._authenticated, true);
    assert.ok(!ws.sent.some((m) => m.type === 'revoked'));
  }
  assert.deepStrictEqual(run.ids(), [a.id]);
  run.rs._clients.clear(); run.rs._client = null;
});

test('an archive that fails unpairs nothing', () => {
  const { pc, a, b } = twoPhones();
  const run = pc.start();
  const ws = connect(run.rs, { _pairedDevice: run.rs.exportPairedDevices().find((d) => d.id === b.id) });
  run.archive('K2BBB', { fails: true });
  assert.strictEqual(ws.closed, null);
  run.rs._clients.clear(); run.rs._client = null;
  assert.ok(!fs.existsSync(pc.revokedFile));
  assert.deepStrictEqual(run.ids(), [a.id, b.id].sort());
  assert.deepStrictEqual(pc.start().ids(), [a.id, b.id].sort());
});

test('archiving an operator whose phone was kept with the active operator unpairs it too', () => {
  for (const server of [true, false]) {
    const { pc, a, b } = twoPhones();
    const first = pc.start();
    fs.writeFileSync(pc.file('K2BBB'), '{"myCall'); first.change();
    assert.deepStrictEqual(pc.rows('K1AAA').map((d) => d.id).sort(), [a.id, b.id].sort());
    pc.start({ server }).archive('K2BBB');
    assert.deepStrictEqual(pc.rows('K1AAA').map((d) => d.id), [a.id], 'server ' + server);
    assert.deepStrictEqual(pc.start().ids(), [a.id]);
  }
});

test('archiving unpairs a phone the server did not know: its file could not be read at start', () => {
  const { pc, a, b } = twoPhones();
  pc.broken.read.add('K2BBB');
  const run = pc.start();
  pc.broken.read.clear();
  assert.deepStrictEqual(run.ids(), [a.id]);
  const { archivedAs } = run.archive('K2BBB');
  fs.renameSync(archivedAs, pc.profileDir('K2BBB'));
  assert.deepStrictEqual(pc.start().ids(), [a.id]);
  assert.ok(pc.revokedFile && fs.readFileSync(pc.revokedFile, 'utf8').includes(b.id));
});

test('archiving also unpairs a phone saved only in the root settings; other operators\' and unmarked ones stay', () => {
  for (const server of [true, false]) {
    const { pc, a, b } = twoPhones();
    const row = (id, call) => ({ id, name: id, token: 't-' + id, expiresAt: null, accountLinked: false, trusted: false, ...(call && { profileCallsign: call }) });
    const root = path.join(pc.root, 'settings.json');
    const rows = [row('r-theirs', 'K2BBB'), row('r-active', 'K1AAA'), row('r-other', 'K3CCC'), row('r-none')];
    pc.write(root, { activeProfile: 'K1AAA', pairedDevices: rows });
    const run = pc.start({ server });
    assert.ok(run.notes().K2BBB.startsWith('2 phones'), 'counted, server ' + server);
    run.archive('K2BBB');
    assert.ok(JSON.parse(fs.readFileSync(pc.revokedFile, 'utf8')).ids.sort().join() === [b.id, 'r-theirs'].sort().join());
    if (!server) pc.write(root, { activeProfile: 'K1AAA', pairedDevices: rows }); // whatever the file still says
    assert.deepStrictEqual(pc.start().ids(), [a.id, 'r-active', 'r-other', 'r-none'].sort());
  }
});

test('an unmarked row is never taken for the archived operator\'s, even with the operator pointer lost', () => {
  const { pc, a, b } = twoPhones();
  const run = pc.start();
  const c = run.rs.mintPairedDevice({ deviceName: 'New phone' }); // not marked until the next start
  run.settings.activeProfile = ''; run.settings.myCallsign = 'K2BBB';
  run.archive('K2BBB');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(pc.revokedFile, 'utf8')).ids, [b.id]);
  assert.deepStrictEqual(run.ids(), [a.id, c.id].sort());
});

test('another operator\'s phone whose only copy is in the archived file is moved exactly, not unpaired', () => {
  for (const server of [true, false]) {
    const pc = computer(['K1AAA', 'K2BBB', 'K3CCC'], 'K2BBB');
    const b = pc.start().rs.mintPairedDevice({ deviceName: 'Phone B' });
    pc.point('K1AAA');
    const run = pc.start();
    pc.remove('K2BBB'); run.change(); // now kept with K1AAA
    const row = pc.rows('K1AAA')[0];
    pc.point('K3CCC');
    pc.start({ server }).archive('K1AAA');
    assert.deepStrictEqual(pc.rows('K3CCC'), [row], 'server ' + server);
    assert.ok(row.id === b.id && row.trusted === false && row.expiresAt > Date.now() && row.profileCallsign === 'K2BBB');
    assert.deepStrictEqual(pc.start().ids(), [b.id]);
  }
});

test('an old copy of a phone that is saved with its own operator does not replace it', () => {
  const { pc, b } = twoPhones();
  const s = pc.read(pc.file('K3CCC'), { myCallsign: 'K3CCC' });
  s.pairedDevices = [{ ...pc.rows('K2BBB')[0], profileCallsign: 'K2BBB', name: 'Old name' }];
  pc.write(pc.file('K3CCC'), s);
  pc.start({ server: false }).archive('K3CCC');
  assert.ok(!pc.rows('K1AAA').some((d) => d.id === b.id));
  assert.strictEqual(pc.start().rs.exportPairedDevices().find((d) => d.id === b.id).name, 'Phone B');
});

test('the Archive question counts that operator\'s devices, and says nothing when there are none', () => {
  const { pc } = twoPhones();
  pc.write(pc.file('K3CCC'), { myCallsign: 'K3CCC' });
  for (const server of [true, false]) {
    const notes = pc.start({ server }).notes();
    assert.strictEqual(notes.K2BBB, '1 phone or other device is paired with this operator. Archiving unpairs it now. If this operator comes back, it must be paired again.');
    assert.strictEqual(notes.K3CCC, undefined);
  }
  assert.strictEqual(archiveNote(2), '2 phones or other devices are paired with this operator. Archiving unpairs them now. If this operator comes back, they must be paired again.');
  assert.strictEqual(archiveNote(0), '');
});

test('a folder archived by an older version is left as it is: put back, its phones are paired as before', () => {
  const { pc, a, b } = twoPhones();
  const old = path.join(pc.root, 'profiles', '_archived', 'K2BBB-2026');
  fs.mkdirSync(path.dirname(old));
  fs.renameSync(pc.profileDir('K2BBB'), old); // what it did: move the folder, nothing else
  const run = pc.start(); // the new version
  assert.deepStrictEqual(run.ids(), [a.id]); run.change();
  fs.renameSync(old, pc.profileDir('K2BBB'));
  assert.deepStrictEqual(pc.start().ids(), [a.id, b.id].sort());
});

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
    pc.start({ server }).archive('K2BBB');
    assert.deepStrictEqual(pc.rows('K1AAA').map((d) => d.id), [a.id]);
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
