#!/usr/bin/env node
'use strict';
// main/bandspread-window.js, started with fakes: the window opens once, says so to the owner and to the main
// window, draws the dial at once, gets the panadapter's own spots when it has its own, and lets go of the scope
// when it closes.
const assert = require('assert');
const { EventEmitter } = require('events');
const { ownedValues } = require('../lib/owned-value');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

function start({ hz = 14074000, mode = 'FT8', own = null } = {}) {
  const ipc = new EventEmitter(), opened = [], log = [];
  const sender = (name) => Object.assign(new EventEmitter(), { send: (ch, v) => log.push([name, ch, v]), toggleDevTools: () => log.push([name, 'devtools']) });
  class BrowserWindow extends EventEmitter {
    constructor(opts) { super(); this.opts = opts; this.webContents = sender('bandspread'); this.gone = false; this.max = false; opened.push(this); }
    isDestroyed() { return this.gone; }
    isMaximized() { return this.max; }
    maximize() { this.max = true; }
    unmaximize() { this.max = false; }
    minimize() { log.push(['bandspread', 'minimize']); }
    focus() { log.push(['bandspread', 'focus']); }
    show() {} setMenuBarVisibility() {}
    loadFile(file, o) { this.file = file; this.query = o.query; }
    close() { this.gone = true; this.emit('closed'); }
  }
  const windows = ownedValues(['main', 'bandspread']);
  windows.set('main', { isDestroyed: () => false, webContents: sender('main') });
  const given = { hz, mode, own };
  require('../main/bandspread-window')({
    appRoot: '/app', ipcMain: ipc, BrowserWindow, windows,
    windowLook: { rememberWindowPlace: (w, key, min) => log.push(['place', key, min]), getIconPath: () => 'icon', windowFrame: () => ({ frame: false }), themeQuery: () => ({ theme: 'dark' }), getThemeWindowBg: () => '#111' },
    dialView: Object.freeze({ hz: () => given.hz, mode: () => given.mode }),
    scopeState: () => ({ available: true }), ownPanadapterSpots: () => given.own,
    onClosed: () => log.push(['closed', windows.get('bandspread')]),
  }).register();
  const say = (ch, v) => { log.length = 0; ipc.emit(ch, {}, v); return log.slice(); };
  return { opened, log, windows, given, say, loaded: () => { log.length = 0; opened[opened.length - 1].webContents.emit('did-finish-load'); return log.slice(); } };
}

test('opens in the theme, keeps its place, and is the owner\'s Bandspread window; a second press only brings it forward', () => {
  const t = start();
  assert.deepStrictEqual(t.say('bandspread-popout-open'), [['place', 'bandspreadPopoutBounds', { minWidth: 480, minHeight: 240 }]]);
  const w = t.opened[0];
  assert.strictEqual(t.windows.get('bandspread'), w);
  assert.match(w.file.replace(/\\/g, '/'), /app\/renderer\/bandspread-popout\.html$/);
  assert.match(w.opts.webPreferences.preload.replace(/\\/g, '/'), /app\/preload-bandspread-popout\.js$/);
  assert.deepStrictEqual([w.query, w.opts.backgroundColor, w.opts.frame], [{ theme: 'dark' }, '#111', false]);
  assert.deepStrictEqual(t.say('bandspread-popout-open'), [['bandspread', 'focus']]);
  assert.strictEqual(t.opened.length, 1);
});
test('on load: theme, scope state, the main window told, then the dial in kHz and the mode', () => {
  const t = start();
  t.say('bandspread-popout-open');
  assert.deepStrictEqual(t.loaded(), [
    ['bandspread', 'bandspread-popout-theme', { theme: 'dark' }], ['bandspread', 'scope-state', { available: true }],
    ['main', 'bandspread-popout-status', true], ['bandspread', 'bandspread-popout-freq', 14074], ['bandspread', 'bandspread-popout-mode', 'FT8'],
  ]);
  t.given.hz = 7200000; t.given.mode = 'LSB';
  assert.deepStrictEqual(t.loaded().slice(3).map((x) => x[2]), [7200, 'LSB'], 'the dial as it is now, not as it was at start');
  t.given.hz = 0; t.given.mode = '';
  assert.strictEqual(t.loaded().length, 3, 'no radio: no dial and no mode');
});
test('the main window\'s spots pass through, and the panadapter\'s own spots take their place', () => {
  const t = start(), view = { spots: ['table'], band: '20m' };
  assert.deepStrictEqual(t.say('bandspread-popout-push', view), [], 'no window, nothing sent');
  t.say('bandspread-popout-open');
  assert.deepStrictEqual(t.say('bandspread-popout-push', view), [['bandspread', 'bandspread-popout-view', view]]);
  t.given.own = ['pan'];
  assert.deepStrictEqual(t.say('bandspread-popout-push', view)[0][2], { spots: ['pan'], band: '20m' });
  t.given.own = [];
  assert.deepStrictEqual(t.say('bandspread-popout-push', view)[0][2], { spots: [], band: '20m' }, 'none chosen is none shown, not the table');
  assert.deepStrictEqual(view.spots, ['table'], 'the payload it was given is not changed');
});
test('closing: the owner has no window by the time the scope is let go, then the main window is told', () => {
  const t = start();
  t.say('bandspread-popout-open');
  assert.deepStrictEqual(t.say('bandspread-popout-close'), [['closed', null], ['main', 'bandspread-popout-status', false]]);
  for (const ch of ['minimize', 'maximize', 'close', 'theme']) assert.deepStrictEqual(t.say('bandspread-popout-' + ch, {}), [], ch + ' after it closed');
  t.say('bandspread-popout-open');
  assert.strictEqual(t.opened.length, 2);
});
test('minimize, maximize and back, theme, F12 and a picked station', () => {
  const t = start();
  for (const ch of ['minimize', 'maximize', 'close', 'theme']) assert.deepStrictEqual(t.say('bandspread-popout-' + ch, {}), [], ch + ' with no window');
  t.say('bandspread-popout-open');
  const w = t.opened[0];
  assert.deepStrictEqual(t.say('bandspread-popout-minimize'), [['bandspread', 'minimize']]);
  t.say('bandspread-popout-maximize'); assert.strictEqual(w.max, true);
  t.say('bandspread-popout-maximize'); assert.strictEqual(w.max, false);
  assert.deepStrictEqual(t.say('bandspread-popout-theme', 'light'), [['bandspread', 'bandspread-popout-theme', 'light']]);
  assert.deepStrictEqual(t.say('bandspread-popout-tuned-spot', { callsign: 'K1ABC' }), [['main', 'bandspread-tuned-spot', { callsign: 'K1ABC' }]]);
  t.log.length = 0;
  w.webContents.emit('before-input-event', {}, { key: 'F12', type: 'keyDown' });
  assert.deepStrictEqual(t.log, [['bandspread', 'devtools']]);
});
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
