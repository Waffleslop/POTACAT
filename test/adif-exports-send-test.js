#!/usr/bin/env node
'use strict';
// main/adif-exports.js and main/logbook-send.js, started with fakes and a folder of the test's own: no dialog, no window, nothing sent.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ownedValue } = require('../lib/owned-value');
const QsoIdentity = require('../lib/qso-identity');

const owned = (v) => { const o = ownedValue(null); o.set(v); return o; };
const opened = [];
require.cache[require.resolve('electron')] = /** @type {any} */ ({ exports: { shell: { showItemInFolder: (f) => opened.push(f), openExternal: (u) => opened.push(u) } } });

let pass = 0, fail = 0;
const tests = [], test = (name, fn) => tests.push([name, fn]);
const dirs = [], tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-export-')); dirs.push(d); return d; };
const read = (f) => fs.readFileSync(f, 'utf8');

function exportsWith(settings = {}) {
  const t = { asked: [], saves: 0, dir: tmp(), settings, h: {}, mainWin: null, own: 'the window that asked', answer: null };
  const settingsOwner = owned({}), dialog = (kind) => async (win, o) => { t.asked.push({ kind, win, o }); return t.answer || { canceled: true, filePaths: [] }; };
  require('../main/adif-exports')({
    ipcMain: { handle: (n, fn) => { t.h[n] = fn; } }, app: { getPath: (n) => path.join(t.dir, n) }, BrowserWindow: { fromWebContents: () => t.own },
    dialog: { showSaveDialog: dialog('save'), showOpenDialog: dialog('folder') }, windows: { get: (n) => (n === 'main' ? t.mainWin : null) }, settingsOwner,
    saveSettings: (s) => { assert.strictEqual(s, settings); t.saves++; }, fillActivationExport: (list) => list.map((q) => ({ ...q, stationCallsign: 'N0CALL' })),
  }).register();
  settingsOwner.set(settings); t.mainWin = 'the main window'; // both only after the start
  t.ask = (name, ...a) => t.h[name]({ sender: {} }, ...a);
  return t;
}
const qso = (callsign, extra = {}) => ({ callsign, qsoDate: '20270102', timeOn: '010203', mode: 'CW', frequency: '14040', ...extra });

test('the chosen contacts: every field but the row number, and the folder is kept for next time', async () => {
  const t = exportsWith({}), file = path.join(t.dir, 'out.adi');
  t.answer = { filePath: file };
  const rows = [{ idx: 7, CALL: 'K1AAA', MODE: 'FT4', COMMENT: '', NAME: null }, { idx: 8, CALL: 'K2BBB', MODE: 'CW' }];
  assert.deepStrictEqual(await t.ask('export-adif', rows, { fileName: 'potacat_selected.adi' }), { success: true, filePath: file, count: 2 });
  const text = read(file);
  assert.ok(text.startsWith(require('../lib/adif-writer').ADIF_HEADER));
  assert.ok(text.includes('<CALL:5>K1AAA <MODE:4>MFSK <SUBMODE:3>FT4 <EOR>\n') && text.includes('<CALL:5>K2BBB <MODE:2>CW <EOR>\n'), text);
  assert.ok(!/idx|COMMENT|NAME/.test(text.slice(text.indexOf('<CALL'))));
  assert.deepStrictEqual([t.asked[0].win, t.asked[0].o.defaultPath], [t.own, path.join(t.dir, 'documents', 'potacat_selected.adi')]);
  assert.deepStrictEqual([t.settings.lastAdifExportDir, t.saves], [t.dir, 1]);
  t.own = null;
  await t.ask('export-adif', rows, { fileName: '../elsewhere.adi' });
  assert.strictEqual(t.asked[1].win, 'the main window');
  assert.strictEqual(path.dirname(t.asked[1].o.defaultPath), t.dir, 'the folder of last time, and no name that leaves it');
  assert.strictEqual(t.saves, 1, 'the same folder is not saved again');
});
test('each dialog opens over the window that asked, else the main one; the file is named even without call and park', async () => {
  const t = exportsWith();
  for (const own of [t.own, null]) {
    t.own = own; t.asked.length = 0;
    await t.ask('export-activation-adif', { qsos: [qso('K1AAA')] });
    await t.ask('export-activation-adif-perpark', { qsosByPark: { 'US-1': [qso('K1AAA')] } });
    assert.deepStrictEqual(t.asked.map((a) => a.win), [own || t.mainWin, own || t.mainWin]);
  }
  assert.strictEqual(path.basename(t.asked[0].o.defaultPath), 'POTACAT@PARK-20270102.adi');
  assert.ok(t.asked[1].o.properties.includes('openDirectory'));
});
test('closing the dialog writes nothing; a file that cannot be written is said; a folder that is gone is not offered', async () => {
  const t = exportsWith({ lastAdifExportDir: path.join(os.tmpdir(), 'potacat-no-such-folder') });
  assert.strictEqual(await t.ask('export-adif', [{ CALL: 'K1AAA' }]), null);
  assert.deepStrictEqual(await t.ask('export-activation-adif', { qsos: [qso('K1AAA')] }), { success: false });
  assert.deepStrictEqual(await t.ask('export-activation-adif-perpark', { qsosByPark: { 'US-1': [qso('K1AAA')] } }), { success: false });
  assert.strictEqual(path.dirname(t.asked[0].o.defaultPath), path.join(t.dir, 'documents'));
  assert.deepStrictEqual([fs.readdirSync(t.dir), t.saves], [[], 0]);
  t.answer = { filePath: path.join(t.dir, 'missing', 'x.adi') };
  for (const r of [await t.ask('export-adif', []), await t.ask('export-activation-adif', { qsos: [qso('K1AAA')] })]) assert.ok(r.success === false && /ENOENT/.test(r.error));
  assert.strictEqual(t.saves, 0, 'a folder that could not be written to is not remembered');
});
test('an activation: named for call, park and day, with the station filled in', async () => {
  const t = exportsWith(), file = path.join(t.dir, 'a.adi');
  t.answer = { filePath: file };
  assert.deepStrictEqual(await t.ask('export-activation-adif', { qsos: [qso('K1AAA'), qso('K2BBB')], parkRef: 'US-1234', myCallsign: 'N0CALL' }), { success: true, path: file });
  assert.strictEqual(path.basename(t.asked[0].o.defaultPath), 'N0CALL@US-1234-20270102.adi');
  assert.strictEqual((read(file).match(/<STATION_CALLSIGN:6>N0CALL/g) || []).length, 2, read(file));
  assert.strictEqual(t.settings.lastAdifExportDir, t.dir);
});
test('one file per park, in the folder chosen', async () => {
  const t = exportsWith(), to = tmp();
  t.answer = { filePaths: [to] };
  const r = await t.ask('export-activation-adif-perpark', { qsosByPark: { 'US-1': [qso('K1AAA'), qso('K2BBB')], 'US/2': [qso('K1AAA')] }, myCallsign: 'N0CALL' });
  assert.deepStrictEqual(r, { success: true, folder: to, fileCount: 2, totalQsos: 3 });
  assert.deepStrictEqual(fs.readdirSync(to).sort(), ['N0CALL@US-1-20270102.adi', 'N0CALL@US_2-20270102.adi']);
  assert.match(read(path.join(to, 'N0CALL@US-1-20270102.adi')), /K1AAA[\s\S]*N0CALL[\s\S]*K2BBB/);
  assert.deepStrictEqual([t.settings.lastAdifExportDir, t.saves], [to, 1]);
});
test("POTA's upload: the file is written here, shown, and the page opened; nothing is posted", async () => {
  const t = exportsWith();
  opened.length = 0;
  const r = await t.ask('upload-activation-to-pota', { qsos: [qso('K1AAA')], parkRef: 'US-1/2', myCallsign: 'N0CALL/P' });
  const file = path.join(t.dir, 'userData', 'pota-uploads', 'N0CALL_P@US-1_2-20270102.adi');
  assert.deepStrictEqual(r, { success: true, path: file, fileName: path.basename(file), qsoCount: 1 });
  assert.deepStrictEqual(opened, [file, 'https://pota.app/adifupload']);
  assert.match(read(file), /N0CALL/);
});
test('no contacts: said, and no dialog opens', async () => {
  const t = exportsWith();
  for (const [name, error] of [['export-activation-adif', 'No contacts to export'], ['upload-activation-to-pota', 'No contacts to upload'], ['export-activation-adif-perpark', 'No contacts to export']])
    assert.deepStrictEqual(await t.ask(name, { qsos: [], qsosByPark: {} }), { success: false, error });
  assert.deepStrictEqual(t.asked, []);
});

const ready = { logbookType: 'log4om', lotwEnable: true, lotwStationLocation: 'Home', lotwLogin: 'l', lotwPassword: 'p', clublogEmail: 'e', clublogPassword: 'p', clublogCallsign: 'N0CALL' };
function sendWith(settings) {
  const t = { lines: [], sent: [], h: {}, log: path.join(tmp(), 'log.adi'), refuse: '' };
  const did = (name, value) => async (...a) => { t.sent.push([name, ...a]); return value; };
  const send = (name) => async (q, ...a) => { t.sent.push([name, q.callsign, ...a]); if (q.callsign === t.refuse) throw new Error('no answer'); };
  fs.writeFileSync(t.log, 'x <EOH>\n' + [['K1AAA', 'Y'], ['K2BBB', 'N'], ['K3CCC', 'N']].map(([c, s]) => `<CALL:5>${c} <QSO_DATE:8>20270102 <TIME_ON:6>010203 <BAND:3>20m <MODE:2>CW <LOTW_QSL_SENT:1>${s} <EOR>\n`).join(''));
  t.before = read(t.log);
  const settingsOwner = owned({});
  require('../main/logbook-send')({
    ipcMain: { handle: (n, fn) => { t.h[n] = fn; } }, settingsOwner, sendCatLog: (l) => t.lines.push(l), qsoLogPath: () => t.log,
    rawQsoToQsoData: (q) => ({ callsign: q.CALL }), forwardToLogbook: send('logger'), sendToQrzLogbook: send('qrz'),
  }).register({ lotwUpload: did('lotw', { ok: true, message: 'up' }), lotwDownloadConfirmations: did('confirmations', { ok: true, message: 'down' }), clublogUpload: did('clublog', { ok: true, message: 'club' }) });
  settingsOwner.set(settings);
  t.send = (service, ...calls) => t.h['logbook-send'](null, { service, identities: calls.map((CALL) => QsoIdentity.of({ CALL, QSO_DATE: '20270102', TIME_ON: '010203', BAND: '20m', MODE: 'CW' })) });
  return t;
}
test('the menu: what is not set up is greyed with its reason, and no password goes to the window', () => {
  const items = sendWith({ ...ready, logbookType: '' }).h['logbook-send-menu'](), by = Object.fromEntries(items.map((i) => [i.id, i]));
  assert.deepStrictEqual([by.resend.enabled, by.clublog.enabled, by['lotw-download'].enabled], [false, true, true]);
  assert.ok(by.resend.reason && items.every((i) => Object.keys(i).join() === 'id,label,enabled,reason'));
});
test('a service that is not set up, and no contacts chosen: said, and nothing is sent', async () => {
  const t = sendWith({});
  for (const service of ['resend', 'lotw-upload', 'lotw-download', 'clublog', 'qrz', 'wavelog']) {
    const r = await t.send(service, 'K1AAA');
    assert.ok(r.ok === false && /in Settings >/.test(r.message), service + ': ' + r.message);
  }
  const u = sendWith(ready);
  assert.deepStrictEqual(await u.send('resend', 'K9ZZZ'), { ok: false, message: 'No QSOs to send.' });
  u.log = path.join(path.dirname(u.log), 'other.adi'); fs.mkdirSync(u.log);
  assert.match((await u.send('resend', 'K1AAA')).message, /^Could not read the QSO log|^No QSOs/, 'the log of now');
  assert.deepStrictEqual([t.sent, u.sent], [[], []]);
});
test('to the logger again: only the chosen ones, in log order; one that fails does not stop the rest', async () => {
  const t = sendWith(ready);
  t.refuse = 'K1AAA';
  assert.deepStrictEqual(await t.send('resend', 'K3CCC', 'K1AAA'), { ok: true, message: 'Sent 1 of 2 QSOs to your logger.' });
  assert.deepStrictEqual(t.sent, [['logger', 'K1AAA'], ['logger', 'K3CCC']]);
  assert.strictEqual(t.lines.length, 4);
  assert.match(t.lines[1], /K1AAA FAILED: no answer/);
  assert.strictEqual(read(t.log), t.before, 'the log is only read');
});
test('QRZ and Wavelog: each its own way; Wavelog whatever the logger is', async () => {
  const s = { ...ready, qrzLogbook: true, qrzApiKey: 'k', wavelogUrl: 'u', wavelogApiKey: 'k', wavelogStationId: '1', logbookHost: 'h' };
  const t = sendWith(s), items = Object.fromEntries(t.h['logbook-send-menu']().map((i) => [i.id, i]));
  for (const id of ['qrz', 'wavelog']) assert.strictEqual(items[id].enabled, true, id + ': ' + items[id].reason);
  assert.deepStrictEqual(await t.send('qrz', 'K2BBB'), { ok: true, message: 'Sent 1 QSO to QRZ Logbook.' });
  t.refuse = 'K2BBB';
  const r = await t.send('wavelog', 'K2BBB');
  assert.ok(r.ok === false && /1 failed \(K2BBB: no answer\)/.test(r.message), r.message);
  assert.deepStrictEqual(t.sent, [['qrz', 'K2BBB'], ['logger', 'K2BBB', { ...s, logbookType: 'wavelog' }]]);
});
test('Club Log gets the chosen records; LoTW picks them again and leaves out the ones already sent', async () => {
  const t = sendWith(ready);
  assert.strictEqual((await t.send('clublog', 'K2BBB')).message, 'club');
  assert.deepStrictEqual(t.sent[0][1].records.map((q) => q.CALL), ['K2BBB']);
  assert.strictEqual((await t.send('lotw-download')).message, 'down');
  assert.strictEqual((await t.send('lotw-upload', 'K1AAA', 'K2BBB')).message, 'up');
  assert.match(t.sent[2][1].nothingMessage, /already marked as sent to LoTW/);
  const all = require('../lib/adif').parseAllRawQsos(t.log);
  assert.deepStrictEqual(t.sent[2][1].pick(all).map((q) => q.CALL), ['K2BBB']);
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message).slice(0, 700)); }
  }
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
