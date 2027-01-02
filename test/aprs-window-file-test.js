#!/usr/bin/env node
'use strict';
// main/aprs-window.js, main/aprs-feed.js and main/aprs-templates.js, started with fakes. Closing the window tells
// main.js first, before anything else (a beacon on the air stops there). The feed talks to a server of the test's own.
const assert = require('assert');
const net = require('net');
const { EventEmitter } = require('events');
const { ownedValue, ownedValues } = require('../lib/owned-value');

let pass = 0, fail = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function world(settings = {}) {
  const t = { handlers: {}, log: [], settings, settingsOwner: ownedValue(null) };
  t.settingsOwner.set(settings);
  t.ipcMain = Object.assign(new EventEmitter(), { handle: (ch, fn) => { assert.ok(!t.handlers[ch], ch + ' twice'); t.handlers[ch] = fn; } });
  t.say = (ch, ...a) => { t.log.length = 0; t.ipcMain.emit(ch, {}, ...a); return t.log.slice(); };
  t.given = { ipcMain: t.ipcMain, settingsOwner: t.settingsOwner, saveSettings: (s) => t.log.push(['saved', s]) };
  return t;
}
function startWindow(settings) {
  const t = Object.assign(world(settings), { opened: [], windows: ownedValues(['main', 'aprs']) });
  class BrowserWindow extends EventEmitter {
    constructor(opts) {
      super(); this.opts = opts; this.gone = false; this.max = false; t.opened.push(this);
      this.webContents = Object.assign(new EventEmitter(), { owner: this, toggleDevTools() {} });
    }
    static fromWebContents(wc) { return wc && wc.owner ? wc.owner : null; }
    isDestroyed() { return this.gone; } isMaximized() { return this.max; }
    maximize() { this.max = true; } unmaximize() { this.max = false; } minimize() { t.log.push('minimize'); }
    focus() { t.log.push('focus'); } setMenuBarVisibility() {}
    loadFile(f, o) { this.file = f.replace(/\\/g, '/'); this.query = o.query; t.log.push('page'); }
    close() { this.gone = true; this.emit('closed'); }
  }
  require('../main/aprs-window')({
    ...t.given, appRoot: '/app', BrowserWindow, windows: t.windows,
    windowLook: { rememberWindowPlace: (w, key, min) => t.log.push([key, min]), getIconPath: () => 'icon', windowFrame: () => ({ frame: false }), themeQuery: () => ({ theme: 'dark' }), getThemeWindowBg: () => '#111' },
    onOpened: () => t.log.push('opened'), onClosing: () => t.log.push(['closing', t.windows.get('aprs')]), onClosed: () => t.log.push(['closed', t.windows.get('aprs')]),
  }).register();
  return t;
}

test('opens in the theme and keeps its place; opened twice it only comes forward', () => {
  const t = startWindow();
  assert.deepStrictEqual(t.say('aprs-popout-open'), [['aprsPopoutBounds', { minWidth: 640, minHeight: 400 }], 'opened', 'page']);
  const w = t.opened[0];
  assert.strictEqual(t.windows.get('aprs'), w);
  assert.ok(w.file.endsWith('/app/renderer/aprs-popout.html'));
  assert.deepStrictEqual([w.query, w.opts.backgroundColor, w.opts.frame], [{ theme: 'dark' }, '#111', false]);
  assert.deepStrictEqual(t.say('aprs-popout-open'), ['focus'], 'main.js hears "opened" for a new window only');
});
test('closing tells main.js first, while it still holds the window, and again when it is gone; each once', () => {
  const t = startWindow();
  t.say('aprs-popout-open');
  const w = t.opened[0], press = (b) => { t.log.length = 0; t.ipcMain.emit('aprs-popout-' + b, { sender: w.webContents }); return t.log.slice(); };
  assert.deepStrictEqual(press('minimize'), ['minimize']);
  press('maximize'); assert.strictEqual(w.max, true);
  press('maximize'); assert.strictEqual(w.max, false);
  assert.deepStrictEqual(press('close'), [['closing', w], ['closed', null]]);
  t.say('aprs-popout-open');
  assert.strictEqual(t.opened.length, 2);
});
test('"Show the last" and the map\'s place are kept with the settings that hold now; a wrong or unchanged place is not saved', () => {
  const t = startWindow({});
  assert.deepStrictEqual(t.say('aprs-set-show-last', 180), [['saved', { aprsShowLastMin: 180 }]]);
  const now = {};
  t.settingsOwner.set(now);
  const view = { lat: 40, lon: -75, zoom: 8 };
  assert.strictEqual(t.say('aprs-map-view', view).length, 1);
  assert.ok(now.aprsMapView && !t.settings.aprsMapView);
  assert.deepStrictEqual(t.say('aprs-map-view', view), [], 'unchanged');
  assert.deepStrictEqual(t.say('aprs-map-view', { lat: 'x' }), []);
});

const wait = async (what, ok) => { for (let i = 0; i < 300; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 20)); } throw new Error('never: ' + what); };
async function startFeed(settings, more = {}) {
  const t = Object.assign(world(settings), { home: { lat: 40, lon: -75, kind: 'grid' }, keeps: false, lines: [], packets: [], logins: [] });
  t.server = net.createServer((c) => { t.client = c; c.on('error', () => {}); c.on('data', (d) => t.logins.push(String(d))); c.write('# test server\r\n'); });
  await new Promise((ok) => t.server.listen(0, '127.0.0.1', ok));
  t.feed = require('../main/aprs-feed')({
    ...t.given, app: { getVersion: () => '9.9.9' }, aprsHomePosition: () => t.home,
    aprsEcho: { followCalls: () => [], watchCalls: () => [], feedArea: () => null, heardStop: () => t.log.push('heardStop'), keepsFeed: () => t.keeps },
    aprsWinSend: (ch, v) => t.log.push([ch, v]), aprsLog: (s) => t.log.push(['log', s]), devServer: { host: '127.0.0.1', port: t.server.address().port },
    onLine: (line) => t.lines.push(line), onPacket: (p) => t.packets.push(p), ...more,
  });
  t.hooks = t.feed.register();
  t.end = () => { t.feed.stop(); if (t.client) t.client.destroy(); t.server.close(); };
  return t;
}
const SPOT = 'W1AW>APRS,TCPIP*:!4143.00N/07243.00W-test';
test('the feed: every line goes to main.js, a packet to the window too; radio packets join it only while it runs', async () => {
  const t = await startFeed({ myCallsign: 'W1AW', grid: 'fn20' });
  try {
    assert.deepStrictEqual(t.feed.home(), { lat: 40, lon: -75, kind: 'grid', grid: 'FN20', call: 'W1AW' });
    assert.deepStrictEqual([t.feed.running(), t.feed.push({})], [false, false]);
    t.hooks.start();
    assert.strictEqual(t.feed.running(), true);
    await wait('login', () => t.logins.length);
    assert.match(t.logins[0], /^user W1AW .*9\.9\.9/);
    assert.strictEqual(t.feed.push({ src: 'RADIO' }), true);
    t.client.write(SPOT + '\r\nnot a packet\r\n');
    const batch = () => t.log.filter((x) => x[0] === 'aprs-packets').flatMap((x) => x[1]);
    await wait('packets', () => batch().length >= 2);
    assert.strictEqual(batch().length, 2);
    assert.strictEqual(batch()[0].src, 'RADIO');
    assert.ok(t.lines.includes(SPOT) && t.lines.includes('not a packet'));
    assert.deepStrictEqual(t.packets, [batch()[1]]);
    t.hooks.stop();
    assert.deepStrictEqual([t.feed.running(), t.feed.push({})], [false, false]);
  } finally { t.end(); }
});
test('range, calls and area reach the feed that runs, from the window and from a device; the range within its limits', async () => {
  const Feed = require('../lib/aprs-is-feed'), proto = Feed.AprsIsFeed.prototype, told = [], real = {};
  for (const k of ['setRange', 'setFollow', 'setWatch', 'setArea']) { real[k] = proto[k]; proto[k] = function (...a) { told.push([k, ...a]); }; }
  const t = await startFeed({ myCallsign: 'W1AW' });
  try {
    t.hooks.setRange(50); t.hooks.setFollow(['A']); t.hooks.setWatch(['B']); t.hooks.setArea('C');
    assert.deepStrictEqual(told, [], 'no feed, nothing to tell');
    t.hooks.start();
    await wait('status', () => t.log.some((x) => x[0] === 'aprs-status' && x[1].state !== 'stopped'));
    told.length = 0;
    t.hooks.setRange(1e9); t.hooks.setFollow(['A']); t.hooks.setWatch(['B']); t.hooks.setArea('C');
    const most = Feed.clampRangeKm(1e9);
    assert.ok(most < 1e9);
    assert.deepStrictEqual(told, [['setRange', null, null, most], ['setFollow', ['A']], ['setWatch', ['B']], ['setArea', 'C']]);
    told.length = 0;
    t.say('aprs-set-range', 1e9);
    assert.deepStrictEqual([t.settings.aprsRangeKm, told], [most, [['setRange', null, null, most]]]);
  } finally { Object.assign(proto, real); t.end(); }
});
test('the switch: Off is remembered and stops the feed, unless a device watches it; no position, no feed', async () => {
  const t = await startFeed({ myCallsign: 'W1AW' });
  try {
    t.say('aprs-feed-set', true);
    assert.deepStrictEqual([t.settings.aprsFeedOn, t.feed.running()], [true, true]);
    t.keeps = true;
    const kept = t.say('aprs-feed-set', false);
    assert.deepStrictEqual([t.settings.aprsFeedOn, t.feed.running(), kept[1], kept[2][0]], [false, true, 'heardStop', 'log']);
    t.keeps = false;
    const off = t.say('aprs-feed-set', false);
    assert.strictEqual(off[1], 'heardStop');
    assert.deepStrictEqual(off[off.length - 1], ['aprs-status', { state: 'stopped' }]);
    assert.strictEqual(t.feed.running(), false);
    t.home = null;
    assert.deepStrictEqual(t.say('aprs-feed-set', true).slice(1), [['aprs-status', { state: 'no-grid' }]]);
    assert.strictEqual(t.feed.running(), false);
    t.say('aprs-set-range', 161);
    assert.strictEqual(t.settings.aprsRangeKm, 161);
  } finally { t.end(); }
});
test('templates: save, list and delete my own; a refusal says why and saves nothing', () => {
  const t = world({});
  require('../main/aprs-templates')({ ...t.given, aprsWinSend: (ch, v) => t.log.push([ch, v]), aprsTemplatesContext: () => 'context' }).register();
  const save = (x) => { t.log.length = 0; return t.handlers['aprs-templates-save']({}, x); };
  const r = save({ name: 'Net', to: 'N0CALL', text: 'hello', extra: 1 });
  assert.ok(r.ok && !('extra' in r.tpl), JSON.stringify(r));
  assert.deepStrictEqual(t.log.map((x) => x[0]), ['saved', 'aprs-templates']);
  const mine = () => t.say('aprs-templates-get')[0][1];
  assert.strictEqual(mine().context, 'context');
  assert.strictEqual(mine().mine.length, 1);
  const bad = save('nothing');
  assert.ok(!bad.ok && bad.sentence);
  assert.deepStrictEqual(t.log, []);
  const id = mine().mine[0].id;
  assert.deepStrictEqual(t.say('aprs-templates-delete', id).map((x) => x[0]), ['saved', 'aprs-templates']);
  assert.strictEqual(mine().mine.length, 0);
  const now = {};
  t.settingsOwner.set(now);
  save({ name: 'Net', to: 'N0CALL', text: 'hello' });
  assert.strictEqual(now.aprsMsgTemplates.length, 1, 'kept with the settings that hold now');
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message).slice(0, 700)); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
