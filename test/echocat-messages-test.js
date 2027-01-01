#!/usr/bin/env node
'use strict';
// The ECHOCAT message handlers that moved out of connectRemote() into main/echocat-*.js, started as the
// app starts them and driven through the real server (lib/remote-server.js) by an owner and by a guest:
//   - each handler is on every new server, and only once
//   - a handler uses the settings and the window of the moment the message arrives
//   - what a Guest Pass may not send never reaches a handler
// Run: node test/echocat-messages-test.js
const assert = require('assert');
const WebSocket = require('ws');
const { RemoteServer } = require('../lib/remote-server');

let passed = 0, failed = 0;
const waiting = [];
function test(name, fn) {
  const ok = () => { passed++; console.log('  ok  ' + name); };
  const bad = (e) => { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); };
  try { const r = fn(); if (r && typeof r.then === 'function') waiting.push(r.then(ok, bad)); else ok(); }
  catch (e) { bad(e); }
}
function fakeWs({ guest } = {}) {
  const ws = { readyState: WebSocket.OPEN, _authenticated: true, sent: [], _socket: { remoteAddress: '127.0.0.1' } };
  ws.send = (wire) => ws.sent.push(JSON.parse(wire));
  ws.close = () => { ws.readyState = WebSocket.CLOSED; };
  if (guest) ws._passSession = { code: 'otter-newt-mosaic-rooster', sessionId: 'x'.repeat(64) };
  return ws;
}
function serverWith(ws) {
  const rs = new RemoteServer();
  rs._client = ws;
  rs._clients.add(ws);
  return rs;
}

/** main.js as far as these files see it: its hooks, its settings, its window, and the calls they are handed. */
function station() {
  const hooks = [], calls = [], saved = [], toWindow = [];
  const s = { settings: { watchlist: '', echoFilters: {} }, hooks, calls, saved, toWindow };
  s.win = { isDestroyed: () => false, webContents: { send: (...a) => toWindow.push(a), executeJavaScript: async () => { calls.push(['executeJavaScript']); return [{ deviceId: 'a1', label: 'Radio CODEC', kind: 'audioinput' }]; } } };
  const onRemoteServer = (fn) => hooks.push(fn);
  const getSettings = () => s.settings, getWin = () => s.win;
  const saveSettings = (x) => saved.push(x);
  const call = (name, value) => (...a) => { calls.push([name, ...a]); return value; };
  require('../main/echocat-spot-filters')({ onRemoteServer, getSettings, saveSettings, getWin, activeRigBands: () => ['20m', '40m'], changeSpotHides: call('changeSpotHides'), changeSpotSkips: call('changeSpotSkips') });
  require('../main/echocat-watchlist')({ onRemoteServer, getSettings, saveSettings, getWin, markUserActive: call('markUserActive'), sendCatLog: call('sendCatLog'), updateRemoteSettings: call('updateRemoteSettings') });
  require('../main/echocat-spot-sources')({ onRemoteServer, getSettings, saveSettings, getWin, connectCluster: call('connectCluster'), disconnectCluster: call('disconnectCluster'), refreshSpots: call('refreshSpots'), applyClusterNodeChoice: call('applyClusterNodeChoice', { ok: true }) });
  require('../main/echocat-clock')({ onRemoteServer, stationClockNtpRawLevel: () => 0, stationClockApply: call('stationClockApply'), sendCatLog: call('sendCatLog') });
  require('../main/echocat-diagnostics')({ onRemoteServer, gatherDesktopDiagnostic: (requestId, redact) => { calls.push(['gatherDesktopDiagnostic', requestId, redact]); if (s.diagnosticFails) throw new Error('no disk'); return { type: 'diagnostic-snapshot', requestId, source: 'desktop' }; }, appendDiagnosticLog: call('appendDiagnosticLog') });
  s.kiwi = { client: null, active: false, mode: '' };
  require('../main/echocat-kiwi')({ onRemoteServer, getSettings, sendCatLog: call('sendCatLog'), getKiwiClient: () => s.kiwi.client, isKiwiActive: () => s.kiwi.active, dialMode: () => s.kiwi.mode });
  s.sstv = { win: null, open: null, toWindow: [] };
  require('../main/echocat-sstv')({ onRemoteServer, getOpenSstvPopout: () => s.sstv.open, getSstvPopoutWin: () => s.sstv.win, ensureSstvGalleryDirAsync: async () => { calls.push(['ensureSstvGalleryDirAsync']); return ''; }, sstvGalleryDeps: () => ({}), getSstvGalleryDir: call('getSstvGalleryDir', ''), sendCatLog: call('sendCatLog') });
  require('../main/echocat-device-prefs')({ onRemoteServer, getSettings, saveSettings, getWin, updateRemoteSettings: call('updateRemoteSettings'), sendCatLog: call('sendCatLog') });
  require('../main/echocat-audio')({ onRemoteServer, ipcMain: { emit: (...a) => calls.push(['ipcMain.emit', ...a]) }, getSettings, getWin, sendCatLog: call('sendCatLog'), currentRxLevel: () => 0.5 });
  require('../main/echocat-preferences')({ onRemoteServer, getSettings, saveSettings, updateRemoteSettings: call('updateRemoteSettings'), getWin, applyTuneStep: call('applyTuneStep'), applyTuneSnap: call('applyTuneSnap'), currentTuneStepHz: call('currentTuneStepHz', 100) });
  s.cty = null; s.parks = new Map(); s.qrz = { configured: false, lookup: async () => null };
  const resolveCallsign = (c, db) => { calls.push(['resolveCallsign', c]); return db ? db[c] || null : null; };
  require('../main/echocat-lookups')({ onRemoteServer, getSettings, getCtyDb: () => s.cty, qrz: s.qrz, resolveCallsign, contactCardData: async (req) => { calls.push(['contactCardData', req]); return { call: req.call }; }, sendCatLog: call('sendCatLog') });
  require('../main/echocat-awards')({ onRemoteServer, getSettings, buildDxccData: async () => { calls.push(['buildDxccData']); return { entities: [] }; }, currentWorkedRoster: () => { calls.push(['currentWorkedRoster']); return null; }, sendCatLog: call('sendCatLog') });
  require('../main/echocat-activation-map')({ onRemoteServer, app: { getPath: () => require('os').tmpdir() }, getSettings, getParksMap: () => { calls.push(['getParksMap']); return s.parks; }, getCtyDb: () => s.cty, resolveCallsign, getCallAreaCoords: () => null, sendCatLog: call('sendCatLog') });
  s.files = [];
  require('../main/echocat-pairing')({ onRemoteServer, getSettings, saveSettings, getWin, profileDir: (c) => require('path').join(require('os').tmpdir(), 'potacat-no-such-profile-' + process.pid, c), profileSettingsPath: (c) => c + '.json', _readJsonSafe: () => ({}), _writeJsonAtomic: (p, o) => s.files.push([p, o]) });
  s.parksArray = [];
  require('../main/echocat-events')({ onRemoteServer, fetchActiveEvents: call('fetchActiveEvents'), setEventSubscription: call('setEventSubscription'), setEventItemManual: call('setEventItemManual'), sendCatLog: call('sendCatLog') });
  require('../main/echocat-parks')({ onRemoteServer, getParksArray: () => { calls.push(['getParksArray']); return s.parksArray; }, setParkCounty: call('setParkCounty', { ok: true }), sendCatLog: call('sendCatLog') });
  s.wire = (rs) => { for (const h of hooks) h(rs); };
  return s;
}
const MOVED = ['set-echo-filters', 'hide-spot', 'unhide-spot', 'skip-spot', 'set-spot-mute-rules', 'watchlist-edit', 'set-sources', 'set-cluster-node',
  'clock-apply', 'request-diagnostic', 'kiwi-connect', 'kiwi-tune',
  'sstv-open', 'sstv-get-compose', 'sstv-get-gallery', 'sstv-get-gallery-image', 'save-cw-macros', 'save-echo-pref',
  'get-audio-devices', 'set-rx-level', 'rx-level-refused',
  'toggle-rotor', 'set-scan-dwell', 'set-max-age', 'set-dist-unit', 'set-cw-filter', 'set-ssb-filter', 'set-digital-filter', 'set-enable-split', 'set-tune-click',
  'set-tune-step', 'set-tune-snap', 'tune-step-refused',
  'qrz-lookup', 'get-contact-card', 'lookup-call', 'award-table-get', 'get-activation-map-data',
  'paired-devices-changed', 'pending-pair-links-changed',
  'refresh-events', 'set-event-subscription', 'set-event-progress', 'set-park-county', 'search-parks', 'nearby-parks'];

console.log('ECHOCAT messages in main/echocat-*.js');
test('each file adds one hook, and a new server gets every handler once', () => {
  const s = station();
  assert.strictEqual(s.hooks.length, 16);
  for (let i = 0; i < 2; i++) { // a server, then the one that replaces it
    const rs = serverWith(fakeWs());
    s.wire(rs);
    for (const ev of MOVED) assert.strictEqual(rs.listenerCount(ev), 1, ev);
  }
});

test('an owner changes the spot sources: saved, the window told, cluster and spots restarted', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  rs._handleMessage(ws, { type: 'set-sources', sources: { pota: false, cluster: true } }, null);
  assert.strictEqual(s.settings.enablePota, false);
  assert.strictEqual(s.settings.enableCluster, true);
  assert.deepStrictEqual(s.saved, [s.settings]);
  assert.deepStrictEqual(s.toWindow, [['reload-prefs']]);
  assert.deepStrictEqual(s.calls.map((c) => c[0]), ['connectCluster', 'refreshSpots']);
});

test('a handler uses the settings and the window main.js has when the message arrives', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  const first = s.settings;
  s.settings = { watchlist: 'K1ABC', echoFilters: {} }; // main.js replaced the object (a settings save, an import)
  const laterWindow = [];
  s.win = { isDestroyed: () => false, webContents: { send: (...a) => laterWindow.push(a) } };
  rs._handleMessage(ws, { type: 'watchlist-edit', add: ['W1AW'], reqId: 'r7' }, null);
  assert.strictEqual(first.watchlist, '', 'the replaced object is left alone');
  assert.ok(/K1ABC/.test(s.settings.watchlist) && /W1AW/.test(s.settings.watchlist), s.settings.watchlist);
  assert.deepStrictEqual(s.toWindow, []);
  assert.deepStrictEqual(laterWindow.map((a) => a[0]), ['watchlist-updated']);
  const reply = ws.sent.find((m) => m.type === 'watchlist-result');
  assert.ok(reply && reply.ok === true && reply.reqId === 'r7', JSON.stringify(reply));
  assert.deepStrictEqual(s.calls.map((c) => c[0]), ['markUserActive', 'sendCatLog', 'updateRemoteSettings']);
});

test('hide, unhide and skip go to the one list; mute rules are saved and sent back with the filters', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  rs._handleMessage(ws, { type: 'hide-spot', call: 'K2XYZ', key: '*', expiresAt: 123 }, null);
  rs._handleMessage(ws, { type: 'unhide-spot', call: 'K2XYZ', key: '*' }, null);
  rs._handleMessage(ws, { type: 'skip-spot', call: 'K2XYZ', frequency: '7030.0', skipped: true }, null);
  assert.deepStrictEqual(s.calls.map((c) => c[0]), ['changeSpotHides', 'changeSpotHides', 'changeSpotSkips']);
  assert.deepStrictEqual(s.calls[2].slice(1), ['K2XYZ', '7030.0', true]);
  rs._handleMessage(ws, { type: 'set-spot-mute-rules', rules: [] }, null);
  assert.ok(Array.isArray(s.settings.spotMuteRules));
  assert.deepStrictEqual(s.toWindow.map((a) => a[0]), ['spot-mute-rules']);
});

test('the cluster node answer carries the request id', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  rs._handleMessage(ws, { type: 'set-cluster-node', id: 'n1', enabled: true, reqId: 'r9' }, null);
  assert.deepStrictEqual(s.calls, [['applyClusterNodeChoice', 'n1', true, 'ECHOCAT']]);
  const reply = ws.sent.find((m) => m.type === 'cluster-node-result');
  assert.ok(reply && reply.ok === true && reply.reqId === 'r9', JSON.stringify(reply));
});

test('a bug report request is always answered, also when gathering fails', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  rs._handleMessage(ws, { type: 'request-diagnostic', requestId: 'd1' }, null);
  s.diagnosticFails = true;
  rs._handleMessage(ws, { type: 'request-diagnostic', requestId: 'd2' }, null);
  const got = ws.sent.filter((m) => m.type === 'diagnostic-snapshot');
  assert.deepStrictEqual(got.map((m) => [m.requestId, m.error]), [['d1', undefined], ['d2', 'no disk']]);
  assert.deepStrictEqual(s.calls.map((c) => c[0]), ['gatherDesktopDiagnostic', 'gatherDesktopDiagnostic', 'appendDiagnosticLog']);
});

test('the SDR receiver is tuned with the radio mode of that moment, and only while one is connected', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  const tuned = [];
  rs._handleMessage(ws, { type: 'kiwi-tune', freqKhz: 7074 }, null);
  assert.deepStrictEqual(s.calls, [], 'no receiver: nothing');
  s.kiwi = { client: { tune: (f, m) => tuned.push([f, m]) }, active: true, mode: 'DIGU' };
  rs._handleMessage(ws, { type: 'kiwi-tune', freqKhz: 7074 }, null);
  s.kiwi.mode = 'CW';
  rs._handleMessage(ws, { type: 'kiwi-tune', freqKhz: '7030.5' }, null);
  rs._handleMessage(ws, { type: 'kiwi-tune', freqKhz: 14200, mode: 'LSB' }, null);
  assert.deepStrictEqual(tuned, [[7074, 'usb'], [7030.5, 'cw'], [14200, 'lsb']]);
});

test('a clock measurement is answered to the device that sent it', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  rs._handleMessage(ws, { type: 'clock-apply', offsetMs: 'x' }, null);
  const reply = ws.sent.find((m) => m.type === 'clock-apply-result');
  assert.ok(reply && reply.ok === false && typeof reply.message === 'string', JSON.stringify(ws.sent));
  assert.deepStrictEqual(s.calls.map((c) => c[0]), ['sendCatLog'], 'a measurement that is not used changes nothing');
});

test('opening SSTV from a device asks the window that the opening made for its picture', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  const made = { isDestroyed: () => false, webContents: { send: (...a) => s.sstv.toWindow.push(a) } };
  s.sstv.open = (how) => { s.calls.push(['openSstvPopout', how]); s.sstv.win = made; }; // main.js replaces its window here
  rs._handleMessage(ws, { type: 'sstv-open' }, null);
  assert.deepStrictEqual(s.calls, [['openSstvPopout', { openedBy: 'app' }]]);
  assert.deepStrictEqual(s.sstv.toWindow, [['sstv-send-compose-state']]);
  rs._handleMessage(ws, { type: 'sstv-get-compose' }, null);
  assert.strictEqual(s.sstv.toWindow.length, 2);
  s.sstv.win = null; // closed
  rs._handleMessage(ws, { type: 'sstv-get-compose' }, null);
  assert.strictEqual(s.sstv.toWindow.length, 2);
});

test('CW macros and a preference from a device are saved and sent on', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  s.settings.remoteCwMacros = [{ label: 'old' }];
  rs._handleMessage(ws, { type: 'save-cw-macros', macros: [{ label: 'CQ', text: 'CQ CQ' }] }, null);
  assert.deepStrictEqual(s.settings.cwMacros, [{ label: 'CQ', text: 'CQ CQ' }]);
  assert.ok(!('remoteCwMacros' in s.settings));
  assert.deepStrictEqual(s.toWindow, [['cw-macros-updated']]);
  rs._handleMessage(ws, { type: 'save-echo-pref', key: 'welcomeDismissed', value: true }, null);
  assert.deepStrictEqual(s.settings.echocatPrefs, { welcomeDismissed: true });
  assert.strictEqual(s.saved.length, 2);
  assert.deepStrictEqual(s.calls.map((c) => c[0]), ['updateRemoteSettings', 'sendCatLog', 'updateRemoteSettings', 'sendCatLog']);
});

test('the receive level goes to the one writer; a refused change sends the real level back', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  rs._handleMessage(ws, { type: 'set-rx-level', value: 0.4 }, null);
  assert.deepStrictEqual(s.calls, [['ipcMain.emit', 'rx-level-set', null, 0.4]]);
  let back = null;
  rs.broadcastRxLevelState = (v) => { back = v; };
  rs.emit('rx-level-refused');
  assert.strictEqual(back, 0.5);
});

test('preferences from a device are limited, saved and sent on', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  const send = (type, m) => rs._handleMessage(ws, { type, ...m }, null);
  send('toggle-rotor', { enabled: true });
  send('set-scan-dwell', { value: 0 });
  send('set-max-age', { value: '12' });
  send('set-dist-unit', { value: 'furlongs' });
  send('set-dist-unit', { value: 'km' });
  send('set-cw-filter', { value: 99999 });
  send('set-ssb-filter', { value: 2400 });
  send('set-digital-filter', { value: -5 });
  send('set-enable-split', { value: 1 });
  send('set-tune-click', { value: 0 });
  const got = {}; for (const k of ['rotorActive', 'rotorMode', 'scanDwell', 'maxAgeMin', 'distUnit', 'cwFilterWidth', 'ssbFilterWidth', 'digitalFilterWidth', 'enableSplit', 'tuneClick']) got[k] = s.settings[k];
  assert.deepStrictEqual(got, { rotorActive: true, rotorMode: 'auto', scanDwell: 7, maxAgeMin: 12, distUnit: 'km', cwFilterWidth: 3000, ssbFilterWidth: 2400, digitalFilterWidth: 0, enableSplit: true, tuneClick: false });
  assert.strictEqual(s.saved.length, 9, 'the unit that is not one saved nothing');
  assert.deepStrictEqual(s.toWindow, [['reload-prefs']], 'the spot age reaches the desktop table');
  s.calls.length = 0;
  send('set-tune-step', { hz: 10 });
  send('set-tune-snap', { on: true });
  assert.deepStrictEqual(s.calls.filter((c) => /^applyTune/.test(c[0])).map((c) => c[0]), ['applyTuneStep', 'applyTuneSnap']);
  const back = [];
  rs.broadcastTuneStep = (v) => back.push(v); rs.broadcastTuneSnap = (v) => back.push(v);
  rs.emit('tune-step-refused');
  assert.deepStrictEqual(back, [100, false]);
});

test('the activation map places a contact from the country list of that moment, and reads the log only', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  s.settings.adifLogPath = require('path').join(require('os').tmpdir(), 'potacat-no-such-log-' + process.pid + '.adi');
  s.cty = { W1AW: { name: 'United States', lat: 41.7, lon: -72.7 } }; // main.js loaded it after the files started
  let sent = null;
  rs.sendActivationMapData = (d) => { sent = d; };
  rs._handleMessage(ws, { type: 'get-activation-map-data', parkRef: 'US-0001', contacts: [{ callsign: 'W1AW', mode: 'CW' }] }, null);
  assert.ok(sent && sent.resolvedContacts.length === 1, JSON.stringify(sent));
  assert.deepStrictEqual([sent.resolvedContacts[0].lat, sent.resolvedContacts[0].entityName, sent.resolvedContacts[0].placedBy], [41.7, 'United States', 'call-area']);
  assert.ok(!require('fs').existsSync(s.settings.adifLogPath), 'the log file was not made');
  assert.deepStrictEqual(s.saved, []);
});

test('a guest call lookup answers with the country when QRZ is not set up', async () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  s.cty = { K1ABC: { name: 'United States' } };
  let sent = null;
  rs.sendCallLookup = (d) => { sent = d; };
  rs.emit('lookup-call', { callsign: ' k1abc ' });
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(sent, { callsign: 'K1ABC', name: '', location: 'United States' });
});

test('a new paired device and a new pair link are saved in the settings and shown in the window', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.settings.activeProfile = 'K1ABC';
  s.wire(rs);
  const dev = rs.mintPairedDevice({ name: 'Phone' });
  assert.ok(dev, 'a device was made');
  assert.strictEqual(s.settings.pairedDevices.length, 1, 'saved under the active operator');
  assert.deepStrictEqual(s.settings.pairedDevices, rs.exportPairedDevices());
  rs.createPairLink({ label: 'for a friend' });
  assert.deepStrictEqual(s.settings.pendingPairLinks, rs.exportPendingPairLinks());
  assert.strictEqual(s.settings.pendingPairLinks.length, 1);
  assert.strictEqual(s.saved.length, 2);
  assert.deepStrictEqual(s.toWindow.map((a) => a[0]), ['echocat-paired-devices', 'pair-links-updated']);
  assert.deepStrictEqual(s.files, [], 'no other operator has a device: no other file is written');
});

// These two listeners used to be attached part of the way down connectRemote(), after the server was given its
// lists. Attached when the server is made, they must not hear anything from that set-up, or it would be saved again.
test('giving a new server its lists does not announce a change', () => {
  const rs = new RemoteServer();
  const heard = [];
  rs.on('paired-devices-changed', () => heard.push('paired-devices-changed'));
  rs.on('pending-pair-links-changed', () => heard.push('pending-pair-links-changed'));
  rs.setRigModel('IC-7300');
  rs.setPairedDevices([{ id: 'd1', name: 'Phone', tokenHash: 'x', createdAt: 1 }]);
  if (typeof rs.setCurrentOperatorCallsign === 'function') rs.setCurrentOperatorCallsign('K1ABC');
  rs.setPendingPairLinks([{ token: 't1', expiresAt: 1 }, { token: 't2', expiresAt: Date.now() + 60000 }]); // one already past its time
  rs.setAllowPairRequests(true);
  rs.setAdvertState({ pair: false, sid: '' });
  rs.setMultiClient(false);
  assert.deepStrictEqual(heard, []);
});

test('events and parks: each message reaches the one function that does the work, with what the device sent', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  s.parksArray = [{ reference: 'US-0001', name: 'Valley Forge', latitude: '40.1', longitude: '-75.4' }]; // loaded after the files started
  const answers = [];
  rs.sendParkResults = (r) => answers.push(['search', r.length]); rs.sendNearbyParkResults = (r) => answers.push(['near', r.length]);
  const send = (type, m) => rs._handleMessage(ws, { type, ...m }, null);
  send('set-event-subscription', { eventId: 'e1', tracking: true, mutedPhone: false });
  send('set-event-progress', { eventId: 'e1', itemId: 'K2A', worked: 1 });
  send('set-event-progress', { eventId: 'e1' }); // no station named: nothing
  send('set-park-county', { ref: 'US-0001', state: 'PA', county: 'Bucks' });
  send('search-parks', { query: 'valley' });
  send('nearby-parks', { lat: 40.1, lon: -75.4 });
  const did = s.calls.filter((c) => !['sendCatLog', 'getParksArray'].includes(c[0]));
  assert.deepStrictEqual(did, [
    ['setEventSubscription', 'e1', { tracking: true, mutedPhone: false, mutedDesktop: undefined }],
    ['setEventItemManual', 'e1', 'K2A', true],
    ['setParkCounty', 'US-0001', 'PA', 'Bucks', 'ECHOCAT device'],
  ]);
  assert.deepStrictEqual(answers, [['search', 1], ['near', 1]], 'the parks list of that moment is searched');
  assert.deepStrictEqual(s.saved, [], 'these handlers save nothing themselves');
});

test('a Guest Pass: what the server refuses never reaches a handler', () => {
  const A = require('../lib/guest-pass-authority');
  const s = station(), ws = fakeWs({ guest: true }), rs = serverWith(ws);
  s.wire(rs);
  const messages = {
    'set-echo-filters': { filters: { bands: ['20m'] } }, 'hide-spot': { call: 'K2XYZ', key: '*' }, 'unhide-spot': { call: 'K2XYZ', key: '*' },
    'skip-spot': { call: 'K2XYZ', frequency: '7030.0', skipped: true }, 'set-spot-mute-rules': { rules: [] },
    'watchlist-edit': { add: ['W1AW'] }, 'set-sources': { sources: { pota: false } }, 'set-cluster-node': { id: 'n1', enabled: true },
    'clock-apply': { offsetMs: 500, rttMs: 20, samples: 5 }, 'request-diagnostic': { requestId: 'g1' }, 'kiwi-connect': { host: '127.0.0.1:8073' }, 'kiwi-tune': { freqKhz: 7074 },
    'sstv-open': {}, 'sstv-get-compose': {}, 'sstv-get-gallery': { limit: 5 }, 'sstv-get-gallery-image': { filename: 'a.png' },
    'save-cw-macros': { macros: [{ label: 'X', text: 'X' }] }, 'save-echo-pref': { key: 'k', value: 1 },
    'get-audio-devices': {}, 'set-rx-level': { value: 0.4 },
    'toggle-rotor': { enabled: true }, 'set-scan-dwell': { value: 9 }, 'set-max-age': { value: 9 }, 'set-dist-unit': { value: 'km' }, 'set-cw-filter': { value: 400 },
    'set-ssb-filter': { value: 2400 }, 'set-digital-filter': { value: 3000 }, 'set-enable-split': { value: true }, 'set-tune-click': { value: true },
    'set-tune-step': { hz: 10 }, 'set-tune-snap': { on: true },
    'qrz-lookup': { callsign: 'W1AW' }, 'get-contact-card': { call: 'W1AW' }, 'lookup-call': { callsign: 'W1AW' }, 'award-table-get': { table: 'was' },
    'get-activation-map-data': { parkRef: 'US-0001', contacts: [{ callsign: 'W1AW' }] },
    'refresh-events': {}, 'set-event-subscription': { eventId: 'e1', tracking: true }, 'set-event-progress': { eventId: 'e1', itemId: 'K2A', worked: true },
    'set-park-county': { ref: 'US-0001', state: 'PA', county: 'Bucks' }, 'search-parks': { query: 'valley' }, 'nearby-parks': { lat: 40, lon: -75 },
  };
  s.kiwi = { client: { tune: (f, m) => s.calls.push(['kiwi.tune', f, m]) }, active: true, mode: 'USB' };
  s.sstv.open = () => s.calls.push(['openSstvPopout']);
  s.qrz.configured = true; s.qrz.lookup = async () => { s.calls.push(['qrz.lookup']); return null; }; s.settings.enableQrz = true;
  s.sstv.win = { isDestroyed: () => false, webContents: { send: () => s.calls.push(['sstv window']) } };
  const emitted = [];
  const emit = rs.emit.bind(rs);
  rs.emit = (ev, ...args) => { if (MOVED.includes(ev)) emitted.push(ev); return emit(ev, ...args); };
  const handled = [];
  // Who may send what is decided in the server before it emits (lib/guest-pass-authority.js and the
  // server's own cases). A handler runs when the server emits one of its events, and only then.
  for (const type of Object.keys(messages)) {
    const n = s.calls.length + s.saved.length, e = emitted.length;
    rs._handleMessage(ws, { type, ...messages[type] }, null);
    const ran = s.calls.length + s.saved.length > n;
    assert.strictEqual(ran, emitted.length > e, `${type}: a handler ran (${ran}) and the server let it through (${emitted.length > e})`);
    if (ran) handled.push(type);
  }
  assert.deepStrictEqual(Object.keys(messages).filter((t) => !MOVED.includes(t)), [], 'every message here is a moved one');
  for (const type of ['set-spot-mute-rules', 'watchlist-edit', 'set-cluster-node', 'hide-spot', 'unhide-spot', 'skip-spot', 'request-diagnostic', 'save-cw-macros', 'save-echo-pref']) assert.ok(!handled.includes(type), type + ' reached a handler for a guest');
  for (const type of Object.keys(messages)) if (!A.isGuestAllowed(type)) assert.ok(!handled.includes(type), type);
  // The one check that lives in a moved handler: a guest's clock measurement is refused there, as before.
  assert.ok(!s.calls.some((c) => c[0] === 'stationClockApply'), 'a guest set the station clock');
  const clock = ws.sent.find((m) => m.type === 'clock-apply-result');
  assert.ok(clock && clock.ok === false, JSON.stringify(clock));
  assert.ok(!(emitted.includes('rx-level-refused') && s.calls.some((c) => c[0] === 'ipcMain.emit')), 'a refused receive level was set');
  assert.strictEqual(s.settings.spotMuteRules, undefined);
  assert.strictEqual(s.settings.watchlist, '');
});

Promise.all(waiting).then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
});
