#!/usr/bin/env node
'use strict';
// #1159 (hawk600, jgedmond, ak6ma): POTACAT comes back the way it was closed,
// across two or three monitors. lib/window-place.js decides WHERE a window
// goes (its own monitor by id, then by the monitor's place, then by its
// bounds; a missing monitor -> fully on one that exists; maximized kept;
// mixed DPI re-applied), and lib/window-reopen.js decides WHICH windows come
// back (never one that starts a radio action on open).
// Run: node test/window-layout-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const WP = require('../lib/window-place');
const WR = require('../lib/window-reopen');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}

// Displays as Electron reports them (DIP), taskbar 48 at the bottom.
const disp = (id, x, y, width, height, scaleFactor = 1) =>
  ({ id, bounds: { x, y, width, height }, workArea: { x, y, width, height: height - 48 }, scaleFactor });
// A laptop panel at 150 % (2560x1600 physical = 1707x1067 DIP) as primary,
// an external 1920x1080 monitor at 100 % to its right.
const LAPTOP = disp(11, 0, 0, 1707, 1067, 1.5);
const EXT = disp(22, 1707, 0, 1920, 1080, 1);
const DOCKED = [LAPTOP, EXT];
const MIN = { minWidth: 300, minHeight: 200 };

console.log('Window layout: display matching, missing display, DPI, reopen list');

test('toPlace records the monitor (id, its bounds, scale) and maximized', () => {
  const p = WP.toPlace({ x: 1800.4, y: 100, width: 900, height: 600 }, { display: EXT, maximized: true });
  assert.deepStrictEqual(p, { x: 1800, y: 100, width: 900, height: 600, maximized: true,
    displayId: 22, display: { x: 1707, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 });
  const bare = WP.toPlace({ x: 1, y: 2, width: 300, height: 200 }, {});
  assert.deepStrictEqual(bare, { x: 1, y: 2, width: 300, height: 200, maximized: false });
});

test('samePlace notices a change of maximized or monitor, not only of the rect', () => {
  const a = WP.toPlace({ x: 1800, y: 100, width: 900, height: 600 }, { display: EXT, maximized: false });
  assert.strictEqual(WP.samePlace(a, { ...a }), true);
  assert.strictEqual(WP.samePlace(a, { ...a, maximized: true }), false);
  assert.strictEqual(WP.samePlace(a, { ...a, displayId: 11 }), false);
  assert.strictEqual(WP.samePlace(a, { ...a, width: 901 }), false);
  assert.strictEqual(WP.samePlace(undefined, a), false);
});

test('on its own monitor: restored exactly, maximized kept', () => {
  const saved = WP.toPlace({ x: 1800, y: 100, width: 900, height: 600 }, { display: EXT, maximized: true });
  const r = WP.resolvePlace(saved, DOCKED, MIN);
  assert.deepStrictEqual(r.bounds, { x: 1800, y: 100, width: 900, height: 600 });
  assert.strictEqual(r.maximized, true);
  assert.strictEqual(r.displayId, 22);
});

test('the monitors were rearranged (external now LEFT of the laptop): follows its monitor by id', () => {
  const saved = WP.toPlace({ x: 1800, y: 100, width: 900, height: 600 }, { display: EXT });
  const moved = [disp(11, 0, 0, 1707, 1067, 1.5), disp(22, -1920, 0, 1920, 1080, 1)];
  const r = WP.resolvePlace(saved, moved, MIN);
  assert.deepStrictEqual(r.bounds, { x: -1827, y: 100, width: 900, height: 600 }, 'same offset inside the same monitor');
  assert.strictEqual(r.displayId, 22);
});

test('the monitor id changed (Windows can renumber after a reboot): matched by the monitor\'s bounds', () => {
  const saved = WP.toPlace({ x: 1800, y: 100, width: 900, height: 600 }, { display: EXT });
  const renumbered = [disp(5, 0, 0, 1707, 1067, 1.5), disp(6, 1707, 0, 1920, 1080, 1)];
  const r = WP.resolvePlace(saved, renumbered, MIN);
  assert.deepStrictEqual(r.bounds, { x: 1800, y: 100, width: 900, height: 600 });
  assert.strictEqual(r.displayId, 6);
});

test('a place saved by an older version (no monitor recorded) restores by its bounds', () => {
  const r = WP.resolvePlace({ x: 1800, y: 100, width: 900, height: 600 }, DOCKED, MIN);
  assert.deepStrictEqual(r.bounds, { x: 1800, y: 100, width: 900, height: 600 });
  assert.strictEqual(r.maximized, false);
  assert.strictEqual(WP.resolvePlace({ x: 1800, y: 100, width: 900, height: 600 }, DOCKED, MIN, { maximized: true }).maximized, true,
    'the old separate maximized flag (windowMaximized) still counts');
});

test('a window across both monitors stays across both', () => {
  const saved = WP.toPlace({ x: 1400, y: 200, width: 700, height: 500 }, { display: LAPTOP });
  assert.deepStrictEqual(WP.resolvePlace(saved, DOCKED, MIN).bounds, { x: 1400, y: 200, width: 700, height: 500 });
});

test('undocked (its monitor is gone): fully visible on the laptop, at its size, never off-screen', () => {
  const saved = WP.toPlace({ x: 2400, y: 300, width: 900, height: 600 }, { display: EXT, maximized: true });
  const r = WP.resolvePlace(saved, [LAPTOP], MIN);
  const wa = LAPTOP.workArea;
  assert.ok(WP.onWorkAreas(r.bounds, [wa]), 'wholly on the laptop: ' + JSON.stringify(r.bounds));
  assert.deepStrictEqual([r.bounds.width, r.bounds.height], [900, 600], 'the size it was');
  assert.deepStrictEqual(r.bounds, { x: 404, y: 210, width: 900, height: 600 }, 'centred on the work area');
  assert.strictEqual(r.maximized, true, 'and maximized there, as it was');
  assert.strictEqual(r.displayId, 11);
});

test('undocked, the window bigger than the laptop: shrunk to the work area, never past its edges', () => {
  const saved = WP.toPlace({ x: 1707, y: 0, width: 1920, height: 1032 }, { display: EXT });
  const r = WP.resolvePlace(saved, [LAPTOP], MIN);
  assert.deepStrictEqual(r.bounds, { x: 0, y: 0, width: 1707, height: 1019 });
});

test('an old place on a monitor that is gone (no id): fully on the primary, at its size', () => {
  const r = WP.resolvePlace({ x: 2400, y: 300, width: 900, height: 600 }, [LAPTOP], MIN);
  assert.ok(WP.onWorkAreas(r.bounds, [LAPTOP.workArea]));
  assert.deepStrictEqual([r.bounds.width, r.bounds.height], [900, 600]);
});

test('partly off its monitor: pulled wholly onto it', () => {
  const saved = WP.toPlace({ x: 3300, y: 800, width: 900, height: 600 }, { display: EXT });
  const r = WP.resolvePlace(saved, DOCKED, MIN);
  assert.deepStrictEqual(r.bounds, { x: 2727, y: 432, width: 900, height: 600 });
});

test('nothing worth restoring: null (the window keeps its default place)', () => {
  assert.strictEqual(WP.resolvePlace(null, DOCKED, MIN), null);
  assert.strictEqual(WP.resolvePlace({ x: 0, y: 0, width: 100, height: 100 }, DOCKED, MIN), null, 'smaller than the window allows');
  assert.strictEqual(WP.resolvePlace({ x: 0, y: 0, width: 400, height: 300 }, [], MIN), null, 'no displays known');
});

// Mixed DPI (electron/electron#16444): a setBounds that moves a window onto a
// monitor with another scale computes the size in the OLD monitor's scale. The
// bounds are DIP throughout, so the saved DIP rect is right; the glue sets it,
// reads it back, and sets it once more when it did not land.
test('mixed DPI: a place on the 100 % monitor saved from a 150 % primary is kept in DIP, not rescaled', () => {
  const saved = WP.toPlace({ x: 1800, y: 100, width: 900, height: 600 }, { display: EXT });
  assert.strictEqual(saved.scaleFactor, 1);
  // The same DIP rect comes back whatever the primary's scale is.
  assert.deepStrictEqual(WP.resolvePlace(saved, DOCKED, MIN).bounds, { x: 1800, y: 100, width: 900, height: 600 });
});

test('mixed DPI: a size that landed in the other monitor\'s scale is re-applied; a right one is not', () => {
  const want = { x: 1800, y: 100, width: 900, height: 600 };
  assert.strictEqual(WP.needsReapply(want, { x: 1800, y: 100, width: 600, height: 400 }), true, '900 at 150 % read as 600');
  assert.strictEqual(WP.needsReapply(want, { x: 1800, y: 100, width: 1350, height: 900 }), true, 'or the other way');
  assert.strictEqual(WP.needsReapply(want, { x: 1800, y: 100, width: 900, height: 600 }), false);
  assert.strictEqual(WP.needsReapply(want, { x: 1801, y: 100, width: 901, height: 600 }), false, 'a pixel of rounding is not a fault');
  assert.strictEqual(WP.needsReapply(want, null), false);
});

// --- Which windows come back ---
test('the reopen list: every entry has a flag, a channel and its reason; nothing listed twice', () => {
  const flags = new Set(), chans = new Set(), names = new Set();
  for (const r of WR.REOPEN) {
    assert.ok(/^\w+Open$/.test(r.flag), r.flag);
    assert.ok(/^[\w-]+-open$/.test(r.channel), r.channel);
    assert.ok(r.win && r.why && r.why.length > 10, 'name and reason for ' + r.flag);
    assert.ok(!flags.has(r.flag) && !chans.has(r.channel) && !names.has(r.win), 'listed twice: ' + r.flag);
    flags.add(r.flag); chans.add(r.channel); names.add(r.win);
  }
  for (const n of Object.keys(WR.NOT_REOPENED)) assert.ok(!names.has(n), n + ' is in both lists');
});

test('Band Scope reopens; the older seven still do; the flag names are unchanged', () => {
  const flags = WR.REOPEN.map((r) => r.flag);
  for (const f of ['mapPopoutOpen', 'qsoPopoutOpen', 'spotsPopoutOpen', 'clusterPopoutOpen', 'vfoPopoutOpen', 'logPopoutOpen', 'conditionsPopoutOpen', 'scopePopoutOpen']) {
    assert.ok(flags.includes(f), f);
  }
});

test('never reopened: every window that starts a radio action or a transmit cycle on open', () => {
  for (const n of ['jtcatPopoutWin', 'winlinkPopoutWin', 'sstvPopoutWin', 'mercuryPopoutWin', 'js8PopoutWin', 'atuWizardWin']) {
    assert.ok(WR.NOT_REOPENED[n] && WR.NOT_REOPENED[n].length > 10, n + ' is left out, with its reason');
    assert.ok(!WR.REOPEN.some((r) => r.win === n), n + ' must not reopen');
  }
});

test('openFlags writes every flag (closed ones false), and channelsToReopen replays only the open ones, in order', () => {
  const open = new Set(['scopePopoutWin', 'qsoPopoutWin']);
  const f = WR.openFlags((name) => open.has(name));
  assert.strictEqual(Object.keys(f).length, WR.REOPEN.length);
  assert.strictEqual(f.scopePopoutOpen, true);
  assert.strictEqual(f.qsoPopoutOpen, true);
  assert.strictEqual(f.mapPopoutOpen, false);
  const ch = WR.channelsToReopen({ ...f, jtcatPopoutOpen: true });
  assert.deepStrictEqual(ch, WR.REOPEN.filter((r) => open.has(r.win)).map((r) => r.channel));
  assert.deepStrictEqual(WR.channelsToReopen(null), []);
});

// --- main.js glue ---
const main = readSrc(path.join(__dirname, '..', 'main.js'));
test('main.js writes the flags from the list at close and replays them from the list at start', () => {
  assert.ok(/WindowReopen\.openFlags\(/.test(main), 'close: Object.assign(settings, WindowReopen.openFlags(...))');
  assert.ok(/WindowReopen\.channelsToReopen\(settings\)/.test(main), 'start: replays WindowReopen.channelsToReopen(settings)');
  for (const r of WR.REOPEN) {
    assert.ok(new RegExp("ipcMain\\.on\\('" + r.channel + "'").test(main), r.channel + ' has a handler');
    assert.ok(new RegExp('let ' + r.win + '\\b|' + r.win + ' = new BrowserWindow').test(main), r.win + ' is a window in main.js');
  }
  assert.ok(!/if \(settings\.(map|qso|spots|cluster|vfo|log|conditions)PopoutOpen\) \{\s*ipcMain\.emit/.test(main), 'no hand-written replay beside the list');
  const ow = main.match(/const openWins = \{([^}]*)\}/);
  assert.ok(ow, 'the close handler names the windows it asks about in openWins');
  const named = ow[1].split(',').map((x) => x.trim()).filter(Boolean);
  for (const r of WR.REOPEN) assert.ok(named.includes(r.win), r.win + ' is in openWins, or its flag would always be written false');
});

test('no window restores its place by hand any more (every restore goes through placeWindow)', () => {
  assert.ok(!/isOnScreen\(saved\)\)\s*\{?\s*\w+\.setBounds\(clampToWorkArea\(saved\)\)/.test(main), 'a hand-rolled restore is left');
  assert.ok(/placeWindow\(vfoPopoutWin, saved, /.test(main), 'the VFO restores through placeWindow');
  assert.ok(/rememberWindowPlace\(win, 'windowBounds', \{[^}]*\}, \{ maximized: settings\.windowMaximized \}\)/.test(main), 'the main window, with its older maximized flag');
});

test('every window that keeps a place goes through placeWindow (display matching, DPI re-apply, maximized)', () => {
  const i = main.indexOf('function placeWindow(');
  assert.ok(i > 0, 'placeWindow is in main.js');
  const f = main.slice(i, main.indexOf('\n}\n', i));
  assert.ok(/WindowPlace\.resolvePlace\(/.test(f));
  assert.ok(/WindowPlace\.needsReapply\(/.test(f), 're-applies a size that landed in the wrong scale');
  assert.ok(/\.maximize\(\)/.test(f));
});

test('this test is in the list CI runs', () => {
  assert.ok(readSrc(path.join(__dirname, '..', 'scripts', 'run-tests.js')).includes("'test/window-layout-test.js'"));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
