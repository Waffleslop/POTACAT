'use strict';
// Run the actual factories without Electron, a radio, or external accounts.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ownedValue, ownedValues } = require('../lib/owned-value');
const startRotor = require('../main/rotor');
const startQrz = require('../main/qrz');
const startUploads = require('../main/logbook-uploads');
const startImport = require('../main/log-import');

function handlers() {
  const routes = new Map();
  return {
    routes,
    ipcMain: {
      handle(name, fn) {
        assert.ok(!routes.has(name), 'duplicate IPC handler ' + name);
        routes.set(name, fn);
      },
    },
  };
}

test('logbook handlers and automatic uploads wait for Electron readiness', async () => {
  const { routes, ipcMain } = handlers();
  const timers = [];
  const settingsOwner = ownedValue();
  const uploads = startUploads({
    settingsOwner, ipcMain,
    LotwAuto: {
      createQuietTimer(options) { timers.push(options); return options; },
      autoUploadOn: (s) => s.enabled,
    },
  });
  const windows = ownedValues(['main']);
  const imports = startImport({
    windows, ipcMain,
    BrowserWindow: { fromWebContents: () => null },
    dialog: { showOpenDialog: async (parent) => {
      assert.equal(parent, currentWindow);
      return { canceled: true };
    } },
  });
  let currentWindow = {};
  assert.equal(routes.size, 0);
  assert.equal(timers.length, 0);
  settingsOwner.set({ enabled: true });
  const api = uploads.register();
  imports.register();
  assert.deepEqual([...routes.keys()].sort(), [
    'clublog-upload', 'import-adif', 'lotw-download-confirmations', 'lotw-locations', 'lotw-upload',
  ]);
  assert.equal(timers.length, 1);
  assert.equal(api.lotwAutoTimer, timers[0]);
  settingsOwner.set({ enabled: false });
  windows.set('main', currentWindow);
  assert.equal(await timers[0].run(), null);
  assert.equal(await routes.get('import-adif')({ sender: {} }), null);
  assert.equal((await routes.get('clublog-upload')({}, {})).ok, false);
  currentWindow = { second: true };
  windows.set('main', currentWindow); // closed and opened again
  assert.equal(await routes.get('import-adif')({ sender: {} }), null);
});

test('QRZ and the map use the current operator and callsign database', async () => {
  const { routes, ipcMain } = handlers();
  const settingsOwner = ownedValue(), ctyOwner = ownedValue();
  const qrz = startQrz({
    settingsOwner, ctyOwner, ipcMain,
    QrzClient: { checkApiKey: async (_, call) => call },
    resolveCallsign: (call, database) => database[call],
    getCallAreaCoords: () => null,
  });
  settingsOwner.set({ myCallsign: 'W1AW' });
  assert.equal(routes.size, 0);
  const { qrzDownloadLogbook } = qrz.register();
  assert.deepEqual([...routes.keys()].sort(), [
    'qrz-check-sub', 'qrz-debug-dump', 'qrz-download-logbook', 'qrz-lookup', 'qrz-verify-api-key', 'resolve-callsign-geo',
  ]);
  const verify = routes.get('qrz-verify-api-key');
  const locate = routes.get('resolve-callsign-geo');
  assert.equal(await verify({}, 'test'), 'W1AW');
  assert.equal(locate({}, 'W1AW'), null);
  const entity = { lat: 40, lon: -100, name: 'United States' };
  settingsOwner.set({ myCallsign: 'N0CALL' });
  ctyOwner.set({ W1AW: entity });
  assert.equal(await verify({}, 'test'), 'N0CALL');
  assert.deepEqual(locate({}, 'W1AW'), { ...entity, source: 'cty' });
  ctyOwner.set({ W1AW: { ...entity, lat: 41 } });
  assert.equal(locate({}, 'W1AW').lat, 41, 'a country file loaded later');
  const download = await qrzDownloadLogbook();
  assert.equal(download.ok, false);
  assert.deepEqual(await routes.get('qrz-download-logbook')(), download);
});

test('changing the rotor destination reuses the socket and sends to the new station', () => {
  const sent = [];
  let sockets = 0;
  const settingsOwner = ownedValue();
  const rotor = startRotor({
    settingsOwner,
    sendCatLog() {},
    dgram: { createSocket() {
      sockets++;
      return { send(bytes, port, host) { sent.push([String(bytes), port, host]); } };
    } },
  });
  settingsOwner.set({});
  rotor.sendRotorBearing(90);
  settingsOwner.set({ rotorHost: 'localhost', rotorPort: 12345 });
  rotor.sendRotorBearing(180);
  assert.equal(sockets, 1);
  assert.deepEqual(sent, [
    ['<PST><AZIMUTH>90</AZIMUTH></PST>', 12040, '127.0.0.1'],
    ['<PST><AZIMUTH>180</AZIMUTH></PST>', 12345, 'localhost'],
  ]);
});

test('settings saved while a gateway list is on its way: the file reads and saves the new ones after the wait', async () => {
  const own = (value) => { const o = ownedValue(); o.set(value); return o; };
  let answer = null;
  const patOwner = own({ rmslist: () => new Promise((resolve) => { answer = resolve; }) });
  const before = { winlinkPrediction: false, winlinkListCodes: 'OTHER' }, after = { ...before }, saved = [];
  const settingsOwner = own(before);
  const gateways = require('../main/winlink-gateways')({
    patOwner, patCodesOwner: own(['PUBLIC']), settingsOwner, winlinkLog() {}, saveSettings: (s) => { saved.push(s); },
    winlinkReachOpts: () => ({}), winlinkState: { setGateways() {} }, _voacapService: {},
  });
  const list = gateways.winlinkGateways('ardop', '');
  await new Promise((resolve) => { setImmediate(resolve); });
  settingsOwner.set(after); // the operator saves Settings meanwhile
  answer([]);
  assert.equal((await list).ok, true);
  assert.equal(before.winlinkListCodes, 'OTHER');
  assert.equal(after.winlinkListCodes, 'PUBLIC');
  assert.equal(saved.length, 1);
  assert.equal(saved[0], after);
});
