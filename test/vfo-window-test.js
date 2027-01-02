#!/usr/bin/env node
'use strict';
// main/vfo-window.js, started with fakes: the window opens in the size it was left, each size keeps its own
// place, and closing lets go of everything once, in order. Closed by the operator it stays closed next time;
// closed because POTACAT quits it opens again.
const assert = require('assert');
const { EventEmitter } = require('events');
const { ownedValue, ownedValues } = require('../lib/owned-value');
const VfoCompact = require('../lib/vfo-compact');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

// The clock and the timers are the test's own.
let now = 1e6, timers = [];
Date.now = () => now;
global.setTimeout = (fn, ms) => { const t = { fn, at: now + ms }; timers.push(t); return t; };
global.clearTimeout = (t) => { timers = timers.filter((x) => x !== t); };
const later = (ms) => { now += ms; for (const t of timers.filter((x) => x.at <= now)) { timers = timers.filter((x) => x !== t); t.fn(); } };

function start(settings, closing = false) {
  timers = [];
  const ipc = new EventEmitter(), opened = [], log = [], state = { closing };
  const sender = (name) => Object.assign(new EventEmitter(), { send: (ch, v) => log.push([name, ch, v]), toggleDevTools() {} });
  class BrowserWindow extends EventEmitter {
    constructor(opts) { super(); this.opts = opts; this.webContents = sender('vfo'); this.b = { x: 10, y: 20, width: opts.width, height: opts.height }; this.gone = false; this.max = false; opened.push(this); }
    isDestroyed() { return this.gone; }
    isMaximized() { return this.max; } isMinimized() { return false; } isFullScreen() { return false; }
    maximize() { this.max = true; } unmaximize() { this.max = false; } minimize() { log.push(['vfo', 'minimize']); }
    getBounds() { return { ...this.b }; }
    setBounds(b) { this.b = { ...b }; this.emit('resize'); this.emit('move'); }
    setMinimumSize(w, h) { this.min = [w, h]; }
    setAlwaysOnTop(on) { this.top = on; }
    focus() { log.push(['vfo', 'focus']); }
    show() {} setMenuBarVisibility() {} loadFile(f, o) { this.file = f; this.query = o.query; }
    close() { this.emit('close'); this.gone = true; this.emit('closed'); }
  }
  const windows = ownedValues(['main', 'vfo']), settingsOwner = ownedValue();
  const main = Object.assign(new EventEmitter(), { isDestroyed: () => false, webContents: sender('main'), show: () => log.push(['main', 'show']), focus: () => log.push(['main', 'focus']) });
  windows.set('main', main);
  settingsOwner.set(settings);
  require('../main/vfo-window')({
    appRoot: '/app', ipcMain: ipc, BrowserWindow, windows, settingsOwner,
    windowLook: {
      placeWindow: (w, saved) => { if (saved) w.b = { ...saved }; }, clampToWorkArea: (b) => b, isOnScreen: () => true,
      getIconPath: () => 'icon', windowFrame: () => ({ frame: false }), themeQuery: () => ({ theme: 'dark' }), getThemeWindowBg: () => '#111',
    },
    saveSettings: (s) => { assert.strictEqual(s, settingsOwner.get()); log.push(['saved']); },
    onLoaded: () => log.push(['loaded']), onClosed: () => log.push(['closed', windows.get('vfo')]), isAppClosing: () => state.closing,
  }).register();
  const say = (ch, v) => { log.length = 0; ipc.emit(ch, {}, v); return log.slice(); };
  return { opened, log, windows, settingsOwner, state, main, say, saves: () => log.filter((x) => x[0] === 'saved').length };
}

test('opens large, on top, in the theme, remembered as open; a second press only brings it forward', () => {
  const settings = {}, t = start(settings);
  assert.deepStrictEqual(t.say('vfo-popout-open'), [['saved'], ['main', 'vfo-popout-status', true]]);
  const w = t.opened[0];
  assert.deepStrictEqual([settings.vfoPopoutOpen, w.opts.alwaysOnTop, w.opts.backgroundColor, w.query], [true, true, '#111', { theme: 'dark' }]);
  assert.match(w.file.replace(/\\/g, '/'), /app\/renderer\/vfo-popout\.html$/);
  assert.match(w.opts.webPreferences.preload.replace(/\\/g, '/'), /app\/preload-vfo-popout\.js$/);
  assert.strictEqual(t.windows.get('vfo'), w);
  t.log.length = 0;
  w.webContents.emit('did-finish-load');
  assert.deepStrictEqual(t.log, [['loaded']]);
  assert.deepStrictEqual(t.say('vfo-popout-open'), [['vfo', 'focus']]);
  assert.strictEqual(t.opened.length, 1);
});
test('left small it opens small, as wide and where it was; the large size is kept for the way back', () => {
  const settings = { vfoCompact: true, vfoMiniWidth: 500, vfoMiniPos: { x: 700, y: 800 }, vfoPopoutBounds: { x: 1, y: 2, width: 400, height: 700 } }, t = start(settings);
  t.say('vfo-popout-open');
  const w = t.opened[0], size = VfoCompact.miniSize({ saved: 500 });
  assert.deepStrictEqual(w.b, { x: 700, y: 800, ...size });
  assert.deepStrictEqual(w.min, [VfoCompact.MINI.minWidth, VfoCompact.MINI.minHeight]);
  assert.deepStrictEqual(settings.vfoFullSize, { width: 400, height: 700 });
  t.say('vfo-set-compact', { on: false, save: true });
  assert.deepStrictEqual(w.b, { x: 1, y: 2, width: 400, height: 700 }, 'back to the large place');
  assert.deepStrictEqual([w.min, settings.vfoCompact, settings.vfoMiniPos], [[300, 360], false, { x: 700, y: 800 }]);
});
test('going small keeps the large place, and comes back to it', () => {
  const settings = {}, t = start(settings);
  t.say('vfo-popout-open');
  const w = t.opened[0];
  w.b = { x: 50, y: 60, width: 420, height: 720 };
  t.say('vfo-set-compact', { on: true, save: true, width: 480, height: 52 });
  assert.deepStrictEqual(settings.vfoPopoutBounds, { x: 50, y: 60, width: 420, height: 720 });
  assert.strictEqual(settings.vfoCompact, true);
  assert.strictEqual(t.saves(), 1);
  w.b.x = 333;
  t.say('vfo-set-compact', { on: false, save: true });
  assert.deepStrictEqual(w.b, { x: 50, y: 60, width: 420, height: 720 });
  assert.strictEqual(settings.vfoMiniPos.x, 333);
});
test('a move is saved once the operator stops, in the slot for the size it is now', () => {
  const settings = {}, t = start(settings);
  t.say('vfo-popout-open');
  const w = t.opened[0];
  t.log.length = 0;
  w.setBounds({ x: 5, y: 6, width: 400, height: 700 }); later(300);
  w.setBounds({ x: 7, y: 8, width: 400, height: 700 }); later(300);
  assert.strictEqual(t.saves(), 0);
  later(700);
  assert.strictEqual(t.saves(), 1);
  assert.deepStrictEqual(settings.vfoPopoutBounds, { x: 7, y: 8, width: 400, height: 700 });
  w.max = true; w.setBounds({ x: 0, y: 0, width: 1900, height: 1000 }); later(800);
  assert.strictEqual(settings.vfoPopoutBounds.x, 7, 'maximized is not a place');
});
test('the small width is the operator\'s only when they drag it, not when the app sizes it', () => {
  const settings = {}, t = start(settings);
  t.say('vfo-popout-open');
  const w = t.opened[0];
  t.say('vfo-set-compact', { on: true, width: 480, height: 52 });
  later(2000);
  assert.strictEqual(settings.vfoMiniWidth, undefined);
  t.log.length = 0;
  w.setBounds({ ...w.b, width: 610 });
  assert.strictEqual(settings.vfoMiniWidth, 610);
  later(900);
  assert.ok(t.saves() > 0, 'and it is saved');
  t.say('vfo-set-compact', { on: true, fit: true, width: 480, height: 52 });
  assert.strictEqual(settings.vfoMiniWidth, undefined, 'fit forgets it');
});
test('closing: the owner has no window by the time main.js is told, then it is remembered as closed', () => {
  const settings = {}, t = start(settings);
  t.say('vfo-popout-open');
  const w = t.opened[0];
  assert.ok(t.main.listenerCount('focus') > 0, 'watches the main window to stay on top');
  w.b = { x: 91, y: 92, width: 410, height: 710 };
  assert.deepStrictEqual(t.say('vfo-popout-close'), [['saved'], ['closed', null], ['saved'], ['main', 'vfo-popout-status', false]]);
  assert.deepStrictEqual(settings.vfoPopoutBounds, { x: 91, y: 92, width: 410, height: 710 }, 'the place is saved at close, not only after a move');
  assert.strictEqual(settings.vfoPopoutOpen, false);
  assert.strictEqual(t.main.listenerCount('focus'), 0, 'lets go of the main window');
  w.emit('resize');
  for (const ch of ['minimize', 'maximize', 'close', 'theme']) assert.deepStrictEqual(t.say('vfo-popout-' + ch, 'x'), [], ch + ' after it closed');
  assert.deepStrictEqual(t.say('vfo-set-compact', { on: true }), []);
});
test('closed small and opened large: the next window starts large', () => {
  const settings = {}, t = start(settings);
  t.say('vfo-popout-open');
  t.say('vfo-set-compact', { on: true, width: 480, height: 52 });
  t.say('vfo-popout-close');
  t.say('vfo-popout-open');
  t.opened[1].b = { x: 1, y: 2, width: 430, height: 730 };
  t.say('vfo-popout-close');
  assert.deepStrictEqual(settings.vfoPopoutBounds, { x: 1, y: 2, width: 430, height: 730 });
});
test('closed because POTACAT quits, it opens again next time', () => {
  const settings = {}, t = start(settings);
  t.say('vfo-popout-open');
  t.state.closing = true;
  t.say('vfo-popout-close');
  assert.strictEqual(settings.vfoPopoutOpen, true);
});
test('settings replaced meanwhile are the ones used', () => {
  const t = start({});
  t.say('vfo-popout-open');
  const newer = { vfoPopoutOpen: true };
  t.settingsOwner.set(newer);
  assert.deepStrictEqual(t.say('vfo-set-always-on-top', false), [['saved']]);
  assert.deepStrictEqual([newer.vfoAlwaysOnTop, t.opened[0].top], [false, false]);
});
test('minimize, maximize and back, theme, and Log opens the form in the main window', () => {
  const t = start({});
  t.say('vfo-popout-open');
  assert.deepStrictEqual(t.say('vfo-popout-minimize'), [['vfo', 'minimize']]);
  t.say('vfo-popout-maximize'); assert.strictEqual(t.opened[0].max, true);
  t.say('vfo-popout-maximize'); assert.strictEqual(t.opened[0].max, false);
  assert.deepStrictEqual(t.say('vfo-popout-theme', 'light'), [['vfo', 'vfo-popout-theme', 'light']]);
  assert.deepStrictEqual(t.say('vfo-open-log'), [['main', 'open-log-form', undefined], ['main', 'show'], ['main', 'focus']]);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
