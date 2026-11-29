// A pulled QSO absorbed as a cross-device look-alike of a local record is
// written to the session log (ctx.log -> sendCatLog), so it shows in a
// Report a Bug. One summary line per pull: the count, then up to 5 as
// CALL DATE TIME with the local record it matched; uuids cut to 8 characters.
// A pull that absorbs nothing writes no such line.
//
// Runs registerCloudIpc against a stubbed electron so the REAL merge code is
// under test, plus the pure line builder in lib/cloud-absorbed-log.js.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const electronStub = { ipcMain: { handle: () => {}, on: () => {} }, dialog: {}, shell: {} };
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronStub;
  return origLoad.call(this, request, ...rest);
};
const { registerCloudIpc } = require('../lib/cloud-ipc');
Module._load = origLoad;
const { absorbedLine } = require('../lib/cloud-absorbed-log');

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (err) { failures++; console.error(`  FAIL ${name}\n       ${err.message}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-cloud-absorbed-'));
const logPath = path.join(tmp, 'potacat_qso_log.adi');
const settings = { cloudSyncEnabled: true, cloudAccessToken: 'x' };
const lines = [];
const ctx = {
  app: { getPath: () => tmp },
  win: null,
  getSettings: () => settings,
  saveSettings: () => {},
  getLogPath: () => logPath,
  loadWorkedQsos: () => {},
  sendToRenderer: () => {},
  log: (msg) => lines.push(msg),
};
const cloud = registerCloudIpc(ctx);
const { onPulled } = cloud.getSyncCallbacks();

const LOCAL_UUID = 'aaaaaaaa-1111-4111-8111-111111111111';
const PULLED_UUID = 'bbbbbbbb-2222-4222-8222-222222222222';

function rec(fields) {
  return Object.entries(fields).map(([k, v]) => `<${k}:${String(v).length}>${v}`).join(' ') + ' <eor>\n';
}
function seed(records) {
  fs.writeFileSync(logPath, 'POTACAT log\n<eoh>\n' + records.map(rec).join(''));
}
function local(call, time, uuid) {
  return {
    CALL: call, FREQ: '14.062000', MODE: 'CW', QSO_DATE: '20261101', TIME_ON: time,
    BAND: '20m', STATION_CALLSIGN: 'K0TST', APP_POTACAT_UUID: uuid, APP_POTACAT_VERSION: '1',
  };
}
function pulled(call, time, uuid) {
  return { uuid, version: 1, adifFields: {
    CALL: call, FREQ: '14.06200', MODE: 'CW', QSO_DATE: '20261101', TIME_ON: time, STATION_CALLSIGN: 'K0TST',
  } };
}
const absorbedLines = () => lines.filter((l) => /absorb|look-alike|same contact/i.test(l));

check('a pull that absorbs one record writes one session-log line', () => {
  lines.length = 0;
  seed([local('N0CALL', '143200', LOCAL_UUID)]);
  onPulled([pulled('N0CALL', '143220', PULLED_UUID)]);
  const got = absorbedLines();
  assert.strictEqual(got.length, 1, `expected 1 line, got ${JSON.stringify(lines)}`);
  const l = got[0];
  assert.ok(l.startsWith('[Cloud] pull: '), l);
  assert.ok(l.includes('1 QSO'), l);
  assert.ok(l.includes('N0CALL 20261101 143220'), 'pulled CALL DATE TIME: ' + l);
  assert.ok(l.includes('143200'), 'local record time: ' + l);
  assert.ok(l.includes('bbbbbbbb') && l.includes('aaaaaaaa'), 'short uuids: ' + l);
  assert.ok(!l.includes(PULLED_UUID) && !l.includes(LOCAL_UUID), 'no full uuid: ' + l);
});

check('a pull that absorbs many records writes one line listing the first 5', () => {
  lines.length = 0;
  const calls = ['K1AAA', 'K1BBB', 'K1CCC', 'K1DDD', 'K1EEE', 'K1FFF', 'K1GGG'];
  seed(calls.map((c, i) => local(c, `15${i}000`, `l${i}000000-0000-4000-8000-000000000000`)));
  onPulled(calls.map((c, i) => pulled(c, `15${i}010`, `p${i}000000-0000-4000-8000-000000000000`)));
  const got = absorbedLines();
  assert.strictEqual(got.length, 1, `expected 1 line, got ${JSON.stringify(lines)}`);
  const l = got[0];
  assert.ok(l.includes('7 QSO'), l);
  for (const c of calls.slice(0, 5)) assert.ok(l.includes(c), `${c} listed: ${l}`);
  for (const c of calls.slice(5)) assert.ok(!l.includes(c), `${c} not listed: ${l}`);
  assert.ok(/2 more/.test(l), 'says how many were left out: ' + l);
});

check('a pull that absorbs nothing writes no absorbed line', () => {
  lines.length = 0;
  seed([local('N0CALL', '143200', LOCAL_UUID)]);
  onPulled([pulled('W0NEW', '160000', PULLED_UUID)]);
  assert.strictEqual(absorbedLines().length, 0, JSON.stringify(lines));
});

check('absorbedLine: empty list gives null', () => {
  assert.strictEqual(absorbedLine([]), null);
  assert.strictEqual(absorbedLine(null), null);
});

check('absorbedLine: local date shown only when it differs', () => {
  const l = absorbedLine([{
    pulled: { CALL: 'N0CALL', QSO_DATE: '20261102', TIME_ON: '000010' }, pulledUuid: 'cccccccc-x',
    local: { CALL: 'N0CALL', QSO_DATE: '20261101', TIME_ON: '235950' }, localUuid: 'dddddddd-y',
  }]);
  assert.ok(l.includes('N0CALL 20261102 000010'), l);
  assert.ok(l.includes('N0CALL 20261101 235950'), l);
});

fs.rmSync(tmp, { recursive: true, force: true });
if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log('\ncloud-absorbed-log: all passed');
