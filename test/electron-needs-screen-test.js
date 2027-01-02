'use strict';
// A test starts Electron only where there is a screen for it (test/_electron.js).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { findElectron } = require('./_electron');

test('no Electron on Linux without a screen; everywhere else as before', () => {
  let loads = 0;
  const load = () => { loads++; return '/e'; };
  assert.strictEqual(findElectron('linux', {}, load), null);
  assert.strictEqual(loads, 0, 'not even looked for');
  assert.strictEqual(findElectron('linux', { DISPLAY: ':99' }, load), '/e');
  assert.strictEqual(findElectron('linux', { WAYLAND_DISPLAY: 'wayland-0' }, load), '/e');
  assert.strictEqual(findElectron('win32', {}, load), '/e');
  assert.strictEqual(findElectron('darwin', {}, load), '/e');
  assert.strictEqual(findElectron('win32', {}, () => { throw new Error('not installed'); }), null);
});

test('every test that starts Electron asks test/_electron.js for it', () => {
  const own = fs.readdirSync(__dirname).filter((f) => /-test\.js$/.test(f) && f !== path.basename(__filename));
  const direct = own.filter((f) => /electronPath = require\('electron'\)/.test(fs.readFileSync(path.join(__dirname, f), 'utf8')));
  assert.deepStrictEqual(direct, []);
});
