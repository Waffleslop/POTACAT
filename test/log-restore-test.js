'use strict';
// Import Log with one of our own backups (#1541): a corrected contact is not
// doubled, and a contact deleted from the Cloud comes back for good. The real
// import, the real log and the real Cloud merge; the Cloud itself is played
// here, after cloud routes/sync.js. Nothing goes over the network.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, after } = require('node:test');
const Module = require('module');
const load = Module._load;
const handlers = {}; // of the station made last
Module._load = function (request, ...rest) {
  if (request === 'electron') return { ipcMain: { handle: (name, fn) => { handlers[name] = fn; }, on() {} }, dialog: {}, shell: {} };
  return load.call(this, request, ...rest);
};
const { registerCloudIpc } = require('../lib/cloud-ipc');
const CloudDeletedIds = require('../lib/cloud-deleted-ids');
const QsoLog = require('../lib/qso-log');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'log-restore-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const contact = (call, time) => ({ CALL: call, QSO_DATE: '20261230', TIME_ON: time, BAND: '20m', MODE: 'CW', FREQ: '14.030' });
let n = 0;

function station({ signedIn = true, dir = path.join(root, 's' + (++n)) } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const logPath = path.join(dir, 'log.adi');
  const settings = { activeProfile: 'N0CALL' };
  if (signedIn) Object.assign(settings, { cloudAccessToken: 'made-up', cloudUser: { id: 'u1' } });
  const cloud = registerCloudIpc({
    app: { getPath: () => dir }, getSettings: () => settings, saveSettings() {}, getLogPath: () => logPath,
    loadWorkedQsos() {}, sendToRenderer() {}, log() {},
  });
  const { mutateQsoLog, importQsoRecords } = require('../main/logbook-records')({
    qsoLogPath: () => logPath, qsoLogSink: cloud.recordLogChanges, scheduleEventBoardRescan() {}, wasDeleted: (id) => cloud.journal.deletedIds.has(id),
  });
  return { dir, logPath, cloud, mutateQsoLog, importQsoRecords, read: () => QsoLog.readLog(logPath) };
}
const calls = (s) => s.read().map((q) => q.CALL).sort();

/** The Cloud's answer to a push: a deleted id stays deleted at the same or a lower version. */
function push(rows, s) {
  for (const e of s.cloud.journal.getAll()) {
    const row = rows.get(e.uuid);
    if (!row) rows.set(e.uuid, { uuid: e.uuid, adifFields: e.adifFields, version: e.version, isDeleted: e.action === 'delete' });
    else if (e.version > row.version) Object.assign(row, { adifFields: e.adifFields, version: e.version, isDeleted: e.action === 'delete' });
  }
  s.cloud.journal.clear();
}
const fullPull = (rows, s) => s.cloud.getSyncCallbacks().onPulled([...rows.values()].map((r) => ({ ...r })));

test('a contact corrected after the backup is not doubled, and keeps its correction', () => {
  const s = station();
  s.importQsoRecords([contact('K1TST', '1200'), contact('W1AWW', '1210')]);
  const backup = s.read();
  s.mutateQsoLog((q) => { q[1].CALL = 'W1AW'; });
  const r = s.importQsoRecords([], { backup });
  assert.deepEqual([r.imported, r.skipped, r.updated], [0, 2, 0]);
  assert.deepEqual(calls(s), ['K1TST', 'W1AW']);
});

test('any other import is as before: the id does not count', () => {
  const s = station();
  s.importQsoRecords([contact('W1AWW', '1210')]);
  const file = s.read();
  s.mutateQsoLog((q) => { q[0].CALL = 'W1AW'; });
  assert.equal(s.importQsoRecords(file).imported, 1);
});

test('two backups with one contact, corrected in between: the newer one counts, once', () => {
  const s = station();
  const id = '11111111-1111-4111-8111-111111111111';
  const r = s.importQsoRecords([], { backup: [{ ...contact('W1AW', '1210'), APP_POTACAT_UUID: id }, { ...contact('W1AWW', '1210'), APP_POTACAT_UUID: id }] });
  assert.equal(r.imported, 1);
  assert.deepEqual(calls(s), ['W1AW']);
});

test('deleted while signed in, sent, then brought back: it stays after a full sync, and the Cloud has it', async () => {
  const s = station();
  const rows = new Map();
  s.importQsoRecords([contact('K1TST', '1200'), contact('W1AW', '1210')]);
  const backup = s.read();
  push(rows, s);
  s.mutateQsoLog((q) => q.filter((r) => r.CALL !== 'W1AW'));
  push(rows, s);
  assert.equal([...rows.values()].filter((r) => r.isDeleted).length, 1);
  // POTACAT was started again since.
  const later = station({ dir: s.dir });
  assert.equal(later.importQsoRecords([], { backup }).imported, 1);
  push(rows, later);
  await fullPull(rows, later);
  assert.deepEqual(calls(later), ['K1TST', 'W1AW']);
  assert.deepEqual([...rows.values()].filter((r) => !r.isDeleted).map((r) => r.adifFields.CALL).sort(), ['K1TST', 'W1AW']);
});

test('deleted on another device and pulled as deleted: the same', async () => {
  const s = station();
  const rows = new Map();
  s.importQsoRecords([contact('W1AW', '1210')]);
  const backup = s.read();
  push(rows, s);
  Object.assign([...rows.values()][0], { isDeleted: true, version: 2 });
  await fullPull(rows, s);
  assert.deepEqual(calls(s), []);
  s.importQsoRecords([], { backup });
  push(rows, s);
  await fullPull(rows, s);
  assert.deepEqual(calls(s), ['W1AW']);
});

test('a lost log: contacts alive in the Cloud keep their id, so nothing doubles', async () => {
  const s = station();
  const rows = new Map();
  s.importQsoRecords([contact('K1TST', '1200'), contact('W1AWW', '1210')]);
  const backup = s.read();
  push(rows, s);
  s.mutateQsoLog((q) => { q[1].CALL = 'W1AW'; }); // corrected after the backup
  push(rows, s);
  fs.unlinkSync(s.logPath);
  s.importQsoRecords([], { backup });
  assert.deepEqual(s.read().map((q) => q.APP_POTACAT_UUID), backup.map((q) => q.APP_POTACAT_UUID));
  push(rows, s);
  await fullPull(rows, s);
  assert.equal(rows.size, 2);
  assert.deepEqual(calls(s), ['K1TST', 'W1AW'], 'the correction comes back from the Cloud');
});

test('Import Log itself: a backup file is read as one, the newest first; an .adi file is not', async () => {
  const s = station();
  s.importQsoRecords([contact('W1AWW', '1210'), contact('K1TST', '1200')]);
  const gz = (name) => { const f = path.join(s.dir, name); fs.writeFileSync(f, require('zlib').gzipSync(fs.readFileSync(s.logPath))); return f; };
  const older = gz('log 2026-12-30 10-00-00 UTC 2 contacts.adi.gz');
  s.mutateQsoLog((q) => { q[0].CALL = 'W1AW'; });
  const newer = gz('log 2026-12-30 11-00-00 UTC 2 contacts.adi.gz');
  const plain = path.join(s.dir, 'other.adi');
  fs.writeFileSync(plain, require('zlib').gunzipSync(fs.readFileSync(older)));
  let handler;
  let filePaths;
  let said;
  const nothing = () => {};
  require('../main/log-import')({
    ipcMain: { handle: (name, fn) => { if (name === 'import-adif') handler = fn; } }, BrowserWindow: { fromWebContents: () => ({}) },
    dialog: { showOpenDialog: async () => ({ filePaths }), showMessageBox: (_w, o) => { said = o.detail; } },
    isSqliteFile: () => false, parseAllRawQsos: require('../lib/adif').parseAllRawQsos, path, importQsoRecords: s.importQsoRecords,
    loadWorkedQsos: nothing, loadWorkedParks: nothing, scanLogForEvents: nothing, rebuildContestHistory: nothing, workedParkCount: () => 0, getQsoWindow: () => null,
  }).register();
  const pick = (...files) => { filePaths = files; return handler({ sender: {} }); };
  assert.equal((await pick(older)).imported, 0, 'corrected since');
  assert.match(said, /2 skipped: already in your log\./);
  s.mutateQsoLog(() => []);
  assert.equal((await pick(older, newer)).imported, 2);
  assert.deepEqual(calls(s), ['K1TST', 'W1AW']);
  assert.equal((await pick(plain)).imported, 1, 'another import: by content only');
});

test('signed out: a deleted contact comes back under its own id, which the Cloud still has', () => {
  const s = station({ signedIn: false });
  s.importQsoRecords([contact('W1AW', '1210')]);
  const backup = s.read();
  s.mutateQsoLog(() => []);
  s.importQsoRecords([], { backup });
  assert.equal(s.read()[0].APP_POTACAT_UUID, backup[0].APP_POTACAT_UUID);
});

test('a pull that still shows the contact alive, before this computer has sent its delete, does not clear the note', async () => {
  const s = station();
  const rows = new Map();
  s.importQsoRecords([contact('W1AW', '1210')]);
  const backup = s.read();
  const id = backup[0].APP_POTACAT_UUID;
  push(rows, s);
  s.mutateQsoLog(() => []);
  await fullPull(rows, s); // the delete is still in the journal
  assert.ok(s.cloud.journal.deletedIds.has(id));
  // The pull put the contact back; the delete goes out, and its echo takes it away.
  push(rows, s);
  await fullPull(rows, s);
  assert.deepEqual(calls(s), []);
  s.importQsoRecords([], { backup });
  assert.notEqual(s.read()[0].APP_POTACAT_UUID, id);
  push(rows, s);
  await fullPull(rows, s);
  assert.deepEqual(calls(s), ['W1AW']);
  // Sent, and alive in the Cloud again all the same: cleared.
  await s.cloud.getSyncCallbacks().onPulled([{ uuid: id, adifFields: contact('W1AW', '1210'), version: 9, isDeleted: false }]);
  assert.ok(!s.cloud.journal.deletedIds.has(id));
});

test('deletes the Cloud held: "keep" clears the note, "delete" does not', async () => {
  const s = station();
  s.importQsoRecords([contact('K1TST', '1200'), contact('W1AW', '1210')]);
  const [kept, gone] = s.read().map((q) => q.APP_POTACAT_UUID);
  const backup = s.read();
  const rows = new Map();
  push(rows, s);
  s.mutateQsoLog(() => []);
  s.cloud.journal.clear(); // sent, and held there
  const sync = s.cloud.getCloudSync();
  sync.resolveHeld = async (action, sel) => ({ resolved: sel.uuids, action });
  sync.getHeld = async () => ({ held: [], total: 0 });
  assert.equal((await handlers['cloud-held-resolve'](null, 'keep', { uuids: [kept] })).resolved, 1);
  assert.equal((await handlers['cloud-held-resolve'](null, 'delete', { uuids: [gone] })).resolved, 1);
  Object.assign(rows.get(gone), { isDeleted: true, version: 2 });
  s.importQsoRecords([], { backup });
  const ids = s.read().map((q) => q.APP_POTACAT_UUID);
  assert.equal(ids[0], kept);
  assert.notEqual(ids[1], gone);
  push(rows, s);
  await fullPull(rows, s);
  assert.deepEqual(calls(s), ['K1TST', 'W1AW'], 'both stay, neither twice');
  assert.equal([...rows.values()].filter((q) => !q.isDeleted).length, 2);
});

test('the list of deleted ids: kept over a start, taken back when the Cloud has the contact again, never in the way', () => {
  const dir = fs.mkdtempSync(path.join(root, 'ids-'));
  const [a, b] = ['aaaaaaaa-1111-4111-8111-111111111111', 'BBBBBBBB-1111-4111-8111-111111111111'];
  const ids = new CloudDeletedIds(dir);
  ids.note({ deleted: [a, b, b, undefined] });
  ids.note({ deleted: [a], alive: [b] });
  const again = new CloudDeletedIds(dir);
  assert.deepEqual([again.has(a.toUpperCase()), again.has(b)], [true, false]);
  assert.equal(fs.readFileSync(path.join(dir, 'cloud-deleted-ids.txt'), 'utf8').match(/^[-+] /gm).length, 3);
  // The operator's answer "Keep in Cloud" to a delete that was held.
  const s = station();
  s.importQsoRecords([contact('W1AW', '1210')]);
  const id = s.read()[0].APP_POTACAT_UUID;
  s.mutateQsoLog(() => []);
  assert.ok(s.cloud.journal.deletedIds.has(id));
  s.cloud.journal.markDeleteGuard(s.cloud.journal.getAll(), 'declined');
  assert.ok(!s.cloud.journal.deletedIds.has(id));
  let said = 0;
  const broken = new CloudDeletedIds(path.join(dir, 'no', 'such'), { log: () => { said++; } });
  broken.note({ deleted: [a] });
  broken.note({ deleted: [b] });
  assert.equal(said, 1);
});

