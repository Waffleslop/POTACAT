'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { holdRecovered, automaticRecords } = require('../lib/logbook-upload-holds');
const { logbookBackups } = require('../lib/logbook-backup');
const { appendRecords, readLog, mutateLog } = require('../lib/qso-log');
const LotwAuto = require('../lib/lotw-auto-upload');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-upload-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'backups', 'logbooks');
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(dir, 'contacts.adi');
  const qso = { CALL: 'W1AW', QSO_DATE: '20261231', TIME_ON: '120000', MODE: 'CW', BAND: '20m' };
  appendRecords(file, [{ ...qso }, { ...qso, TIME_ON: '120010', BAND: '40m' }]);
  const [held, other] = readLog(file);
  holdRecovered(root, file, [held]);
  return { dir, root, file, held, other, name: logbookBackups(root, file).dir + '.upload-holds.json' };
}

test('holds persist across edits, merges and later recoveries without leaking into another log', t => {
  const { root, file, held, other, name } = fixture(t);
  const alias = { APP_POTACAT_UUID: randomUUID(), APP_POTACAT_MERGED_UUIDS: held.APP_POTACAT_UUID.toUpperCase() };
  const rows = [held, { ...held, COMMENT: 'edited' }, alias, other];
  assert.deepEqual(automaticRecords(root, file, rows), [other]);
  assert.deepEqual(automaticRecords(root, file + '.other', rows), rows);
  holdRecovered(root, file, [other]);
  assert.deepEqual(automaticRecords(root, file, rows), []);
  assert.ok(!fs.readFileSync(name, 'utf8').includes(held.CALL));
  assert.equal(held.LOTW_QSL_SENT, undefined);
  const data = JSON.parse(fs.readFileSync(name));
  data.ids.pop();
  fs.writeFileSync(name, JSON.stringify(data));
  assert.throws(() => automaticRecords(root, file, rows), /Invalid/);
});

test('the real quiet timer filters held contacts and a same-minute upload cannot falsely stamp one', async t => {
  const { dir, file, held, other, name } = fixture(t);
  const batches = [], messages = [];
  // No real TQSL process, credentials or network.
  t.mock.method(require('node:child_process'), 'execFile', (exe, args, opts, done) => {
    batches.push(readLog(path.join(dir, 'lotw-upload-0.adi')).map(q => q.APP_POTACAT_UUID));
    done(null, '', '');
  });
  const service = require('../main/logbook-uploads')({
    app: { getPath: () => dir }, fs, path, ipcMain: { handle() {} },
    LotwAuto: { ...LotwAuto, createQuietTimer: options => options },
    activationParkRefList: () => [], sendCatLog: line => messages.push(line),
    parseAllRawQsos: readLog, mutateQsoLog: fn => mutateLog(file, fn),
    saveSettings() {}, getQsoWindow: () => null, stationLocationFillFor: () => ({}),
  });
  service.share({ settings: { adifLogPath: file, lotwEnable: true, lotwAutoUpload: true,
    tqslPath: process.execPath, lotwStationLocation: 'Home', myCallsign: 'K1ABC' } });
  const api = service.register();
  const run = api.lotwAutoTimer.run();
  assert.equal(service.busy(), true);
  await run;
  assert.equal(service.busy(), false);
  assert.deepEqual(batches, [[other.APP_POTACAT_UUID]]);
  assert.equal(readLog(file)[0].LOTW_QSL_SENT, undefined);
  assert.equal(readLog(file)[1].LOTW_QSL_SENT, 'Y');
  fs.writeFileSync(name, '{');
  await api.lotwAutoTimer.run();
  assert.equal(batches.length, 1);
  assert.ok(messages.some(line => line.includes('Cannot check recovery upload holds')));
  await api.lotwUpload({ pick: LotwAuto.unsentOnly });
  assert.deepEqual(batches[1], [held.APP_POTACAT_UUID]);
  assert.equal(readLog(file)[0].LOTW_QSL_SENT, 'Y');
});
