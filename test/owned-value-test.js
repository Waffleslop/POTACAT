#!/usr/bin/env node
'use strict';
// lib/owned-value.js: one value with one owner, and every reader told when it is
// replaced. Then a real main/ file, started with a real owner and fakes, uses the
// main window that is open now.
const assert = require('assert');
const { ownedValue, ownedValues } = require('../lib/owned-value');

const owning = (value) => { const o = ownedValue(); o.set(value); return o; };
let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

test('null until it is set; undefined is kept as null', () => {
  const o = ownedValue();
  assert.strictEqual(o.get(), null);
  o.set(1);
  assert.strictEqual(o.get(), 1);
  o.set(undefined);
  assert.strictEqual(o.get(), null);
});
test('a watcher is told now, and in the same call each time the value is replaced', () => {
  const o = ownedValue(), seen = [];
  o.set('a');
  o.watch((v) => { seen.push(v); });
  assert.deepStrictEqual(seen, ['a']);
  o.set('b');
  assert.deepStrictEqual(seen, ['a', 'b']);
  o.set(null);
  assert.deepStrictEqual(seen, ['a', 'b', null]);
});
test('the value it already holds tells nobody, and neither does a change inside it', () => {
  const o = ownedValue(), v = { n: 1 }, seen = [];
  o.set(v);
  o.watch((x) => { seen.push(x); });
  o.set(v);
  v.n = 2;
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(o.get().n, 2);
});
test('watchers are told in the order they came, and the owner already has the new value', () => {
  const o = ownedValue(), seen = [];
  o.watch(() => { seen.push('first ' + o.get()); });
  o.watch(() => { seen.push('second ' + o.get()); });
  seen.length = 0;
  o.set(5);
  assert.deepStrictEqual(seen, ['first 5', 'second 5']);
});
test('a watcher that sets the same value again does not go round', () => {
  const o = ownedValue();
  let n = 0;
  o.watch((v) => { n++; o.set(v); });
  o.set('w');
  assert.strictEqual(n, 2);
});
test('a watcher that throws: the ones after it are told too, then the error is thrown on', () => {
  const o = ownedValue();
  let last = null, bad = false;
  o.watch(() => { if (bad) throw new Error('first'); });
  o.watch(() => { if (bad) throw new Error('second'); });
  o.watch((v) => { last = v; });
  bad = true;
  assert.throws(() => o.set('new'), /^Error: first$/);
  assert.strictEqual(last, 'new');
  assert.strictEqual(o.get(), 'new');
  bad = false;
  o.set('next');
  assert.strictEqual(last, 'next');
});
test('a watcher that replaces the value: everyone ends with the value the owner has, that watcher too', () => {
  const o = ownedValue();
  let before = null, itself = null, after = null;
  o.watch((v) => { before = v; });
  o.watch((v) => { if (v === 'a') o.set('b'); itself = v; });
  o.watch((v) => { after = v; });
  o.set('a');
  assert.deepStrictEqual([o.get(), before, itself, after], ['b', 'b', 'b', 'b']);
});
test('by name: one window opening or closing does not reach the watcher of another', () => {
  const w = ownedValues(['map', 'spots']), map = [], spots = [];
  w.watch('map', (v) => { map.push(v); });
  w.watch('spots', (v) => { spots.push(v); });
  w.set('map', 'M');
  assert.strictEqual(w.get('map'), 'M');
  w.set('map', null);
  assert.strictEqual(w.get('map'), null, 'closed reads as null');
  assert.deepStrictEqual([map, spots], [[null, 'M', null], [null]]);
});
test('a name that is not on the list throws, in get, set and watch', () => {
  const w = ownedValues(['map']);
  for (const f of [() => w.get('mpa'), () => w.set('mpa', 1), () => w.watch('mpa', () => {})]) assert.throws(f, /mpa/);
});
test('main/worked-parks.js sends to the main window that is open now', () => {
  const windows = ownedValues(['main']), sent = [];
  const win = (name) => ({ isDestroyed: () => false, webContents: { send: (ch) => sent.push(name + ' ' + ch) } });
  const parks = require('../main/worked-parks')({
    windows, settingsOwner: owning({}), serverOwner: ownedValue(), app: { getPath: () => require('path').join(__dirname, 'no-such-folder') }, sendCatLog: () => {},
  });
  const load = () => { sent.length = 0; parks.loadWorkedParks(); return sent.join(); };
  assert.strictEqual(load(), '', 'no window yet');
  windows.set('main', win('one'));
  assert.strictEqual(load(), 'one worked-parks,one credited-parks');
  windows.set('main', win('two'));
  assert.strictEqual(load(), 'two worked-parks,two credited-parks');
  windows.set('main', null);
  assert.strictEqual(load(), '');
});

// The country database: each file that keeps a copy, started with a real owner, looks calls up in the one
// that is loaded now. No feed connects: their connect() is replaced here.
const stubbed = () => {};
require('../lib/dxcluster').DxClusterClient.prototype.connect = stubbed;
require('../lib/pskreporter').PskrClient.prototype.connect = stubbed;
const feedSettings = { myCallsign: 'W1AW', clublogApiKey: 'key', enableCwSpots: true, enablePskr: true, spotHides: [], clusterNodes: [] };
/** What a feed file is handed, with nothing behind it. */
const handedNothing = (more) => ({
  settingsOwner: owning(feedSettings),
  cwSpeeds: new Map(), currentEvents: () => [], qrz: {}, _SPOT_HISTORY_CAP: 5, onAirCall: () => 'W1AW', panadapterWantsSource: () => false,
  notifyWatchlistSpot() {}, sendMergedSpots() {}, sendPropStatus() {}, updateRemoteSettings() {},
  saveSettings() {}, sendCatLog() {}, windows: ownedValues(['main', 'jtcat', 'log', 'cluster', 'prop']), ctyOwner: ownedValue(), serverOwner: ownedValue(), ...more,
});
const pota = [{ activator: 'K1ABC', frequency: '14285', mode: 'SSB', reference: 'US-0001', spotTime: '2026-01-01T00:00:00' }];
for (const [file, look] of [
  ['spot-merge', (m) => m.ctyEntityByName('Here')],
  ['spot-processing', (m) => m.processPotaSpots(pota)],
  ['spot-feeds', (m) => { m.connectCwSpots(); m.disconnectCwSpots(); }],
  ['reporter-feeds', (m) => { m.connectPskr(); m.disconnectPskr(); }],
]) test(`main/${file}.js looks calls up in the country database that is loaded now`, () => {
  const ctyOwner = ownedValue(), asked = [];
  const db = (name) => ({ get entities() { asked.push(name); return [{ name: 'Here' }]; } });
  const m = require(`../main/${file}`)(handedNothing({
    ctyOwner, resolveCallsign: (call, d) => d.entities[0], ctyEntityByName: () => null,
    _potaSpotIds: new Set(), _potaSpotHistory: [], _wwffSpotIds: new Set(), _wwffSpotHistory: [],
  }));
  const uses = () => { asked.length = 0; look(m); return [...new Set(asked)].join(); };
  assert.strictEqual(uses(), '', 'none loaded yet');
  ctyOwner.set(db('old'));
  assert.strictEqual(uses(), 'old');
  ctyOwner.set(db('new'));
  assert.strictEqual(uses(), 'new');
  ctyOwner.set(null);
  assert.strictEqual(uses(), '');
});

// The windows: each file sends to the one that is open now. `look` returns what each window should get.
const node = { id: 'n1', name: 'Node', host: 'localhost', port: 1, enabled: true };
const landmarksFeed = { catalog: () => ({ landmarks: [], categories: [] }) };
for (const [file, given, look, want] of [
  ['spot-fetch', { panadapterWantsSource() { throw new Error('stop here'); } }, (m) => { m.refreshSpots(); }, { main: 'spots-error' }],
  ['spot-hides', {}, (m) => m.changeSpotSkips('K1ABC', '14285', true), { main: 'spot-hides' }],
  ['spot-feeds', {}, (m) => {
    m.connectCluster();
    m.clusterClients.get('n1').client.emit('line', 'x');
    m.clusterClients.get('n1').client.emit('status', { connected: true });
    m.sendRbnSpots();
    m.disconnectCluster();
  }, { main: 'cluster-status rbn-spots', log: 'cluster-status', cluster: 'cluster-popout-line cluster-popout-nodes', prop: 'rbn-spots' }],
  ['reporter-feeds', {}, (m) => m.sendPskrMapSpots(), { main: 'pskr-map-spots', prop: 'pskr-map-spots' }],
  ['watchlist', { Notification: class {} }, (m) => m._broadcastWatchlistGroups(), { main: 'watchlist-groups-updated', jtcat: 'watchlist-groups-updated' }],
  ['directory', { app: { getPath: () => '' }, landmarksFeed, CHANNELS_CATALOG: {} }, (m) => m.pushDirectoryToRenderer(), { main: 'directory-data' }],
]) test(`main/${file}.js sends to the windows that are open now: ${Object.keys(want).join(', ')}`, () => {
  const windows = ownedValues(['main', 'jtcat', 'log', 'cluster', 'prop']);
  let sent = {};
  const win = (name) => ({ isDestroyed: () => false, webContents: { send: (ch) => { (sent[name] = sent[name] || new Set()).add(ch); } } });
  const m = require(`../main/${file}`)(handedNothing({
    windows, settingsOwner: owning({ ...feedSettings, enableCluster: true, clusterNodes: [node], piAccess: true }), ...given,
  }));
  const got = () => { sent = {}; look(m); return Object.fromEntries(Object.entries(sent).map(([k, v]) => [k, [...v].join(' ')])); };
  const as = (tag) => Object.fromEntries(Object.entries(want).map(([k, v]) => [k + tag, v]));
  assert.deepStrictEqual(got(), {}, 'none open yet');
  for (const tag of [' old', ' new']) {
    for (const n of Object.keys(want)) windows.set(n, win(n + tag));
    assert.deepStrictEqual(got(), as(tag));
  }
  for (const n of Object.keys(want)) { // one closes, the others still get theirs
    windows.set(n, null);
    const left = as(' new'); delete left[n + ' new'];
    assert.deepStrictEqual(got(), left, n + ' closed');
    windows.set(n, win(n + ' new'));
  }
});

// The ECHOCAT server: each file sends to the one that runs now, and to nobody while it is off.
const offline = { get: () => ({ on(ev, fn) { if (ev === 'error') fn(new Error('no network in a test')); } }) };
for (const [file, given, look, want] of [
  ['spot-hides', {}, (m) => m.changeSpotSkips('K1ABC', '14285', true), 'sendSpotHides'],
  ['spot-feeds', {}, (m) => { m.sendClusterStatus(); m.sendRbnSpots(); }, 'broadcastClusterState sendToClient'],
  ['reporter-feeds', {}, (m) => m.sendPskrMapSpots(), 'sendToClient'],
  ['directory', { app: { getPath: () => '' }, landmarksFeed, CHANNELS_CATALOG: {} }, (m) => m.pushDirectoryToRenderer(), 'broadcastDirectory'],
  ['solar', { getWindows: () => ({}) }, (m) => {
    const https = require('https'), real = https.get;
    https.get = /** @type {any} */ (offline.get);
    try { m.fetchAllSolar(); } finally { https.get = real; }
  }, 'sendSolarData'],
]) test(`main/${file}.js sends to the ECHOCAT server that runs now`, () => {
  const serverOwner = ownedValue(), calls = [];
  const server = (name) => new Proxy({ running: true }, { get: (o, k) => (k in o ? o[k] : () => { calls.push(name + ' ' + String(k)); }) });
  const m = require(`../main/${file}`)(handedNothing({ serverOwner, ...given }));
  const got = () => { calls.length = 0; look(m); return calls.join(); };
  const as = (name) => want.split(' ').map((k) => name + ' ' + k).join();
  assert.strictEqual(got(), '', 'ECHOCAT is off');
  serverOwner.set(server('old'));
  assert.strictEqual(got(), as('old'));
  serverOwner.set(null);
  assert.strictEqual(got(), '', 'stopped');
  serverOwner.set(server('new'));
  assert.strictEqual(got(), as('new'));
});

// The settings: each file reads the object main.js holds now, a field changed inside it included.
const winlinkState = { applyMailbox() {}, setGateways() {} };
const settingsReaders = [
  ['setup-sharing', {}, (m) => { m.flushPendingSetupShares(); }],
  ['rotor', {}, (m) => m.syncRotctld()],
  ['winlink-files', { profileDir: () => '', app: { getPath: () => '' } }, (m) => m._winlinkAgwPort()],
  ['winlink-position', { winlinkLog() {} }, (m) => { m.winlinkCheckVoacapService(); }],
  ['winlink-folders', { patOwner: ownedValue(), winlinkPaths: () => ({ mbox: '' }) }, (m) => m.winlinkMailboxDir()],
  ['winlink-gateways', { patOwner: owning({ rmslist: async () => [] }), patCodesOwner: owning(['PUBLIC']), winlinkLog() {}, winlinkReachOpts: () => ({}), winlinkState, _voacapService: {} }, (m) => { m.winlinkGateways('ardop', ''); }],
  ['winlink-diagnostics', { winlinkIpAudioRoute: () => null, winlinkAudioRouteName: () => '', winlinkLog() {}, currentWinlinkAudio: () => ({ resetMeters() {}, modemRate: 12000 }), modemBridge: {} }, (m) => m.winlinkAudioDiagStart()],
  ['spot-fetch', { panadapterWantsSource() { throw new Error('stop here'); } }, (m) => { m.refreshSpots(); }],
  ['spot-merge', {}, (m) => m.stampSpotDx([])],
  ['spot-hides', {}, (m) => m.spotHidesNow()],
  ['spot-feeds', {}, (m) => m.pushClusterNodeChoices()],
  ['spot-processing', { _potaSpotIds: new Set(), _potaSpotHistory: [], ctyEntityByName: () => null }, (m) => m.processPotaSpots([])],
  ['reporter-feeds', {}, (m) => { m.connectPskr(); m.disconnectPskr(); }],
  ['watchlist', { Notification: class {} }, (m) => m.fetchAllWatchlistGroupsRemote()],
  ['directory', { app: { getPath: () => '' }, landmarksFeed, CHANNELS_CATALOG: {} }, (m) => m.favoritesPayload()],
  ['winlink-catalog', { winlinkMailboxDir: () => '', patOwner: ownedValue(), app: { getPath: () => '' }, fs: { readFileSync() { throw new Error('none'); } }, winlinkState: { list: () => [] }, _settingsWriteStatus: new Map() }, (m) => m.winlinkCatalogStamp()],
  ['winlink-vara', {}, (m) => m._winlinkVaraPort()],
  ['aprs-internet', { app: { isPackaged: true }, aprsListen: {} }, (m) => m.aprsIgateStatus()],
  ['aprs-feed', { aprsHomePosition: () => ({ lat: 1, lon: 2, kind: 'grid' }) }, (m) => m.home()],
  ['sstv-sideband', {}, (m) => m.modeFor(7171)],
  ['logbook-forwarding', {}, (m) => { m.forwardToLogbook({}); }],
  ['logbook-uploads', { ipcMain: { handle() {} }, LotwAuto: { createQuietTimer() {} } }, (m) => { m.register().lotwUpload({}); }],
  ['events', { app: { getPath: () => '' } }, (m) => m.buildEventCatalogPayload()],
  ['qrz', { ipcMain: { handle() {} } }, (m) => { m.register().qrzDownloadLogbook(); }],
  ['contact-details', { qrz: { configured: true, lookupDetails: async () => null } }, (m) => { m.contactCardData({ call: 'W1AW' }); }],
  ['worked-roster', { dialHz: () => 0, dialMode: () => '' }, (m) => m.workedOverlayState()],
  ['worked-parks', { app: { getPath: () => '' } }, (m) => m.loadWorkedParks()],
  ['streak', { worked: () => [] }, (m) => { m.forPanel(); }],
  ['expeditions', { app: {} }, (m) => { m.getClublogApiKey(); }],
  ['dxcc', { app: { getPath: () => '' }, ctyOwner: owning({ entities: [] }) }, (m) => { m.buildDxccData(); }],
];
test('every main/ file that watches the settings is in the list below', () => {
  const fs = require('fs'), dir = require('path').join(__dirname, '..', 'main');
  const watching = fs.readdirSync(dir).filter((f) => fs.readFileSync(dir + '/' + f, 'utf8').includes('settingsOwner.watch(')).map((f) => f.replace('.js', ''));
  // The launcher works on files in the home folder: test/launcher-updates-now-test.js gives it one.
  // The VFO window has its own, test/vfo-window-test.js; the APRS window and its templates, test/aprs-window-file-test.js;
  // the SSTV files, test/sstv-files-test.js; voice macros and a device's VFO profiles, test/voice-macro-files-test.js;
  // the "Pair my device" screen and pairing through the Cloud, test/pairing-files-test.js;
  // the Cloud account from a device, test/echocat-cloud-account-test.js;
  // the ADIF files and the Logbook's Send menu, test/adif-exports-send-test.js;
  // the radio's commands and the connection tests, test/radio-tests-test.js;
  // the SDR you listen through, and JTCAT receiving from it, test/sdr-listening-test.js.
  assert.deepStrictEqual(watching.filter((f) => !['launcher', 'vfo-window', 'aprs-window', 'aprs-templates', 'sstv-pictures', 'sstv-template-import', 'sstv-style-packs', 'voice-macro-files', 'echocat-vfo-profiles', 'pairing-screen', 'cloud-shacks', 'echocat-cloud-account', 'adif-exports', 'logbook-send', 'rig-commands', 'radio-tests', 'hamlib-test', 'sdr-listen', 'sdr-connect', 'jtcat-websdr'].includes(f)).sort(), settingsReaders.map(([f]) => String(f)).sort());
});
for (const [file, given, look] of settingsReaders) test(`main/${file}.js reads the settings that hold now`, () => {
  const settingsOwner = ownedValue(), read = [];
  const settings = (name) => new Proxy({ ...feedSettings, winlinkPrediction: false }, { get: (o, k) => { read.push(name); return o[k]; } });
  const m = require(`../main/${file}`)(handedNothing({ settingsOwner, ...given }));
  const reads = () => { read.length = 0; look(m); return [...new Set(read)].join(); };
  settingsOwner.set(settings('old'));
  assert.strictEqual(reads(), 'old');
  settingsOwner.set(settings('new'));
  assert.strictEqual(reads(), 'new');
});
test('a field changed inside the settings is seen at once, without telling anybody', () => {
  const settings = { spotHides: {} }, m = require('../main/spot-hides')(handedNothing({ settingsOwner: owning(settings) }));
  assert.deepStrictEqual(m.spotHidesNow(), {});
  settings.spotHides = { K1ABC: null };
  assert.deepStrictEqual(Object.keys(m.spotHidesNow()), ['K1ABC']);
});

console.log(`\nOwned value: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
