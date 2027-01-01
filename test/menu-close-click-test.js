#!/usr/bin/env node
'use strict';
// #1569: the click that closes the spot history pop-up or a toolbar menu only
// closes it: no tuning, no sorting. A second click on the same icon closes the
// pop-up; Esc closes an open menu and is never taken from anyone else. A
// button outside the table and the map (the CW box's ESC) works at once.
// Real clicks on the real page (test/layout/menu-close-harness.js).
// Needs Electron; CI's layout-tests job runs it with LAYOUT_REQUIRED=1.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const required = process.env.LAYOUT_REQUIRED === '1';
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

let electronPath = null;
try { electronPath = require('electron'); } catch { electronPath = null; }
let data = null, skip = '';
if (!electronPath || typeof electronPath !== 'string' || !fs.existsSync(electronPath)) {
  skip = 'Electron binary not installed';
} else {
  const res = spawnSync(electronPath, [path.join(__dirname, 'layout', 'menu-close-harness.js'), '--no-sandbox'], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 120000, env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
  });
  const lines = String(res.stdout || '').split(/\r?\n/);
  const line = lines.find((l) => l.startsWith('MENU_JSON:'));
  if (line) data = JSON.parse(line.slice('MENU_JSON:'.length));
  else skip = (lines.find((l) => l.startsWith('MENU_ERROR:')) || ('no result; exit ' + res.status + ' ' + String(res.stderr || '').slice(-400))).trim();
}
if (!data) {
  console.log((required ? 'FAIL' : 'SKIP') + ': menus not rendered: ' + skip);
  process.exit(required ? 1 : 0);
}

const is = (name, want) => test(`${name}: ${JSON.stringify(want)}`, () => {
  const got = {};
  for (const k of Object.keys(want)) got[k] = data[name][k];
  assert.deepStrictEqual(got, want);
});
const closed = { tune: 0, sort: 0, map: 0, popup: '', menus: '' };

is('plain row', { ...closed, tune: 1 });
is('plain heading', { ...closed, sort: 1 });
// The rest of the window still hears a click, so its own pop-ups close too.
is('popup, row', { ...closed, outside: 1 });
is('popup, row, row', { ...closed, tune: 1 });
is('popup, heading', closed);
is('popup, map', closed);
is('popup, same icon', closed);
is('popup, rows rebuilt, same icon', closed);
is('popup, other icon', { ...closed, popup: 'K1ABC' });
is('popup, inside', { ...closed, popup: 'W1AW' });
is('popup, CW ESC button', { ...closed, esc: 1 });
is('popup, Esc', { ...closed, escTaken: false });
is('menu, row', closed);
is('menu, row, row', { ...closed, tune: 1 });
is('menu, heading', closed);
is('menu, map', closed);
is('menu, icon', closed);
is('menu, tick two', { ...closed, menus: 'band-filter' });
is('menu, other menu', { ...closed, menus: 'mode-filter' });
is('menu, CW ESC button', { ...closed, esc: 1 });
is('menu, Esc', { ...closed, escTaken: false });

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
