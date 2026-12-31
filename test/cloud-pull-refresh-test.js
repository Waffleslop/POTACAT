const { readSrc } = require('./_src');
// GitHub #1311: QSOs another device logged arrived by the Cloud pull and were
// written to the log file, but the open Logbook window was never told to
// reload, so it showed them only after a restart. The N3FJP pull and every
// other path that changes the log send 'qso-popout-refresh'.
//
// mergePulledQsos must call ctx.onLogMerged once per pull that changed the
// log (a QSO added, updated or deleted), and never for a pull that changed
// nothing; main.js's hook must refresh the Logbook window and worked parks.
//
// Runs registerCloudIpc against a stubbed electron so the REAL merge code is
// under test.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const electronStub = {
  ipcMain: { handle: () => {}, on: () => {} },
  dialog: {},
  shell: {},
};
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronStub;
  return origLoad.call(this, request, ...rest);
};
const { registerCloudIpc } = require('../lib/cloud-ipc');
Module._load = origLoad;

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  ok   ${name}`); }
  catch (err) { failures++; console.error(`  FAIL ${name}\n       ${err.message}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-cloud-pull-refresh-'));
const logPath = path.join(tmp, 'potacat_qso_log.adi');
// A cursor already saved: an ordinary background pull, not the first backfill.
const settings = { cloudSyncEnabled: true, cloudAccessToken: 'x', cloudLastSyncTimestamp: '2026-12-15T00:00:00Z' };
let merged = 0;
const checkpoints = [];
let worked = 0;
const ctx = {
  app: { getPath: () => tmp },
  win: null,
  getSettings: () => settings,
  saveSettings: () => {},
  getLogPath: () => logPath,
  checkpoint: (file, reason) => checkpoints.push({ reason, original: fs.readFileSync(file, 'utf8') }),
  loadWorkedQsos: () => { worked++; },
  onLogMerged: () => { merged++; },
  sendToRenderer: () => {},
  log: () => {},
};
const cloud = registerCloudIpc(ctx);
const { onPulled } = cloud.getSyncCallbacks();

const OWN = {
  CALL: 'W1AW', FREQ: '14.074000', MODE: 'FT8', QSO_DATE: '20261215',
  TIME_ON: '144700', BAND: '20m', STATION_CALLSIGN: 'K0TST',
  APP_POTACAT_UUID: 'uuid-own', APP_POTACAT_VERSION: '1',
};
const recs = Object.entries(OWN).map(([k, v]) => `<${k}:${String(v).length}>${v}`).join(' ');
fs.writeFileSync(logPath, `POTACAT log\n<eoh>\n${recs} <eor>\n`);

const OTHER_SHACK = {
  CALL: 'K2ABC', FREQ: '7.030000', MODE: 'CW', QSO_DATE: '20261215',
  TIME_ON: '150100', BAND: '40m', STATION_CALLSIGN: 'K0TST',
};

(async () => {
  await check('an empty pull refreshes nothing', async () => {
    merged = 0;
    await onPulled([]);
    assert.strictEqual(merged, 0);
  });

  await check('a QSO from the other shack refreshes the windows once', async () => {
    merged = 0; worked = 0;
    await onPulled([{ uuid: 'uuid-other', version: 1, adifFields: OTHER_SHACK }]);
    assert.strictEqual(merged, 1, `onLogMerged called ${merged} times`);
    assert.strictEqual(worked, 1, 'worked marks reload as before');
  });

  await check('pulling the same QSO again (no change) refreshes nothing', async () => {
    merged = 0;
    await onPulled([{ uuid: 'uuid-other', version: 1, adifFields: OTHER_SHACK }]);
    assert.strictEqual(merged, 0);
  });

  await check('an edit made on the other shack refreshes the windows', async () => {
    merged = 0;
    assert.strictEqual(checkpoints.length, 0, 'no copy on append or replay');
    const original = fs.readFileSync(logPath, 'utf8');
    await onPulled([{ uuid: 'uuid-other', version: 2, adifFields: { ...OTHER_SHACK, RST_SENT: '579' } }]);
    assert.deepStrictEqual(checkpoints[0], { reason: 'pre-cloud-merge', original });
    assert.strictEqual(merged, 1);
  });

  await check('a delete made on the other shack refreshes the windows', async () => {
    merged = 0;
    assert.strictEqual(checkpoints.length, 1);
    const original = fs.readFileSync(logPath, 'utf8');
    const save = ctx.checkpoint;
    ctx.checkpoint = () => { throw new Error('disk full'); };
    try {
      await assert.rejects(onPulled([{ uuid: 'uuid-other', version: 3, isDeleted: true }]), /disk full/);
      assert.strictEqual(fs.readFileSync(logPath, 'utf8'), original);
    } finally { ctx.checkpoint = save; }
    await onPulled([{ uuid: 'uuid-other', version: 3, isDeleted: true }]);
    assert.deepStrictEqual(checkpoints[1], { reason: 'pre-cloud-merge', original });
    assert.strictEqual(merged, 1);
  });

  await check('a failing refresh never breaks the pull', async () => {
    const saved = ctx.onLogMerged;
    ctx.onLogMerged = () => { throw new Error('window gone'); };
    try {
      await onPulled([{ uuid: 'uuid-new', version: 1, adifFields: { ...OTHER_SHACK, CALL: 'N3XYZ', TIME_ON: '152000' } }]);
    } finally { ctx.onLogMerged = saved; }
  });

  await check('main.js: the pull hook refreshes the Logbook window and worked parks', () => {
    const src = readSrc(path.join(__dirname, '..', 'main.js'));
    const at = src.indexOf('cloudIpc = registerCloudIpc({');
    assert.ok(at !== -1, 'registerCloudIpc call not found');
    const block = src.slice(at, at + 4000);
    const hook = block.match(/onLogMerged:\s*\(\)\s*=>\s*\{([\s\S]*?)\r?\n\s*\},/);
    assert.ok(hook, 'onLogMerged hook not passed to registerCloudIpc');
    assert.ok(/qsoPopoutWin\.webContents\.send\('qso-popout-refresh'\)/.test(hook[1]), 'hook must send qso-popout-refresh');
    assert.ok(/loadWorkedParks\(\)/.test(hook[1]), 'hook must reload worked parks');
  });

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
  console.log('\ncloud-pull-refresh-test: all passed');
})();
