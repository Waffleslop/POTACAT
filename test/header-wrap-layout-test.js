#!/usr/bin/env node
'use strict';
// The main window's header on a narrow or vertical screen (Casey, 2026-12-18):
// it wraps, but used to push the last view buttons (the pop-out arrow, More,
// VFO) off the right edge, with the status chips on a ragged line below. It
// now breaks cleanly between whole groups: Band to Logbook on top, then the
// Table / Map / pop-out / More / VFO group starting at the left edge, with
// the status chips on the right. Rendered with the real page and stylesheet
// (test/layout/header-harness.js), dark and light themes.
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
  const res = spawnSync(electronPath, [path.join(__dirname, 'layout', 'header-harness.js'), '--no-sandbox'], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 120000, env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
  });
  const lines = String(res.stdout || '').split(/\r?\n/);
  const line = lines.find((l) => l.startsWith('HEADER_JSON:'));
  if (line) data = JSON.parse(line.slice('HEADER_JSON:'.length));
  else skip = (lines.find((l) => l.startsWith('HEADER_ERROR:')) || ('no result; exit ' + res.status + ' ' + String(res.stderr || '').slice(-400))).trim();
}

if (!data) {
  console.log((required ? 'FAIL' : 'SKIP') + ': header layout not rendered: ' + skip);
  process.exit(required ? 1 : 0);
}

for (const [key, d] of Object.entries(data)) {
  const W = d.width;
  test(`${key}: the page is laid out ${key.split('-')[1]} px wide`, () => assert.strictEqual(String(W), key.split('-')[1]));
  test(`${key}: every header control is on screen`, () => {
    const off = d.controls.filter((c) => c.right > W + 0.5 || c.left < -0.5).map((c) => `${c.id}@${Math.round(c.right)}`);
    assert.deepStrictEqual(off, []);
  });
  test(`${key}: the view group (Table / Map / pop-out / More / VFO) stays on one line`, () => {
    const ids = ['view-table-btn', 'view-map-btn', 'popout-map-btn', 'views-btn', 'vfo-popout-btn'];
    const tops = d.controls.filter((c) => ids.includes(c.id)).map((c) => Math.round(c.top));
    assert.strictEqual(tops.length, 5, 'all five shown');
    assert.ok(Math.max(...tops) - Math.min(...tops) <= 2, tops.join(','));
  });
  test(`${key}: a group that starts a row starts at the left edge, like Band`, () => {
    const startsRow = d.views.top > d.band.bottom
      && !d.controls.some((c) => Math.abs(c.top - d.views.top) <= 6 && c.right <= d.views.left);
    if (startsRow) assert.ok(Math.abs(d.views.left - d.band.left) <= 1, `view group at ${d.views.left}, Band at ${d.band.left}`);
    if (d.statusBar.top > d.band.bottom && d.statusBar.top > d.views.bottom) assert.ok(d.statusBar.right <= W, 'status bar on its own line stays on screen');
  });
  test(`${key}: the status chips sit at the right edge`, () => {
    assert.ok(W - d.statusBar.right < 24, `status bar ends ${Math.round(W - d.statusBar.right)} px from the edge`);
  });
}
const d900 = data['dark-900'];
test('900 px: two rows: Band to Logbook, then the view group with the status chips beside it', () => {
  assert.ok(Math.abs(d900.logbook.top - d900.band.top) <= 2, 'Logbook on the first row');
  assert.ok(d900.views.top > d900.band.bottom, 'view group on the second row');
  assert.ok(Math.abs(d900.statusBar.top - d900.views.top) <= 6, 'status chips on the same row as the view group');
});
for (const [key, d] of Object.entries(data)) {
  test(`${key}: K and A sit next to UTC at the right edge`, () => {
    assert.ok(d.conditions.right <= d.clock.left && d.width - d.clock.right < 24);
    assert.ok(d.clock.top >= d.conditions.top && d.clock.bottom <= d.conditions.bottom);
  });
  test(`${key}: Today stays with the views below the filters`, () => {
    assert.ok(d.views.top > d.conditions.bottom && d.views.top > d.band.bottom);
    assert.ok(d.today.left >= d.views.right && Math.abs(d.today.top - d.views.top) <= 6);
  });
  test(`${key}: remote station, PTT, volume and spot count stay visible`, () => {
    for (const b of d.remote) {
      assert.ok(b.left >= 0 && b.right <= d.width && b.right > b.left);
      if (d.width >= 1080) assert.ok(Math.abs(b.top - d.views.top) <= 8, 'remote controls beside views');
    }
  });
  if (d.width >= 1080) test(`${key}: two rows on wide screens`, () => {
    assert.ok(Math.abs(d.conditions.top - d.band.top) <= 6);
    assert.ok(Math.abs(d.statusBar.top - d.views.top) <= 6);
  });
}

console.log(`\nHeader wrap layout: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
