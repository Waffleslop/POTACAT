'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { backupSettings, validatePolicy } = require('../lib/logbook-backup-settings');
const { startBackups } = require('../lib/logbook-backup-manager');
const start = require('../main/logbook-backups');
const { DEFAULTS } = require('../lib/logbook-retention');
const { appendRecords } = require('../lib/qso-log');

function fixture(t, afterRecovery = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-ui-'));
  const root = path.join(dir, 'backups', 'logbooks');
  const file = path.join(dir, 'station.adi');
  appendRecords(file, [{ CALL: 'W1AW', COMMENT: 'café', MODE: 'CW' }]);
  const win = { webContents: {}, isDestroyed: () => false };
  const event = { sender: win.webContents };
  let handler, manager;
  const dialog = { showMessageBox: async () => ({ response: 0 }) };
  const shell = { openPath: async name => { shell.opened = name; return ''; } };
  const getLogPath = () => file;
  const prefs = backupSettings(root);
  const ipcMain = { handle(channel, fn) { assert.equal(channel, 'logbook-backups'); handler = fn; } };
  function launch(getSettings = () => ({ activeProfile: 'K1ABC', myCallsign: 'K1ABC' }),
    getRecoveryState = () => ({ radioOwner: 'none', hunt: 'off', tx: false })) {
    manager = start({ app: { getPath: () => dir }, getLogPath, sendCatLog() {}, canNotify: () => false,
      getWin: () => win, ipcMain, dialog, shell, getSettings, getRecoveryState, afterRecovery, recount() {} }).start();
    return manager;
  }
  function call(action, args = {}, from = event) { return handler(from, { action, file, ...args }); }
  t.after(async () => {
    await manager?.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { root, dir, file, prefs, launch, store: prefs.store(file), dialog, call, shell };
}
const defaults = { ...DEFAULTS, enabled: true };

test('preferences are validated, persistent and specific to one logbook', t => {
  const { root, file, prefs } = fixture(t);
  const custom = { enabled: false, thin: false, days: 23, intervalMinutes: 360, maxBytes: 12000000 };
  prefs.save(file, { ...custom, location: '/untrusted' });
  assert.deepEqual(backupSettings(root).get(file), { ...custom, location: root });
  assert.deepEqual(prefs.get(file + '2'), { ...defaults, location: root });
  for (const patch of [{ days: 0 }, { days: 2.5 }, { enabled: 1 }, { thin: 'false' },
    { intervalMinutes: 11 }, { maxBytes: -1 }, { maxBytes: Infinity }]) {
    assert.throws(() => validatePolicy({ ...defaults, ...patch }));
  }
});

test('the live timer follows saved preferences and pause still protects bulk changes', async t => {
  const { root, file, prefs, store } = fixture(t);
  let delay, tick;
  const timers = { setTimeout, clearTimeout, clearInterval() {},
    setInterval(fn, ms) { tick = fn; delay = ms; return { unref() {} }; } };
  const manager = startBackups({ root, getLogPath: () => file, timers, getPolicy: prefs.get });
  await manager.idle();
  assert.equal(delay, 3600000);
  prefs.save(file, { ...defaults, intervalMinutes: 15, enabled: false });
  await manager.reconfigure(file);
  assert.equal(delay, 900000);
  manager.checkpoint(file, 'pre-delete');
  appendRecords(file, [{ CALL: 'K3ABC' }]);
  await manager.tick('switch');
  await manager.idle();
  assert.equal((await store.list()).length, 2);
  prefs.save(file, { ...defaults, intervalMinutes: 1440 });
  await manager.reconfigure(file);
  assert.equal(delay, 86400000);
  await tick();
  assert.equal((await store.list()).length, 3);
  await manager.shutdown();
});

test('manual save, verification and exact ADIF export protect the original and existing files', async t => {
  const { dir, file, call, dialog, launch, shell } = fixture(t);
  launch();
  const original = fs.readFileSync(file);
  assert.match((await call('status', {}, { sender: {} })).error, /Main window/);
  assert.match((await call('manual', { file: 'another.adi' })).error, /changed/);
  const state = await call('manual');
  assert.equal(state.versions.length, 2);
  const { id } = state.versions.find(v => v.kind === 'manual');
  assert.equal((await call('verify', { id })).verified, true);
  assert.match((await call('verify', { id: '../bad' })).error, /Invalid/);
  await call('open');
  assert.equal(shell.opened, state.dir);
  dialog.showSaveDialog = async () => ({ canceled: true });
  assert.ok((await call('export', { id })).canceled);
  dialog.showSaveDialog = async () => ({ filePath: file });
  assert.match((await call('export', { id })).error, /active logbook/);
  const out = path.join(dir, 'export.adi');
  dialog.showSaveDialog = async () => ({ filePath: out });
  assert.match((await call('export', { id })).message, /exported/);
  assert.deepEqual(fs.readFileSync(out), original);
  assert.match((await call('export', { id })).error, /already exists/);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.ok((await call('delete', { id })).canceled);
  dialog.showMessageBox = async () => ({ response: 1 });
  const after = await call('delete', { id });
  assert.equal(after.versions.length, 1);
  assert.match((await call('delete', { id: after.versions[0].id })).error, /Only manual/);
});

test('damaged backups cannot be exported, changed cleanup plans are refused', async t => {
  const { file, dir, store } = fixture(t);
  const { version } = await store.create();
  const archive = path.join(store.dir, version.id, 'logbook.adi.gz');
  const buffer = fs.readFileSync(archive);
  buffer[buffer.length - 6] ^= 1;
  fs.writeFileSync(archive, buffer);
  const out = path.join(dir, 'corrupt.adi');
  await assert.rejects(store.exportAdif(version.id, out));
  assert.equal(fs.existsSync(out), false);
  appendRecords(file, [{ CALL: 'W2AW' }]);
  await store.create();
  await assert.rejects(store.rotate(defaults, new Set()), /history changed/);
  assert.ok(fs.existsSync(archive));
});

test('preview, cancel, then approve a shorter window without removing manual or live data', async t => {
  const { call, file, root, store, launch, dialog } = fixture(t);
  let now = Date.UTC(2026, 10, 1, 13);
  t.mock.method(Date, 'now', () => now);
  await store.create();
  await store.create({ kind: 'manual' });
  await store.create({ kind: 'recovery', reason: 'pre-delete' });
  now += 3 * 86400000;
  appendRecords(file, [{ CALL: 'W2AW' }]);
  const original = fs.readFileSync(file);
  launch();
  assert.equal((await call('status')).versions.length, 4);
  let accept = false;
  dialog.showMessageBox = async (_, options) => {
    assert.match(options.detail, /1 automatic and 1 recovery/);
    assert.equal(options.defaultId, 0);
    return { response: Number(accept) };
  };
  const policy = { ...defaults, days: 1 };
  assert.ok((await call('save', { policy })).canceled);
  assert.equal(backupSettings(root).get(file).days, 7);
  assert.equal((await store.list()).length, 4);
  accept = true;
  const saved = await call('save', { policy });
  assert.deepEqual(saved.versions.map(v => v.kind).sort(), ['automatic', 'manual']);
  assert.equal(backupSettings(root).get(file).days, 1);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.match((await call('cleanup')).message, /No backups/);
});

test('folder selection uses a native destination and leaves earlier copies alone', async t => {
  const { call, dir, store, launch, dialog } = fixture(t);
  const manager = launch();
  await manager.idle();
  dialog.showOpenDialog = async () => ({ filePaths: [path.join(dir, 'external')] });
  assert.ok((await call('folder')).canceled);
  dialog.showMessageBox = async () => ({ response: 1 });
  const external = await call('folder');
  assert.ok(external.custom);
  assert.ok(external.dir.startsWith(path.join(dir, 'external', 'POTACAT Backups')));
  assert.equal(external.versions.length, 1);
  assert.equal((await store.list()).length, 1);
  const local = await call('default');
  assert.equal(local.dir, store.dir);
  assert.equal(local.custom, false);
  assert.ok(fs.existsSync(external.dir));
});

test('a disconnected archive is not recreated and the default folder remains available', async t => {
  const { call, dir, launch, dialog } = fixture(t);
  const manager = launch();
  await manager.idle();
  const drive = path.join(dir, 'drive');
  dialog.showOpenDialog = async () => ({ filePaths: [drive] });
  dialog.showMessageBox = async () => ({ response: 1 });
  const external = await call('folder');
  fs.renameSync(drive, drive + '-offline');
  assert.match((await call('status')).warning, /backup drive/);
  assert.ok((await call('manual')).error);
  assert.equal(fs.existsSync(external.policy.location), false);
  assert.equal((await call('default')).custom, false);
});

test('failed preference persistence cannot purge previously retained copies', async t => {
  const { store } = fixture(t);
  await store.create();
  await store.create({ kind: 'recovery', reason: 'pre-delete' });
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 9 * 86400000);
  const { remove } = await store.preview(defaults);
  assert.equal(remove.length, 1);
  await assert.rejects(store.rotate(defaults, new Set(remove.map(v => v.id)), () => {
    throw new Error('Read-only disk');
  }), /Read-only disk/);
  assert.equal((await store.list()).length, 2);
});

test('comparison IPC isolates snapshots, cancels and exports only selected backup rows', async t => {
  const { file, dir, launch, call, dialog } = fixture(t);
  launch();
  const { id } = (await call('manual')).versions.find(v => v.kind === 'manual');
  const original = fs.readFileSync(file);
  appendRecords(file, [{ CALL: 'W9XYZ' }]);
  const live = fs.readFileSync(file);
  const first = await call('compare', { id });
  assert.ok(first.token);
  await call('compare-close', first);
  const next = await call('compare', { id });
  t.after(() => call('compare-close', next));
  assert.match((await call('compare-status', first)).error, /expired/);
  let status;
  for (let i = 0; i < 200; i++) {
    status = await call('compare-status', next);
    if (!status.stage) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(status.counts?.current, 1, status.error);
  const page = await call('compare-page', { ...next, group: 'unchanged', offset: 0 });
  assert.equal(page.rows[0].backup.CALL, 'W1AW');
  const selection = { ...next, indices: [0] };
  dialog.showSaveDialog = async () => ({ canceled: true });
  assert.ok((await call('compare-export', selection)).canceled);
  const out = path.join(dir, 'selected.adi');
  dialog.showSaveDialog = async () => ({ filePath: out });
  assert.match((await call('compare-export', selection)).message, /Exported 1/);
  assert.equal(fs.readFileSync(out, 'utf8'), original.toString().replace('<EOH>\n\n', '<EOH>\n'));
  assert.deepEqual(fs.readFileSync(file), live);
  await call('compare-close', next);
  assert.match((await call('compare-page', next)).error, /expired/);
});

test('interruption UI requires review and separate confirmation to delete a protected copy', async t => {
  const { root, file, call, dialog, launch, store } = fixture(t);
  const manager = launch();
  const { id } = (await call('manual')).versions.find(v => v.kind === 'manual');
  const { baseline } = await require('../lib/logbook-compare').compare({ root, file, id });
  await assert.rejects(manager.recover({
    comparison: { baseline: () => baseline, profile: { active: 'K1ABC', operator: 'K1ABC', owner: '', onAir: '' } }, eligible: () => true,
    mutate: rows => rows.concat({ CALL: 'K9XYZ', APP_POTACAT_UUID: require('node:crypto').randomUUID() }), sink() { throw new Error('interrupted'); },
  }), /interrupted/);
  const live = fs.readFileSync(file);
  const { interruption } = await call('status');
  assert.equal(interruption.state, 'after');
  const safety = { id: interruption.safety };
  assert.match((await call('delete', safety)).error, /manual/);
  assert.match((await call('delete-safety', safety)).error, /interrupted/);
  assert.match((await call('default')).error, /interrupted/);
  assert.match((await call('recover')).error, /Unknown/);
  assert.match((await call('acknowledge', { token: 'old' })).error, /again/);
  const token = { token: interruption.token };
  assert.ok((await call('acknowledge', token)).canceled);
  dialog.showMessageBox = async () => ({ response: 1 });
  assert.equal((await call('acknowledge', token)).interruption, null);
  assert.equal((await store.verify(safety.id)).kind, 'safety');
  dialog.showMessageBox = async () => ({ response: 0 });
  assert.ok((await call('delete-safety', safety)).canceled);
  dialog.showMessageBox = async () => ({ response: 1 });
  assert.match((await call('delete-safety', safety)).message, /deleted/);
  assert.deepEqual(fs.readFileSync(file), live);
});

test('profile comes from local settings and a change on the same file expires the preview', async t => {
  const { file, call, launch } = fixture(t);
  const settings = { activeProfile: 'K1ABC', myCallsign: 'K1ABC' };
  launch(() => settings);
  appendRecords(file, [{ CALL: 'W9XYZ', OPERATOR: 'K1ABC', STATION_CALLSIGN: 'K1ABC',
    QSO_DATE: '20261231', TIME_ON: '1234', BAND: '20m', MODE: 'CW' }]);
  const { id } = (await call('manual')).versions.find(v => v.kind === 'manual');
  require('../lib/qso-log').mutateLog(file, rows => rows.slice(0, 1));
  const session = await call('compare', { id, profile: { operator: 'W9XYZ' } });
  t.after(() => call('compare-close', session));
  let status;
  for (let i = 0; i < 200; i++) {
    status = await call('compare-status', session);
    if (!status.stage) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.deepEqual(status.localPlan, { eligible: 1, excluded: 0 });
  assert.equal(status.profile, undefined);
  settings.activeProfile = 'N1ABC';
  assert.match((await call('compare-page', { ...session, group: 'missing', offset: 0 })).error, /Operator settings changed/);
});

test('the desktop refuses recovery on TX even if it begins during preparation', async t => {
  const { root, file, launch, store } = fixture(t);
  const settings = { activeProfile: 'K1ABC', myCallsign: 'K1ABC' };
  const state = { tx: true, hunt: 'off', radioOwner: 'none' };
  const manager = launch(() => settings, () => state);
  await manager.idle();
  const original = fs.readFileSync(file);
  const { id } = (await store.list())[0];
  const { baseline } = await require('../lib/logbook-compare').compare({ root, file, id });
  const comparison = { baseline: () => baseline, profile: require('../lib/logbook-recovery-plan').recoveryProfile(settings) };
  const run = () => manager.recover({
    comparison, eligible: () => true, sink: () => assert.fail('must not journal'),
    mutate(rows) {
      state.tx = true;
      return rows.concat({ CALL: 'K9ABC', APP_POTACAT_UUID: require('node:crypto').randomUUID() });
    },
  });
  await assert.rejects(run(), /transmission/);
  assert.equal((await store.list()).length, 1);
  state.tx = false;
  await assert.rejects(run(), /transmission/);
  assert.equal((await store.list()).length, 2);
  assert.deepEqual(fs.readFileSync(file), original);
  settings.cloudUser = { id: 'test' };
  state.tx = false;
  await assert.rejects(run(), /Cloud/);
});

async function missingContacts(t, refresh) {
  const env = fixture(t, refresh);
  const { call, file, launch } = env;
  launch();
  const log = require('../lib/qso-log');
  appendRecords(file, Array.from({ length: 28 }, (_, i) => ({
    CALL: 'W' + i + 'ABC', OPERATOR: i === 0 ? 'K2XYZ' : 'K1ABC', STATION_CALLSIGN: 'K1ABC',
    QSO_DATE: '20261231', TIME_ON: '1234', BAND: '20m', MODE: 'CW', LOTW_QSL_SENT: 'Y', COMMENT: 'café',
  })));
  const original = log.readLog(file);
  const { id } = (await call('manual')).versions.find(v => v.kind === 'manual');
  log.mutateLog(file, rows => rows.slice(0, 1));
  appendRecords(file, [{ CALL: 'N4NEW', MODE: 'SSB' }]);
  const session = await call('compare', { id });
  t.after(() => call('compare-close', session));
  for (let i = 0; i < 200; i++) {
    const status = await call('compare-status', session);
    if (!status.stage) {
      assert.deepEqual(status.localPlan, { eligible: 27, excluded: 1 });
      return { ...env, id, original, session, live: log.readLog(file) };
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('Comparison timed out');
}

test('local recovery checks all pages, confirms the exact selection and appends only verified fields once', async t => {
  let refreshed = 0;
  const { root, file, call, session, original, live, dialog } = await missingContacts(t, () => refreshed++);
  const all = await call('compare-all', session);
  assert.deepEqual(all.indices, Array.from({ length: 27 }, (_, i) => i + 2));
  let prompts = 0;
  dialog.showMessageBox = async (_, options) => {
    prompts++;
    assert.equal(options.cancelId, 0);
    assert.equal(options.defaultId, 0);
    assert.match(options.detail, /2 existing \+ 2 missing = 4 contacts/);
    assert.ok(options.detail.includes(file));
    assert.match(options.detail, /Close other programs writing to this log/);
    assert.match(options.detail, /this computer at this log path.*Existing queues/);
    return { response: prompts === 1 ? 0 : 1 };
  };
  const recover = indices => call('compare-recover', { ...session, indices, additions: [{ CALL: 'FAKE' }] });
  const before = fs.readFileSync(file);
  for (const bad of ['all', [], [0], [2, 1], [2, 2], [29]]) assert.ok((await recover(bad)).error);
  assert.equal(prompts, 0);
  assert.ok((await recover([28, 2])).canceled);
  assert.deepEqual((await call('status')).receipts, []);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal((await call('status')).versions.filter(v => v.kind === 'safety').length, 0);
  const result = await recover([28, 2]);
  assert.equal(result.recovered, 2, result.error);
  assert.equal(refreshed, 1);
  const after = require('../lib/qso-log').readLog(file);
  assert.deepEqual(after, [...live, original[2], original[28]]);
  assert.deepEqual(require('../lib/logbook-upload-holds').automaticRecords(root, file, after), live);
  const history = await call('status');
  const safety = history.versions.find(v => v.kind === 'safety');
  assert.equal(safety.contacts, 2);
  const [receipt] = history.receipts;
  assert.equal(receipt.safety, safety.id);
  assert.equal(receipt.before, 2);
  assert.equal(receipt.added, 2);
  assert.equal(receipt.hash, undefined);
  assert.match((await call('check-receipt', safety)).message, /matches/);
  appendRecords(file, [{ CALL: 'K3NEW' }]);
  assert.match((await call('check-receipt', safety)).message, /differs/);
  assert.match((await call('check-receipt', { id: '../unknown' })).error, /unavailable/);
  assert.match((await recover([2])).error, /expired/);
});

test('a new contact during confirmation invalidates recovery', async t => {
  const { call, file, session, dialog } = await missingContacts(t);
  let changed;
  dialog.showMessageBox = async () => {
    appendRecords(file, [{ CALL: 'W9NEW' }]);
    changed = fs.readFileSync(file);
    return { response: 1 };
  };
  assert.match((await call('compare-recover', { ...session, indices: [2] })).error, /changed/);
  assert.deepEqual(fs.readFileSync(file), changed);
});

test('display failures after a successful recovery report success and expire the preview', async t => {
  const { call, session, dialog } = await missingContacts(t, () => { throw new Error('refresh'); });
  dialog.showMessageBox = async () => ({ response: 1 });
  const result = await call('compare-recover', { ...session, ...await call('compare-all', session) });
  assert.equal(result.recovered, 27);
  assert.match(result.message, /Restart/);
  assert.match((await call('compare-status', session)).error, /expired/);
});

test('a backup removed during preview leaves the live file unchanged and explains how to proceed', async t => {
  const { call, file, session, id, store, dialog } = await missingContacts(t);
  const before = fs.readFileSync(file);
  await store.deleteManual(id);
  dialog.showMessageBox = async () => ({ response: 1 });
  assert.match((await call('compare-recover', { ...session, indices: [2] })).error, /reopen history and compare again/);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('receipt write failure still reports recovery, refreshes displays and permits no replay', async t => {
  let refreshed = 0;
  const { call, session, dialog, file, root } = await missingContacts(t, () => refreshed++);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('.receipts.json')) throw new Error('disk full');
    return rename(from, to);
  });
  dialog.showMessageBox = async () => ({ response: 1 });
  const result = await call('compare-recover', { ...session, indices: [2] });
  assert.equal(result.recovered, 1);
  assert.equal(result.warning, true);
  assert.match(result.message, /could not save the local receipt/);
  assert.equal(refreshed, 1);
  assert.equal(require('../lib/qso-log').readLog(file).length, 3);
  const status = await call('status');
  assert.deepEqual(status.receipts, []);
  assert.equal(status.interruption, null);
  assert.ok(status.versions.some(v => v.kind === 'safety'));
  assert.equal(fs.readdirSync(root).some(n => n.includes('.receipts.json')), false);
  assert.match((await call('compare-recover', { ...session, indices: [2] })).error, /expired/);
});

async function blankContact(t) {
  const env = fixture(t);
  const { file, launch, call } = env;
  const state = { radioOwner: 'none', hunt: 'off', tx: false };
  await launch(undefined, () => state).idle();
  appendRecords(file, [{ CALL: 'W1XYZ', OPERATOR: 'K1ABC', STATION_CALLSIGN: 'K1ABC',
    QSO_DATE: '20261231', TIME_ON: '1234', BAND: '20m', MODE: 'CW',
    NAME: 'Renée', QTH: 'Madison', NOTES: 'Original', COMMENT: 'Earlier', LOTW_QSL_RCVD: 'N' }]);
  const { id } = (await call('manual')).versions.find(v => v.kind === 'manual');
  require('../lib/qso-log').mutateLog(file, rows => {
    const r = rows[1];
    delete r.NAME;
    delete r.QTH;
    delete r.NOTES;
    r.COMMENT = 'Newer';
    r.LOTW_QSL_RCVD = 'Y';
  });
  appendRecords(file, [{ CALL: 'K3NEW' }]);
  const raw = fs.readFileSync(file, 'utf8').replace(/\n/g, '\r\n').replace('<CALL:5>W1XYZ',
    '<CALL:5>W1XYZ <NaMe:2:S>   <QTH:0:S> <APP_OTHER:4:S>café').trimEnd();
  fs.writeFileSync(file, raw);
  const session = await call('compare', { id });
  t.after(() => call('compare-close', session));
  for (let i = 0; i < 200; i++) {
    const status = await call('compare-status', session);
    if (!status.stage) {
      assert.equal(status.counts?.changed, 1, status.error);
      const fill = (names, extra) => call('compare-fill', { ...session, index: 1, names, ...extra });
      return { ...env, session, state, raw, fill };
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('Comparison timed out');
}

test('fill only verified blanks and preserve types, other fields, contact order, UUID and newer confirmations', async t => {
  const { fill, file, root, raw, dialog, call } = await blankContact(t);
  let prompts = 0;
  dialog.showMessageBox = async (_, options) => {
    prompts++;
    assert.equal(options.defaultId, 0);
    assert.equal(options.cancelId, 0);
    assert.match(options.message, /2 blank fields.*W1XYZ/);
    assert.match(options.detail, /NAME → "Renée"/);
    assert.match(options.detail, /Automatic LoTW uploads and Cloud catch-up/);
    assert.match(options.detail, /Close other programs writing to this log/);
    assert.match(options.detail, /this computer at this log path.*Existing queues/);
    assert.doesNotMatch(options.detail, /Forged|Madison/);
    return { response: prompts === 1 ? 0 : 1 };
  };
  for (const names of [[], 'all', ['NAME', 'NAME'], ['NAME', 'COMMENT'], ['CALL'], ['LOTW_QSL_RCVD'],
    ['APP_POTACAT_VERSION'], ['APP_POTACAT_UUID'], ['APP_OTHER'], ['__proto__']]) assert.ok((await fill(names)).error);
  assert.ok((await fill(['NAME'], { index: 0 })).error);
  assert.equal(prompts, 0);
  const selected = ['NAME', 'NOTES'];
  assert.ok((await fill(selected)).canceled);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  assert.equal((await call('status')).versions.filter(v => v.kind === 'safety').length, 0);
  const result = await fill(selected, { values: { NAME: 'Forged' }, edit: { index: 0 } });
  assert.equal(result.filled, 2, result.error);
  const expected = raw.replace('<NaMe:2:S>  ', '<NaMe:5:S>Renée').replace('<APP_POTACAT_VERSION:1>2', '<APP_POTACAT_VERSION:1>3')
    .replace('<APP_POTACAT_VERSION:1>3 ', '<APP_POTACAT_VERSION:1>3 <NOTES:8>Original ');
  assert.equal(fs.readFileSync(file, 'utf8'), expected);
  const status = await call('status');
  assert.equal(status.interruption, null);
  const [receipt] = status.receipts;
  assert.equal(receipt.before, 3);
  assert.equal(receipt.filled, 2);
  assert.equal(receipt.added, undefined);
  assert.match((await call('check-receipt', { id: receipt.safety })).message, /matches/);
  const log = require('../lib/qso-log').readLog(file);
  assert.deepEqual(require('../lib/logbook-upload-holds').automaticRecords(root, file, log).map(q => q.CALL), ['W1AW', 'K3NEW']);
  assert.match((await fill(selected)).error, /expired/);
});

test('field recovery rechecks radio state and log changes after confirmation', async t => {
  const { fill, state, dialog, file, raw } = await blankContact(t);
  dialog.showMessageBox = async () => { state.tx = true; return { response: 1 }; };
  assert.match((await fill(['QTH'])).error, /transmission/);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  state.tx = false;
  const changed = raw.replace('<QTH:0:S>', '<QTH:4:S>Home');
  dialog.showMessageBox = async () => { fs.writeFileSync(file, changed); return { response: 1 }; };
  assert.match((await fill(['QTH'])).error, /changed/);
  assert.equal(fs.readFileSync(file, 'utf8'), changed);
});

test('locked log during a field fill retains the protected copy and shows an interruption without a receipt', async t => {
  const { fill, dialog, file, raw, call, store } = await blankContact(t);
  dialog.showMessageBox = async () => ({ response: 1 });
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return rename(from, to);
  });
  const result = await fill(['QTH']);
  assert.equal(result.interrupted, true);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  const status = await call('status');
  assert.equal(status.interruption.state, 'before');
  assert.deepEqual(status.receipts, []);
  assert.equal((await store.verify(status.interruption.safety)).contacts, 3);
});

test('replacement requires its own confirmation and changes just one populated field', async t => {
  const { call, file, root, raw, session, dialog, fill, store } = await blankContact(t);
  const replace = (names, extra) => call('compare-replace', { ...session, index: 1, names, ...extra });
  let prompts = 0;
  dialog.showMessageBox = async (_, options) => {
    prompts++;
    assert.equal(options.defaultId, 0);
    assert.equal(options.cancelId, 0);
    assert.deepEqual(options.buttons, ['Cancel', 'Replace COMMENT locally']);
    assert.match(options.detail, /Close other programs writing to this log/);
    assert.match(options.detail, /this computer at this log path.*Existing queues/);
    assert.match(options.message, /Replace COMMENT for W1XYZ/);
    assert.match(options.detail, /Current COMMENT\n"Newer"[\s\S]*Backup COMMENT\n"Earlier"/);
    assert.doesNotMatch(options.detail, /Forged/);
    return { response: prompts === 1 ? 0 : 1 };
  };
  for (const names of [[], 'COMMENT', ['COMMENT', 'NAME'], ['COMMENT', 'COMMENT'], ['NAME'],
    ['LOTW_QSL_RCVD'], ['APP_POTACAT_UUID'], ['APP_POTACAT_VERSION'], ['__proto__']]) {
    assert.ok((await replace(names)).error);
  }
  assert.ok((await fill(['COMMENT'], { replace: true })).error);
  assert.ok((await replace(['COMMENT'], { index: 0 })).error);
  assert.equal(prompts, 0);
  assert.ok((await replace(['COMMENT'])).canceled);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  const canceled = await call('status');
  assert.deepEqual(canceled.receipts, []);
  assert.equal(canceled.versions.filter(v => v.kind === 'safety').length, 0);
  const done = await replace(['COMMENT'], { values: { COMMENT: 'Forged' }, previous: 'Forged' });
  assert.equal(done.replaced, 1, done.error);
  assert.equal(done.filled, undefined);
  assert.equal(prompts, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), raw.replace('<COMMENT:5>Newer', '<COMMENT:7>Earlier')
    .replace('<APP_POTACAT_VERSION:1>2', '<APP_POTACAT_VERSION:1>3'));
  const status = await call('status');
  const [receipt] = status.receipts;
  assert.equal(receipt.before, 3);
  assert.equal(receipt.replaced, 1);
  assert.doesNotMatch(JSON.stringify(receipt), /COMMENT|Newer|Earlier|W1XYZ/);
  assert.match((await call('check-receipt', { id: receipt.safety })).message, /matches/);
  const saved = file + '.before';
  await store.exportAdif(receipt.safety, saved);
  assert.equal(fs.readFileSync(saved, 'utf8'), raw);
  const log = require('../lib/qso-log').readLog(file);
  assert.deepEqual(require('../lib/logbook-upload-holds').automaticRecords(root, file, log).map(q => q.CALL), ['W1AW', 'K3NEW']);
  assert.match((await replace(['COMMENT'])).error, /expired/);
});

test('an edit while confirming a replacement wins even when the file length stays the same', async t => {
  const { call, file, session, raw, dialog } = await blankContact(t);
  const newer = raw.replace('<COMMENT:5>Newer', '<COMMENT:5>Today');
  dialog.showMessageBox = async () => { fs.writeFileSync(file, newer); return { response: 1 }; };
  const result = await call('compare-replace', { ...session, index: 1, names: ['COMMENT'] });
  assert.match(result.error, /changed/);
  assert.equal(fs.readFileSync(file, 'utf8'), newer);
  assert.deepEqual((await call('status')).receipts, []);
});

test('a protected copy can recover the prior comment without reverting a later edit', async t => {
  const { call, file, session, dialog } = await blankContact(t);
  const log = require('../lib/qso-log');
  const original = log.readLog(file)[1];
  dialog.showMessageBox = async () => ({ response: 1 });
  const replace = token => call('compare-replace', { ...token, index: 1, names: ['COMMENT'] });
  assert.equal((await replace(session)).replaced, 1);
  const [receipt] = (await call('status')).receipts;
  log.mutateLog(file, rows => { rows[1].NOTES = 'Later station note'; });
  // An ordinary edit reserializes the log and omits empty ADIF tags.
  // Verify against the record immediately before the second recovery.
  const latest = log.readLog(file)[1];
  assert.equal(latest.NOTES, 'Later station note');
  assert.equal(latest.COMMENT, 'Earlier');
  const undo = await call('compare', { id: receipt.safety });
  t.after(() => call('compare-close', undo));
  for (let i = 0; i < 200; i++) {
    const status = await call('compare-status', undo);
    if (!status.stage) {
      assert.equal(status.counts?.changed, 1, status.error);
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const result = await replace(undo);
  assert.equal(result.replaced, 1, result.error);
  assert.deepEqual(log.readLog(file)[1], { ...latest, COMMENT: original.COMMENT,
    APP_POTACAT_VERSION: String(log.versionOf(original) + 3) });
  const history = await call('status');
  assert.equal(history.receipts.length, 2);
  assert.equal(history.receipts[0].source, receipt.safety);
  assert.notEqual(history.receipts[0].safety, receipt.safety);
});

for (const [problem, damaged] of [
  ['short field', Buffer.from('<CALL:5>W1ABC <COMMENT:80>partial<EOR>')],
  ['repeated tag', Buffer.from('<CALL:5>W1ABC <NAME:1>A <name:1>B<EOR>')],
  ['invalid encoding', Buffer.from('<CALL:5>W1ABC <NAME:1>\xff<EOR>', 'latin1')],
]) {
  test(problem + ' blocks startup and confirmed cleanup but allows exact repair export', async t => {
    const { call, file, root, dir, store, launch, dialog } = fixture(t);
    let now = Date.UTC(2026, 11, 1, 12);
    t.mock.method(Date, 'now', () => now);
    await store.create();
    await store.create({ kind: 'recovery' });
    now += 8 * 86400000;
    fs.writeFileSync(file, damaged);
    const { version: { id } } = await store.create();
    const before = await store.list();
    const manager = launch();
    await manager.idle();
    assert.match(manager.failure(file), /Cleanup stopped.*ADIF record 1/);
    assert.deepEqual(await store.list(), before);
    let confirmations = 0;
    dialog.showMessageBox = async () => { confirmations++; return { response: 1 }; };
    assert.match((await call('cleanup')).error, /ADIF record 1/);
    assert.match((await call('save', { policy: { ...defaults, days: 1 } })).error, /ADIF record 1/);
    assert.equal(confirmations, 2);
    assert.equal(backupSettings(root).get(file).days, 7);
    assert.deepEqual(await store.list(), before);
    assert.match((await call('verify', { id })).error, /ADIF record 1/);
    const out = path.join(dir, 'repair.adi');
    dialog.showSaveDialog = async () => ({ filePath: out });
    assert.match((await call('export', { id })).message, /exported/);
    assert.deepEqual(fs.readFileSync(out), damaged);
    assert.deepEqual(fs.readFileSync(file), damaged);
  });
}

test('frequency conflicts cannot reach the recovery prompt or ride along with eligible contacts', async t => {
  const { file, call, launch, dialog } = fixture(t);
  const { serializeAdifFields } = require('../lib/adif-writer');
  const record = (CALL, BAND, FREQ) => ({ CALL, BAND, FREQ, MODE: 'CW', OPERATOR: 'K1ABC',
    STATION_CALLSIGN: 'K1ABC', QSO_DATE: '20261231', TIME_ON: '120000' });
  await launch().idle();
  appendRecords(file, [record('W1ABC', '30m', '10.125'), record('W2ABC', '20m', '14.030'),
    record('W3ABC', '30m', '10.125'), record('W4ABC', '20m', '14.030')]);
  const { id } = (await call('manual')).versions.find(v => v.kind === 'manual');
  const live = [record('W1ABC', '30m', '10125'), record('W2ABC', '20m', '14.035'),
    record('W3ABC', '3cm', '10125'), record('W4ABC', '20m', '14.035001')];
  const raw = live.map(serializeAdifFields).join('\n');
  fs.writeFileSync(file, raw);
  const session = await call('compare', { id });
  t.after(() => call('compare-close', session));
  let status;
  for (let i = 0; i < 200; i++) {
    status = await call('compare-status', session);
    if (!status.stage) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(status.counts?.review, 2, status.error);
  assert.deepEqual((await call('compare-all', session)).indices, [3, 4]);
  let prompts = 0;
  dialog.showMessageBox = async () => { prompts++; return { response: 0 }; };
  for (const indices of [[1], [2], [1, 3], [2, 4]]) {
    assert.match((await call('compare-recover', { ...session, indices })).error, /recovery candidates/);
  }
  assert.equal(prompts, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  assert.deepEqual((await call('status')).receipts, []);
});

async function pausedHistory(t, external = false, prior = false) {
  const env = fixture(t);
  const { file, dir, prefs, launch } = env;
  let now = Date.UTC(2026, 11, 1, 12);
  t.mock.method(Date, 'now', () => now);
  const drive = path.join(dir, 'drive');
  if (external) fs.mkdirSync(drive);
  prefs.save(file, { ...defaults, enabled: false }, external ? drive : undefined);
  const store = prefs.store(file);
  if (prior) {
    const original = fs.readFileSync(file);
    if (prior === 'invalid') fs.writeFileSync(file, '<CALL:5>W3ABC <COMMENT:80>partial<EOR>');
    await store.create();
    fs.writeFileSync(file, original);
    now += 86400000;
    appendRecords(file, [{ CALL: 'W2AW' }]);
  }
  const { version } = await store.finishRecovery(store.stageRecovery('pre-import'));
  if (prior) appendRecords(file, [{ CALL: 'W3AW' }]);
  const advance = ms => { now += ms; };
  advance(8 * 86400000);
  const manager = launch();
  await manager.idle();
  const save = () => env.call('save', { policy: defaults });
  return { ...env, store, version, advance, manager, save, drive };
}

test('resume with only expired recovery history waits for confirmation and a verified first automatic copy', async t => {
  const { call, file, root, dialog, save, store, version, manager, advance } = await pausedHistory(t);
  appendRecords(file, [{ CALL: 'W3AW' }]);
  const original = fs.readFileSync(file);
  assert.ok((await save()).canceled);
  assert.equal(backupSettings(root).get(file).enabled, false);
  assert.deepEqual(await store.list(), [version]);
  dialog.showMessageBox = async (_, options) => {
    assert.equal(options.defaultId, 0);
    assert.match(options.detail, /0 automatic and 1 recovery/);
    return { response: 1 };
  };
  assert.match((await call('cleanup')).error, /No automatic backup/);
  assert.deepEqual(await store.list(), [version]);
  const result = await save();
  assert.ifError(result.error);
  assert.equal(backupSettings(root).get(file).enabled, true);
  assert.deepEqual(result.versions.map(v => v.kind), ['automatic']);
  const fresh = await store.verify(result.versions[0].id);
  assert.equal(fresh.contacts, 2);
  assert.equal(fresh.sha256, require('node:crypto').createHash('sha256').update(original).digest('hex'));
  assert.deepEqual(fs.readFileSync(file), original);
  appendRecords(file, [{ CALL: 'W2AW' }]);
  advance(3600000);
  await manager.tick();
  assert.equal((await store.list())[0].contacts, 3);
});

test('resume on an empty log keeps expired copies until a later scheduled backup can protect cleanup', async t => {
  const { file, root, dialog, save, store, version, manager, advance } = await pausedHistory(t);
  fs.writeFileSync(file, require('../lib/adif-writer').ADIF_HEADER);
  dialog.showMessageBox = async () => ({ response: 1 });
  const result = await save();
  assert.ifError(result.error);
  assert.equal(backupSettings(root).get(file).enabled, true);
  assert.match(result.message, /cleanup deferred/i);
  advance(86400000);
  await manager.tick();
  assert.equal(manager.failure(file), undefined);
  assert.deepEqual(await store.list(), [version]);
  appendRecords(file, [{ CALL: 'W2AW' }]);
  advance(86400000);
  await manager.tick();
  assert.deepEqual((await store.list()).map(v => v.kind), ['automatic']);
});

test('resume rejects a changed cleanup set after confirmation without changing the paused policy', async t => {
  const { file, root, dialog, store, version, save, advance } = await pausedHistory(t);
  const pending = store.stageRecovery('pre-delete');
  advance(8 * 86400000);
  dialog.showMessageBox = async () => {
    await store.finishRecovery(pending);
    return { response: 1 };
  };
  const result = await save();
  assert.match(result.error, /history changed/);
  assert.equal(backupSettings(root).get(file).enabled, false);
  await store.verify(version.id);
  assert.equal((await store.list()).filter(v => v.kind === 'recovery').length, 2);
});

test('a failed first capture leaves settings paused and permits a clean retry', async t => {
  const { file, root, dialog, store, version, save } = await pausedHistory(t);
  const original = fs.readFileSync(file);
  dialog.showMessageBox = async () => ({ response: 1 });
  fs.writeFileSync(file, '<CALL:4>W1AW');
  assert.match((await save()).error, /incomplete ADIF/);
  fs.writeFileSync(file, '<CALL:4>W1AW <COMMENT:80>short<EOR>');
  assert.match((await save()).error, /ADIF record 1/);
  assert.equal(backupSettings(root).get(file).enabled, false);
  assert.deepEqual(await store.list(), [version]);
  fs.writeFileSync(file, original);
  const manifest = t.mock.method(fs.promises, 'writeFile', async () => {
    throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
  });
  assert.match((await save()).error, /Disk full/);
  manifest.mock.restore();
  assert.equal(backupSettings(root).get(file).enabled, false);
  assert.deepEqual(fs.readdirSync(store.dir), [version.id]);
  assert.ifError((await save()).error);
  assert.equal(backupSettings(root).get(file).enabled, true);
});

test('disconnecting the backup drive during resume leaves the original folder and history intact', async t => {
  const { file, root, drive, store, version, dialog, save } = await pausedHistory(t, true);
  dialog.showMessageBox = async () => {
    fs.renameSync(drive, drive + '-offline');
    return { response: 1 };
  };
  assert.match((await save()).error, /drive|folder/i);
  assert.equal(fs.existsSync(drive), false);
  assert.equal(backupSettings(root).get(file).enabled, false);
  fs.renameSync(drive + '-offline', drive);
  assert.deepEqual(await store.list(), [version]);
});

test('an older automatic never authorizes resume after source, drive or publication failure', async t => {
  const { file, root, dialog, store, drive, save } = await pausedHistory(t, true, true);
  const history = await store.list();
  const original = fs.readFileSync(file);
  assert.ok((await save()).canceled);
  dialog.showMessageBox = async () => ({ response: 1 });
  fs.writeFileSync(file, '<CALL:4>W1AW <COMMENT:80>partial<EOR>');
  assert.match((await save()).error, /ADIF record 1/);
  fs.writeFileSync(file, original);
  const manifest = t.mock.method(fs.promises, 'writeFile', async () => {
    throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
  });
  assert.match((await save()).error, /paused.*Disk full/i);
  manifest.mock.restore();
  assert.deepEqual(await store.list(), history);
  dialog.showMessageBox = async () => {
    fs.renameSync(drive, drive + '-offline');
    return { response: 1 };
  };
  assert.match((await save()).error, /drive|folder/i);
  fs.renameSync(drive + '-offline', drive);
  assert.deepEqual(await store.list(), history);
  assert.equal(backupSettings(root).get(file).enabled, false);
  dialog.showMessageBox = async () => ({ response: 1 });
  assert.deepEqual((await save()).versions.map(v => v.contacts), [3]);
});

for (const prior of [true, 'invalid']) {
  test('resume previews displaced history and reuses the verified copy on retry, prior = ' + prior, async t => {
    const { file, root, dialog, store, save, version } = await pausedHistory(t, false, prior);
    const prompts = [];
    dialog.showMessageBox = async (_, options) => {
      prompts.push(options.detail);
      assert.equal(options.defaultId, 0);
      return { response: prompts.length === 2 ? 0 : 1 };
    };
    assert.ok((await save()).canceled);
    assert.match(prompts[0], /0 automatic and 1 recovery/);
    assert.match(prompts[1], /1 automatic and 1 recovery/);
    assert.equal(backupSettings(root).get(file).enabled, false);
    const history = await store.list();
    assert.equal(history.length, 3);
    assert.equal((await store.verify(history[0].id)).contacts, 3);
    await store.verify(version.id);
    assert.deepEqual((await save()).versions.map(v => v.id), [history[0].id]);
    assert.equal(prompts.length, 3);
    assert.equal(backupSettings(root).get(file).enabled, true);
  });
}

test('empty log defers automatic cleanup even with a stale survivor', async t => {
  const { file, dialog, store, save, advance, manager } = await pausedHistory(t, false, true);
  const history = await store.list();
  fs.writeFileSync(file, '');
  dialog.showMessageBox = async () => ({ response: 1 });
  assert.match((await save()).message, /deferred/);
  advance(86400000);
  await manager.tick();
  assert.deepEqual(await store.list(), history);
});

test('a log change during the revised confirmation invalidates the current snapshot', async t => {
  const { file, root, dialog, store, save, version } = await pausedHistory(t, false, true);
  let prompts = 0;
  dialog.showMessageBox = async () => {
    if (++prompts === 2) appendRecords(file, [{ CALL: 'W4AW' }]);
    return { response: 1 };
  };
  assert.match((await save()).error, /changed/);
  assert.equal(backupSettings(root).get(file).enabled, false);
  await store.verify(version.id);
});

test('a malformed daily survivor allows explicit resume without removing any history', async t => {
  const { file, root, dialog, store, save, version, advance, manager } = await pausedHistory(t);
  const live = fs.readFileSync(file);
  await store.create();
  advance(1000);
  fs.writeFileSync(file, '<CALL:5>W3ABC <COMMENT:80>partial<EOR>');
  await store.create();
  fs.writeFileSync(file, live);
  advance(2 * 86400000);
  let defer = false;
  dialog.showMessageBox = async (_, options) => {
    if (!options.buttons.includes('Enable without cleanup')) return { response: 1 };
    assert.equal(options.defaultId, 0);
    return { response: Number(defer) };
  };
  assert.ok((await save()).canceled);
  assert.equal(backupSettings(root).get(file).enabled, false);
  defer = true;
  const result = await save();
  assert.match(result.message, /cleanup deferred/i);
  assert.equal(result.versions.length, 4);
  assert.equal(backupSettings(root).get(file).enabled, true);
  await store.verify(version.id);
  appendRecords(file, [{ CALL: 'W4AW' }]);
  advance(3600000);
  await manager.tick();
  assert.equal((await store.list())[0].contacts, 2);
});

test('resume obtains approval even when only the new snapshot makes a removal due', async t => {
  const { file, prefs, root, store, launch, dialog, call } = fixture(t);
  prefs.save(file, { ...defaults, enabled: false });
  let now = Date.UTC(2026, 11, 1, 12);
  t.mock.method(Date, 'now', () => now);
  const old = await store.create();
  now += 8 * 86400000;
  appendRecords(file, [{ CALL: 'W4AW' }]);
  await launch().idle();
  dialog.showMessageBox = async (_, options) => {
    assert.match(options.detail, /1 automatic and 0 recovery/);
    return { response: 0 };
  };
  assert.ok((await call('save', { policy: defaults })).canceled);
  assert.equal(backupSettings(root).get(file).enabled, false);
  await store.verify(old.version.id);
  assert.equal((await store.list()).length, 2);
});

test('a recovery point arriving during the revised prompt needs its own approval', async t => {
  const { file, root, dialog, store, save, version, advance } = await pausedHistory(t, false, true);
  const pending = store.stageRecovery('pre-delete');
  advance(8 * 86400000);
  let prompts = 0;
  dialog.showMessageBox = async (_, options) => {
    if (++prompts === 2) await store.finishRecovery(pending);
    if (prompts === 3) assert.match(options.detail, /1 automatic and 2 recovery/);
    return { response: 1 };
  };
  assert.match((await save()).error, /history changed/);
  assert.equal(backupSettings(root).get(file).enabled, false);
  await store.verify(version.id);
  assert.equal((await store.list()).length, 4);
  assert.deepEqual((await save()).versions.map(v => v.contacts), [3]);
  assert.equal(prompts, 3);
});

test('Select all skips missing contacts that cannot preserve their ADIF fields and keeps exact export', async t => {
  const { file, dir, call, launch, dialog } = fixture(t);
  const { ADIF_HEADER, serializeAdifFields } = require('../lib/adif-writer');
  const record = (CALL, COMMENT) => ({ CALL, COMMENT, OPERATOR: 'K1ABC', STATION_CALLSIGN: 'K1ABC',
    QSO_DATE: '20261231', TIME_ON: '120000', BAND: '20m', MODE: 'CW',
    APP_POTACAT_UUID: require('node:crypto').randomUUID(), APP_POTACAT_VERSION: '2' });
  const safe = record('W3ABC', '  café <plain text>  ');
  const excluded = [
    serializeAdifFields(record('W1ABC', 'first')).replace('<EOR>', '<NAME:0><EOR>'),
    serializeAdifFields(record('W2ABC', 'Received <NAME:3>Sam')),
  ];
  fs.writeFileSync(file, ADIF_HEADER + [...excluded, serializeAdifFields(safe)].join('\n'));
  await launch().idle();
  const { id } = (await call('manual')).versions.find(v => v.kind === 'manual');
  fs.writeFileSync(file, ADIF_HEADER);
  const session = await call('compare', { id });
  t.after(() => call('compare-close', session));
  let status;
  for (let i = 0; i < 200; i++) {
    status = await call('compare-status', session);
    if (!status.stage) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.deepEqual(status.localPlan, { eligible: 1, excluded: 2 }, status.error);
  const { rows } = await call('compare-page', { ...session, group: 'missing', offset: 0 });
  assert.match(rows[0].recovery.reason, /empty.*NAME/i);
  assert.match(rows[1].recovery.reason, /preserve.*ADIF/i);
  assert.equal(rows[2].recovery.reason, null);
  const all = await call('compare-all', session);
  assert.deepEqual(all.indices, [2]);
  let prompts = 0;
  dialog.showMessageBox = async () => { prompts++; return { response: 1 }; };
  const recover = indices => call('compare-recover', { ...session, indices });
  for (const indices of [[0], [1], [1, 2]]) assert.match((await recover(indices)).error, /recovery candidates/);
  assert.equal(prompts, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), ADIF_HEADER);
  const before = await call('status');
  assert.equal(before.interruption, null);
  assert.deepEqual(before.receipts, []);
  assert.ok(!before.versions.some(v => v.kind === 'safety'));
  const filePath = path.join(dir, 'excluded.adi');
  dialog.showSaveDialog = async () => ({ filePath });
  assert.match((await call('compare-export', { ...session, indices: [0, 1] })).message, /Exported 2/);
  assert.equal(fs.readFileSync(filePath, 'utf8'), ADIF_HEADER + excluded.join('\n') + '\n');
  const result = await recover(all.indices);
  assert.equal(result.recovered, 1, result.error);
  assert.equal(prompts, 1);
  assert.deepEqual(require('../lib/qso-log').readLog(file), [safe]);
  const after = await call('status');
  assert.equal(after.interruption, null);
  assert.equal(after.receipts.length, 1);
});

for (const size of [4096, 4097, 65539]) {
  test('resume defers cleanup for a header-only log of ' + size + ' bytes', async t => {
    const { file, dialog, save, store, version, advance, manager } = await pausedHistory(t);
    const header = 'H'.repeat(size - 6) + '<eOh>\n';
    fs.writeFileSync(file, header);
    dialog.showMessageBox = async () => ({ response: 1 });
    const result = await save();
    assert.ifError(result.error);
    assert.equal(result.policy.enabled, true);
    assert.match(result.message, /cleanup deferred/i);
    advance(86400000);
    await manager.tick();
    assert.equal(manager.failure(file), undefined);
    assert.deepEqual(await store.list(), [version]);
    assert.equal(fs.readFileSync(file, 'utf8'), header);
    appendRecords(file, [{ CALL: 'W2AW' }]);
    advance(86400000);
    await manager.tick();
    const history = await store.list();
    assert.deepEqual(history.map(v => v.kind), ['automatic']);
    assert.equal((await store.verify(history[0].id)).contacts, 1);
  });
}

test('resume checks an incomplete contact beyond a large header and accepts a complete retry', async t => {
  const { file, dialog, save, store, version, root } = await pausedHistory(t);
  const partial = 'é'.repeat(65535) + '<EOH>\r\n' + ' '.repeat(70000) + '<CALL:4>W1AW';
  fs.writeFileSync(file, partial);
  dialog.showMessageBox = async () => ({ response: 1 });
  assert.match((await save()).error, /paused.*incomplete ADIF/i);
  assert.equal(backupSettings(root).get(file).enabled, false);
  assert.deepEqual(await store.list(), [version]);
  assert.equal(fs.readFileSync(file, 'utf8'), partial);
  fs.appendFileSync(file, '<EOR>\n');
  const result = await save();
  assert.ifError(result.error);
  assert.equal(result.policy.enabled, true);
  assert.deepEqual(result.versions.map(v => v.kind), ['automatic']);
  assert.equal((await store.verify(result.versions[0].id)).contacts, 1);
});

async function compareForRecovery(t, env, id) {
  const session = await env.call('compare', { id });
  t.after(() => env.call('compare-close', session));
  for (let i = 0; i < 200; i++) {
    const status = await env.call('compare-status', session);
    assert.ifError(status.error);
    if (!status.stage) return { session, status };
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('Comparison timed out');
}

test('active reader disagreement blocks additions and field edits before confirmation, including retries', async t => {
  const env = fixture(t);
  const { file, call, dir, launch, dialog } = env;
  const { ADIF_HEADER, serializeAdifFields } = require('../lib/adif-writer');
  const record = CALL => ({ CALL, OPERATOR: 'K1ABC', STATION_CALLSIGN: 'K1ABC', MODE: 'CW',
    BAND: '20m', QSO_DATE: '20261201', TIME_ON: '120000', APP_POTACAT_UUID: require('node:crypto').randomUUID() });
  const shared = record('W1ABC');
  const missing = serializeAdifFields(record('W2ABC'));
  const other = record('W3ABC');
  const raw = ADIF_HEADER + serializeAdifFields({ ...shared, NAME: 'Sam', QTH: 'Chicago' }) + '\n' + missing;
  fs.writeFileSync(file, raw);
  await launch().idle();
  const { id } = (await call('manual')).versions.find(v => v.kind === 'manual');
  const live = ADIF_HEADER + serializeAdifFields({ ...shared, NAME: 'Pat' }) + '\n' +
    serializeAdifFields({ ...other, COMMENT: 'Received <NAME:3>Sam' });
  fs.writeFileSync(file, live);
  let prompts = 0;
  dialog.showMessageBox = async () => { prompts++; return { response: 1 }; };
  for (let i = 0; i < 2; i++) {
    const { session, status } = await compareForRecovery(t, env, id);
    assert.deepEqual(status.localPlan, { eligible: 0, excluded: 1 });
    const page = async group => (await call('compare-page', { ...session, group, offset: 0 })).rows[0];
    assert.match((await page('missing')).recovery.reason, /active contact #2/i);
    const changed = await page('changed');
    assert.match(changed.review.reason, /active contact #2/i);
    assert.ok(changed.review.fields.every(field => field === 'protected'));
    assert.ok((await call('compare-all', session)).error);
    assert.ok((await call('compare-recover', { ...session, indices: [1] })).error);
    assert.ok((await call('compare-fill', { ...session, index: 0, names: ['QTH'] })).error);
    assert.ok((await call('compare-replace', { ...session, index: 0, names: ['NAME'] })).error);
    const filePath = path.join(dir, 'export-' + i + '.adi');
    dialog.showSaveDialog = async () => ({ filePath });
    assert.match((await call('compare-export', { ...session, indices: [1] })).message, /Exported 1/);
    assert.equal(fs.readFileSync(filePath, 'utf8'), ADIF_HEADER + missing + '\n');
    await call('compare-close', session);
  }
  assert.equal(prompts, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), live);
  const history = await call('status');
  assert.ok(!history.versions.some(v => v.kind === 'safety'));
  assert.deepEqual(history.receipts, []);
  assert.equal(history.interruption, null);
});

test('whitespace merge history stays export-only and cannot block a clean selection', async t => {
  const env = fixture(t);
  const { file, dir, call, launch, dialog } = env;
  const { ADIF_HEADER, serializeAdifFields } = require('../lib/adif-writer');
  await launch().idle();
  const before = fs.readFileSync(file);
  const base = { OPERATOR: 'K1ABC', STATION_CALLSIGN: 'K1ABC', MODE: 'CW', BAND: '20m',
    QSO_DATE: '20261201', TIME_ON: '120000' };
  appendRecords(file, [{ ...base, CALL: 'W2ABC' }, { ...base, CALL: 'W3ABC', APP_POTACAT_MERGED_UUIDS: ' ' }]);
  const log = require('../lib/qso-log');
  const excluded = serializeAdifFields(log.readLog(file)[2]);
  const { id } = (await call('manual')).versions.find(v => v.kind === 'manual');
  fs.writeFileSync(file, before);
  const { session } = await compareForRecovery(t, env, id);
  const { rows } = await call('compare-page', { ...session, group: 'missing', offset: 0 });
  assert.match(rows[1].recovery.reason, /merge history/i);
  const all = await call('compare-all', session);
  assert.deepEqual(all.indices, [1]);
  let prompts = 0;
  dialog.showMessageBox = async () => { prompts++; return { response: 1 }; };
  const recover = indices => call('compare-recover', { ...session, indices });
  for (const indices of [[2], [1, 2]]) assert.ok((await recover(indices)).error);
  assert.equal(prompts, 0);
  const filePath = path.join(dir, 'merged.adi');
  dialog.showSaveDialog = async () => ({ filePath });
  assert.match((await call('compare-export', { ...session, indices: [2] })).message, /Exported 1/);
  assert.equal(fs.readFileSync(filePath, 'utf8'), ADIF_HEADER + excluded + '\n');
  assert.equal((await recover(all.indices)).recovered, 1);
  assert.equal(prompts, 1);
  assert.deepEqual(log.readLog(file).map(v => v.CALL), ['W1AW', 'W2ABC']);
});
