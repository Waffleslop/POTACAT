// The VFO window's "Always on top" survives the moments Windows drops it
// (lib/keep-on-top.js; Casey 2026-12-18: the VFO window now and then hid
// behind a main window snapped full screen). Run: node test/keep-on-top-test.js
'use strict';
const assert = require('assert');
const path = require('path');
const { EventEmitter } = require('events');
const { readSrc } = require('./_src');
const K = require('../lib/keep-on-top');

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}

function fakeWin(over = {}) {
  const calls = [];
  return Object.assign(new EventEmitter(), {
    calls,
    destroyed: false, visible: true, minimized: false,
    isDestroyed() { return this.destroyed; },
    isVisible() { return this.visible; },
    isMinimized() { return this.minimized; },
    setAlwaysOnTop(on, level) { calls.push(['top', on, level]); },
    moveTop() { calls.push(['moveTop']); },
    focus() { calls.push(['focus']); },
  }, over);
}
// A clock the test drives.
function clock() {
  let n = 0; const q = new Map();
  return {
    setTimeout: (fn) => { const id = ++n; q.set(id, fn); return id; },
    clearTimeout: (id) => q.delete(id),
    run: () => { const fns = [...q.values()]; q.clear(); fns.forEach((f) => f()); },
    pending: () => q.size,
  };
}

t('the main window maximizing puts the VFO window back on top, without focusing it', () => {
  const vfo = fakeWin(), main = new EventEmitter(), c = clock();
  K.keepOnTop(vfo, () => true, K.MAIN_WINDOW_EVENTS.map((e) => [main, e]), c);
  main.emit('maximize');
  c.run();
  assert.deepStrictEqual(vfo.calls, [['top', true, 'floating'], ['moveTop']]);
});
t('a burst of events (snap: move, maximize, focus) applies once', () => {
  const vfo = fakeWin(), main = new EventEmitter(), c = clock();
  K.keepOnTop(vfo, () => true, K.MAIN_WINDOW_EVENTS.map((e) => [main, e]), c);
  main.emit('maximize'); main.emit('focus'); main.emit('restore');
  assert.strictEqual(c.pending(), 1);
  c.run();
  assert.strictEqual(vfo.calls.filter((x) => x[0] === 'top').length, 1);
});
t('Always on top switched off: left alone', () => {
  const vfo = fakeWin(), main = new EventEmitter(), c = clock();
  K.keepOnTop(vfo, () => false, [[main, 'focus']], c);
  main.emit('focus'); c.run();
  assert.deepStrictEqual(vfo.calls, []);
});
t('minimized or hidden: kept topmost, never raised or shown', () => {
  const vfo = fakeWin({ minimized: true }), main = new EventEmitter(), c = clock();
  K.keepOnTop(vfo, () => true, [[main, 'focus']], c);
  main.emit('focus'); c.run();
  assert.deepStrictEqual(vfo.calls, [['top', true, 'floating']]);
  const hid = fakeWin({ visible: false });
  K.keepOnTop(hid, () => true, [[main, 'maximize']], c);
  main.emit('maximize'); c.run();
  assert.deepStrictEqual(hid.calls, [['top', true, 'floating']]);
});
t('closed window: nothing, and detach removes every listener', () => {
  const vfo = fakeWin(), main = new EventEmitter(), scr = new EventEmitter(), c = clock();
  const detach = K.keepOnTop(vfo, () => true, [...K.MAIN_WINDOW_EVENTS.map((e) => [main, e]), ...K.SCREEN_EVENTS.map((e) => [scr, e])], c);
  vfo.destroyed = true;
  scr.emit('display-removed'); c.run();
  assert.deepStrictEqual(vfo.calls, []);
  detach();
  assert.strictEqual(main.listenerCount('focus'), 0);
  assert.strictEqual(scr.listenerCount('display-metrics-changed'), 0);
});
t('covers snap and full screen, monitors and sleep', () => {
  for (const e of ['focus', 'maximize', 'restore', 'enter-full-screen']) assert.ok(K.MAIN_WINDOW_EVENTS.includes(e), e);
  for (const e of ['display-added', 'display-removed', 'display-metrics-changed']) assert.ok(K.SCREEN_EVENTS.includes(e), e);
  for (const e of ['resume', 'unlock-screen']) assert.ok(K.POWER_EVENTS.includes(e), e);
});

const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
t('main.js keeps the VFO window on top with it, honours the setting, and detaches on close', () => {
  const open = main.slice(main.indexOf("ipcMain.on('vfo-popout-open'"), main.indexOf("ipcMain.on('vfo-set-always-on-top'"));
  assert.ok(/KeepOnTop\.keepOnTop\(vfoPopoutWin, \(\) => settings\.vfoAlwaysOnTop !== false/.test(open), 'attached when the window opens');
  assert.ok(/KeepOnTop\.MAIN_WINDOW_EVENTS/.test(open) && /KeepOnTop\.SCREEN_EVENTS/.test(open) && /KeepOnTop\.POWER_EVENTS/.test(open) && /KeepOnTop\.OWN_WINDOW_EVENTS/.test(open));
  assert.ok(/_vfoKeepOnTopDetach\(\)/.test(open.slice(open.indexOf("vfoPopoutWin.on('closed'"))), 'detached when it closes');
});

console.log(`\nKeep on top: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
