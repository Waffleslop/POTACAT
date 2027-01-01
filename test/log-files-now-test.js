'use strict';
// The main/ files that read the log or send contacts on keep copies of values main.js replaces: the
// settings (and with them the operator's log path and sign-ins), the country database, the windows and
// the ECHOCAT server. Each file here runs for real, and is asked before and after a replacement: a stale
// copy would miss changed settings (the old log, the old sign-in) or send to a server that is closed.
// Nothing leaves this computer: https is a stand-in, UDP and TCP go to 127.0.0.1.
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const https = require('https'), net = require('node:net'), dgram = require('node:dgram');
const { EventEmitter } = require('node:events');
const { ownedValue, ownedValues } = require('../lib/owned-value');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-log-files-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const app = { getPath: () => dir, getVersion: () => '0.0.0', isReady: () => true };
const field = (k, v) => `<${k}:${v.length}>${v}`;
/** One operator's log with one contact in it. */
function log(name, call, ref) {
  const file = path.join(dir, name + '.adi');
  const rec = { CALL: call, QSO_DATE: '20260105', TIME_ON: '120000', BAND: '20m', MODE: 'SSB', FREQ: '14.285', SIG: 'POTA', SIG_INFO: ref, NAME: name };
  fs.writeFileSync(file, '<EOH>\n' + Object.entries(rec).map(([k, v]) => field(k, v)).join('') + '<EOR>\n');
  return file;
}
const logA = log('first', 'W1AW', 'US-0001'), logB = log('second', 'K1ABC', 'US-0002');
const own = (value) => { const o = ownedValue(); o.set(value); return o; };
const ownWindows = () => ownedValues(['main', 'jtcat']);
/** A window or server that writes down who got what. */
const win = (name, sent) => ({ isDestroyed: () => false, webContents: { isLoading: () => false, send: (ch) => sent.push(`${name} ${ch}`) } });
const server = (name, sent) => new Proxy({ running: true }, { get: (o, k) => (k in o ? o[k] : () => { sent.push(`${name} ${String(k)}`); }) });
const silent = () => {};
const resolveCallsign = (call, db) => (db ? db.entities.find((e) => call.startsWith(e.prefix)) || null : null);
const ctyOf = (name) => ({ entities: [{ name: name + ' W', prefix: 'W', continent: 'NA' }, { name: name + ' K', prefix: 'K', continent: 'NA' }] });
/** https answers with `body`, and the requests are written down. */
async function withHttps(body, run) {
  const real = https.get, asked = [];
  https.get = /** @type {any} */ ((url, opts, fn) => {
    const done = typeof opts === 'function' ? opts : fn || opts;
    asked.push(typeof url === 'string' ? url : url.host || url.hostname + url.path);
    const req = Object.assign(new EventEmitter(), { setTimeout: silent, destroy: silent });
    setImmediate(() => {
      const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, resume: silent });
      (typeof url === 'object' ? opts : done)(res);
      res.emit('data', body); res.emit('end');
    });
    return req;
  });
  try { await run(asked); } finally { https.get = real; }
}
const tick = () => new Promise((resolve) => { setTimeout(resolve, 20); });

test('dxcc: the log of the operator who is on, the countries loaded now, the window open now', async () => {
  const windows = ownWindows(), sent = [], settingsOwner = own({ adifLogPath: logA }), ctyOwner = ownedValue();
  const dxcc = require('../main/dxcc')({ windows, settingsOwner, ctyOwner, app, resolveCallsign });
  const worked = async () => (await dxcc.buildDxccData()).entities.filter((e) => e.confirmed['20m']).map((e) => e.name).join();
  assert.equal(await dxcc.buildDxccData(), null, 'no country database yet');
  ctyOwner.set(ctyOf('old'));
  assert.equal(await worked(), 'old W');
  settingsOwner.set({ adifLogPath: logB });
  assert.equal(await worked(), 'old K');
  ctyOwner.set(ctyOf('new'));
  assert.equal(await worked(), 'new K');
  for (const name of ['one', 'two']) { windows.set('main', win(name, sent)); await dxcc.sendDxccData(); }
  windows.set('main', null); await dxcc.sendDxccData();
  assert.deepEqual(sent, ['one dxcc-data', 'two dxcc-data']);
});

test('expeditions: lists go to the windows and the server of now, and the Club Log key is the one set now', async () => {
  const windows = ownWindows(), serverOwner = ownedValue(), settingsOwner = own({ clublogApiKey: 'old' }), sent = [];
  const ex = require('../main/expeditions')({ windows, settingsOwner, serverOwner, app });
  const round = async () => { sent.length = 0; ex.fetchDonorList(); await tick(); await ex.fetchExpeditions(); return sent.join(); };
  await withHttps('[]', async () => {
    assert.equal(await round(), '', 'nobody there');
    for (const name of ['old', 'new']) {
      windows.set('main', win(name, sent)); windows.set('jtcat', win(name + '-jtcat', sent)); serverOwner.set(server(name, sent));
      assert.equal(await round(), [`${name} donor-callsigns`, `${name} broadcastDonorCallsigns`, `${name}-jtcat jtcat-dxpeditions`, `${name} expedition-callsigns`, `${name} setExpeditions`].join());
    }
    windows.set('main', null); windows.set('jtcat', null); serverOwner.set(null);
    assert.equal(await round(), '', 'all closed');
  });
  assert.equal(await ex.getClublogApiKey(), 'old');
  settingsOwner.set({ clublogApiKey: 'new' });
  assert.equal(await ex.getClublogApiKey(), 'new');
});

test('worked-parks: the parks of the operator who is on, sent to the server that runs', () => {
  const serverOwner = ownedValue(), settingsOwner = own({ adifLogPath: logA }), sent = [];
  const parks = require('../main/worked-parks')({ windows: ownWindows(), settingsOwner, serverOwner, app, sendCatLog: silent });
  const load = () => { sent.length = 0; parks.loadWorkedParks(); return [...parks.currentWorkedParks().keys()].join(); };
  assert.equal(load(), 'US-0001');
  assert.deepEqual(sent, [], 'ECHOCAT is off');
  serverOwner.set(server('old', sent));
  settingsOwner.set({ adifLogPath: logB });
  assert.equal(load(), 'US-0002');
  assert.deepEqual(sent, ['old sendWorkedParks']);
  serverOwner.set(server('new', sent)); load();
  assert.deepEqual(sent, ['new sendWorkedParks']);
  serverOwner.set(null); load();
  assert.deepEqual(sent, [], 'closed');
});

test('worked-roster: scope and saving follow the settings, names the countries, tints the server', () => {
  const first = { workedOverlayScope: 'any' }, second = { workedOverlayScope: 'band' }, saved = [], sent = [];
  const settingsOwner = own(first), ctyOwner = ownedValue(), serverOwner = ownedValue();
  const roster = require('../main/worked-roster')({
    settingsOwner, ctyOwner, serverOwner, appRoot: dir, resolveCallsign, qrz: null, saveSettings: (s) => saved.push(s), sendCatLog: silent,
    currentWorkedQsos: () => new Map(), dialHz: () => 0, dialMode: () => '', getWindows: () => [],
  });
  assert.equal(roster.rosterEntityOf('W1AW'), '', 'no country database yet');
  for (const name of ['old', 'new']) { ctyOwner.set(ctyOf(name)); assert.equal(roster.rosterEntityOf('W1AW'), name + ' W'); }
  assert.equal(roster.workedOverlayState().scope, 'any');
  settingsOwner.set(second);
  assert.equal(roster.workedOverlayState().scope, 'band');
  roster.applyWorkedOverlayPatch({ states: true });
  assert.equal(saved.length, 1);
  assert.equal(saved[0], second);
  assert.deepEqual([first.workedOverlayStates, second.workedOverlayStates], [undefined, true]);
  for (const name of ['old', 'new']) { serverOwner.set(server(name, sent)); roster.sendWorkedOverlayToClients(); }
  serverOwner.set(null); roster.sendWorkedOverlayToClients();
  assert.deepEqual(sent, ['old sendWorkedOverlay', 'new sendWorkedOverlay']);
});

test('contact-details: the contact comes from the log of the operator who is on', async () => {
  const QsoIdentity = require('../lib/qso-identity'), { parseAllRawQsos } = require('../lib/adif');
  const settingsOwner = own({ adifLogPath: logA, grid: 'FN31' }), ctyOwner = ownedValue();
  const details = require('../main/contact-details')({
    settingsOwner, ctyOwner, appRoot: dir, app, BrowserWindow: class {}, contactWeather: {}, qrz: {}, qsoLogPath: () => logA,
    getCallAreaCoords: () => null, sendCatLog: silent, getThemeWindowBg: silent, windowFrame: () => ({}), getIconPath: silent,
    rememberWindowPlace: silent, themeQuery: () => ({}),
  });
  const asked = { call: 'K1ABC', idx: 0, identity: QsoIdentity.of(parseAllRawQsos(logB)[0]) };
  const shows = async () => JSON.stringify(await details.contactCardData(asked)).includes('second');
  assert.equal(await shows(), false, 'not in the first log');
  settingsOwner.set({ adifLogPath: logB, grid: 'FN31' });
  assert.equal(await shows(), true);
  assert.equal(details.contactPrefixInfo('W1AW'), null, 'no country database yet');
  const { loadCtyDat } = require('../lib/cty');
  const real = loadCtyDat(path.join(__dirname, '..', 'assets', 'cty.dat'));
  ctyOwner.set(real);
  assert.equal(details.contactPrefixInfo('W1AW').entity, 'United States');
  ctyOwner.set(null);
  assert.equal(details.contactPrefixInfo('W1AW'), null);
});

test('events: the board is counted from the log of the operator who is on, and saved in their settings', () => {
  const ev = { id: 'e1', name: 'Event', board: 'checklist', callsignPatterns: ['W1AW', 'K1ABC'],
    schedule: [{ region: 'ALL', start: '2026-01-01T00:00:00Z', end: '2026-01-31T00:00:00Z' }],
    tracking: { type: 'checklist', total: 2, items: [{ id: 'W1AW' }, { id: 'K1ABC' }] } };
  const of = (adifLogPath) => ({ adifLogPath, events: { e1: { optedIn: true, progress: {} } } });
  const first = of(logA), second = of(logB), saved = [], sent = [], windows = ownWindows(), settingsOwner = own(first);
  const events = require('../main/events')({
    windows, settingsOwner, app, sendCatLog: silent, saveSettings: (s) => saved.push(s), isRemoteMode: () => false, updateRemoteSettings: silent,
    jtcatEventHuntSync: silent, qsoLogPath: () => logA, contestsCatalog: () => [],
  });
  events.seedEvents({ events: [ev] });
  const scan = () => { sent.length = 0; saved.length = 0; events.scanLogForEvents(); return [...sent]; };
  assert.deepEqual(scan(), [], 'no window yet');
  assert.equal(saved[0], first);
  assert.deepEqual(Object.keys(first.events.e1.progress), ['W1AW']);
  settingsOwner.set(second);
  windows.set('main', win('old', sent));
  assert.deepEqual(scan(), ['old active-events', 'old event-announce']);
  assert.equal(saved[0], second);
  assert.deepEqual(Object.keys(second.events.e1.progress), ['K1ABC']);
  assert.deepEqual(Object.keys(first.events.e1.progress), ['W1AW'], 'the first operator keeps theirs');
  windows.set('main', win('new', sent));
  assert.deepEqual(scan(), ['new active-events', 'new event-announce']);
  for (const name of ['old', 'new']) { windows.set('jtcat', win(name, sent)); sent.length = 0; events.recountEventMeters('log'); assert.deepEqual(sent, [name + ' jtcat-event-meter']); }
  windows.set('jtcat', null); sent.length = 0; events.recountEventMeters('log');
  assert.deepEqual(sent, [], 'closed');
});

/** logbook-uploads on one operator's settings, with Club Log and the log write replaced. */
function uploads(settings, more = {}) {
  const routes = new Map(), settingsOwner = own(settings), posts = [], saved = [];
  const api = require('../main/logbook-uploads')({
    settingsOwner, app, ipcMain: { handle: (n, f) => routes.set(n, f) }, LotwAuto: require('../lib/lotw-auto-upload'),
    activationParkRefList: () => [], sendCatLog: silent, stationLocationFillFor: () => ({}), saveSettings: (s) => saved.push(s),
    mutateQsoLog: (fn) => { fn([]); return { qsos: [] }; }, loadWorkedQsos: silent, getClublogApiKey: async () => 'key',
    postToClublog: async (_url, _type, body) => { posts.push(String(body)); return { status: 200, body: '' }; },
    parkByRef: () => null, getClublogOutbox: () => null, getQsoWindow: () => null, ...more,
  }).register();
  return { api, routes, settingsOwner, posts, saved };
}
test('logbook-uploads: Club Log gets the log of the operator who is on, under their sign-in', async () => {
  const of = (n, adifLogPath) => ({ clublogEmail: n + '@example.com', clublogPassword: n + '-pw', clublogCallsign: n, adifLogPath });
  const first = of('W1AW', logA), second = of('K1ABC', logB);
  const u = uploads(first);
  await u.routes.get('clublog-upload')({}, {});
  u.settingsOwner.set(second);
  await u.routes.get('clublog-upload')({}, {});
  assert.equal(u.posts.length, 2);
  for (const [post, mine, theirs] of [[u.posts[0], ['W1AW@example.com', 'W1AW-pw', 'US-0001'], 'K1ABC'], [u.posts[1], ['K1ABC@example.com', 'K1ABC-pw', 'US-0002'], 'W1AW']]) {
    for (const part of mine) assert.ok(post.includes(part), part);
    assert.ok(!post.includes(theirs), 'nothing of ' + theirs);
  }
  assert.equal(u.saved[0], first);
  assert.equal(u.saved[1], second);
});
test('logbook-uploads: LoTW is asked with the sign-in of the operator who is on, and the date is kept in their settings', async () => {
  const of = (n, adifLogPath) => ({ lotwLogin: n + '-login', lotwPassword: n + '-pw', lotwStationLocation: n + '-home', adifLogPath });
  const first = of('one', logA), second = of('two', logB), u = uploads(first);
  await withHttps('<PROGRAMID:4>LoTW<EOH>', async (asked) => {
    assert.equal((await u.api.lotwDownloadConfirmations({})).ok, true);
    u.settingsOwner.set(second);
    assert.equal(u.saved[0], first);
    assert.equal(second.lotwDetailPulled, undefined);
    assert.equal((await u.api.lotwDownloadConfirmations({})).ok, true);
    assert.ok(asked[0].includes('one-login') && asked[1].includes('two-login') && !asked[1].includes('one-'), 'who signed in');
    assert.equal(u.saved[1], second);
  });
  assert.equal(u.routes.get('lotw-locations')({}, {}).configured, 'two-home');
});

/** logbook-forwarding, its two start timers not keeping this test alive. */
function forwarding(settingsOwner, more = {}) {
  const real = { setTimeout, setInterval };
  for (const k of ['setTimeout', 'setInterval']) global[k] = /** @type {any} */ ((fn, ms) => real[k](fn, ms).unref());
  try {
    return require('../main/logbook-forwarding')({
      settingsOwner, sendCatLog: silent, extraUdpBridge: {}, hamrsBridge: {}, qsoLogPath: () => logA, qsoLogSink: silent, app, mutateQsoLog: silent,
      importQsoRecords: () => ({ imported: 0, skipped: 0 }), saveSettings: silent, loadWorkedQsos: silent, loadWorkedParks: silent, addClublog: silent,
      refreshAfterImport: silent, ...more,
    });
  } finally { Object.assign(global, real); }
}
const qso = { callsign: 'W1AW', frequency: '14285', mode: 'SSB', qsoDate: '20260105', timeOn: '120000', band: '20m' };
test('logbook-forwarding: a contact goes to the logbook set now, with the home grid and sign-in set now', async () => {
  const listen = () => new Promise((resolve) => { const s = dgram.createSocket('udp4'), got = []; s.on('message', (m) => got.push(String(m))); s.bind(0, '127.0.0.1', () => resolve({ s, got, port: s.address().port })); });
  const a = await listen(), b = await listen();
  const of = (port, grid, key) => ({ sendToLogbook: true, logbookType: 'hrd', logbookHost: '127.0.0.1', logbookPort: String(port), grid, qrzApiKey: key, myCallsign: key });
  const settingsOwner = own(of(a.port, 'FN31', 'ONE')), f = forwarding(settingsOwner);
  const { QrzClient } = require('../lib/qrz'), real = QrzClient.uploadQso, keys = [];
  QrzClient.uploadQso = /** @type {any} */ (async (key, _rec, call) => { keys.push(key + call); });
  try {
    await f.forwardToLogbook(qso); await f.sendToQrzLogbook(qso); await tick();
    settingsOwner.set(of(b.port, 'EM12', 'TWO'));
    await f.forwardToLogbook(qso); await f.sendToQrzLogbook(qso);
    await f.forwardPulledQsoToLoggers({ CALL: 'K1ABC', QSO_DATE: '20260105', TIME_ON: '120000', FREQ: '14.285', MODE: 'SSB' }); await tick();
  } finally { QrzClient.uploadQso = real; a.s.close(); b.s.close(); }
  assert.deepEqual([a.got.length, b.got.length], [1, 2]);
  assert.ok(a.got[0].includes('FN31') && b.got[0].includes('EM12') && b.got[1].includes('K1ABC'));
  assert.deepEqual(keys, ['ONEONE', 'TWOTWO']);
});
test('logbook-forwarding: the N3FJP pull asks the address set now and marks it done in the settings that hold at the end', async () => {
  const saved = [], settingsOwner = own({ n3fjpPull: false }), f = forwarding(settingsOwner, { saveSettings: (s) => saved.push(s) });
  const before = { n3fjpPull: true, sendToLogbook: true, logbookType: 'n3fjp', logbookHost: '127.0.0.1', logbookPort: '0' };
  assert.equal(await f.n3fjpPull('test'), null, 'switched off');
  const after = { ...before };
  let asked = 0;
  const srv = net.createServer((s) => { asked++; settingsOwner.set(after); s.on('error', silent); s.end(); }); // Settings are saved while N3FJP answers
  await new Promise((resolve) => { srv.listen(0, '127.0.0.1', () => resolve(null)); });
  before.logbookPort = after.logbookPort = String(/** @type {net.AddressInfo} */ (srv.address()).port);
  settingsOwner.set(before);
  try { assert.deepEqual(await f.n3fjpPull('test'), { imported: 0, skipped: 0, dropped: 0 }); } finally { srv.close(); }
  assert.equal(asked, 1);
  assert.equal(saved.length, 1);
  assert.equal(saved[0], after);
  assert.deepEqual([before.n3fjpPullFullDone, after.n3fjpPullFullDone], [undefined, true]);
});
