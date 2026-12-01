#!/usr/bin/env node
'use strict';
// AM in the spot Mode filter (Casey 2026-12-01, "add am filter"): the desktop
// filter never had AM, so an AM spot showed only under All; ECHOCAT Web put it
// under Other. lib/spot-mode-filter.js is the one rule for both.
// Run: node test/spot-mode-filter-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const F = require('../lib/spot-mode-filter');

const read = (p) => readSrc(path.join(__dirname, '..', p)).replace(/\r\n/g, '\n');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}

test('an AM spot shows under AM, and only AM is AM (not AMTOR, not SAM-anything)', () => {
  const am = new Set(['AM']);
  assert.strictEqual(F.matches('AM', am), true);
  assert.strictEqual(F.matches('am', am), true, 'case');
  assert.strictEqual(F.matches(' AM ', am), true, 'spaces');
  assert.strictEqual(F.matches('AMTOR', am), false, 'AMTOR is not AM');
  assert.strictEqual(F.matches('USB', am), false);
  assert.strictEqual(F.matches('FM', am), false);
  assert.strictEqual(F.matches('', am), false, 'no mode shows only under All');
  assert.strictEqual(F.isAm('AM'), true);
  assert.strictEqual(F.isAm('AMTOR'), false);
  assert.strictEqual(F.isAm(''), false);
});

test('AM is not SSB: SSB still matches USB and LSB, and not AM', () => {
  const ssb = new Set(['SSB']);
  for (const m of ['SSB', 'USB', 'LSB']) assert.strictEqual(F.matches(m, ssb), true, m);
  assert.strictEqual(F.matches('AM', ssb), false);
});

test('All (null) shows every spot, AM and no-mode included', () => {
  for (const m of ['AM', 'AMTOR', '', null, 'CW']) assert.strictEqual(F.matches(m, null), true, String(m));
});

test('the other entries behave as before', () => {
  assert.strictEqual(F.matches('FT4', new Set(['FT4'])), true);
  assert.strictEqual(F.matches('FT8', new Set(['FT4'])), false);
  assert.strictEqual(F.matches('FT2', new Set(['FT'])), true, 'a saved combined FT');
  assert.strictEqual(F.matches('FREEDV-RADEV1', new Set(['FREEDV'])), true);
  assert.strictEqual(F.matches('DV', new Set(['FREEDV'])), true);
  assert.strictEqual(F.matches('PSK31', new Set(['DIGI'])), true);
  assert.strictEqual(F.matches('AM', new Set(['DIGI'])), false);
  assert.strictEqual(F.matches('CW', new Set(['CW', 'AM'])), true);
});

test('a desktop filter saved before AM keeps what it showed (AM starts unticked)', () => {
  // The saved list is the ticked entries; restore ticks exactly those, so an
  // older save never has AM and its AM spots stay hidden, as they were.
  const saved = new Set(['SSB', 'CW']);
  assert.strictEqual(F.matches('AM', saved), false);
  assert.strictEqual(F.matches('USB', saved), true);
  const app = read('renderer/app.js');
  const restore = app.slice(app.indexOf('    // Restore mode checkboxes'), app.indexOf('    // Restore continent checkboxes'));
  assert.ok(/cb\.checked = modeSet\.has\(cb\.value\);/.test(restore), 'ticks exactly the saved values');
  assert.ok(!/'AM'/.test(restore), 'no AM added to an old save');
});

test('Mode: Radio with the radio in AM shows AM spots', () => {
  for (const m of ['AM', 'am', 'SAM', 'AMN', 'AM-N', 'AMS']) assert.strictEqual(F.radioModeToFilter(m), 'AM', m);
  assert.strictEqual(F.radioModeToFilter('USB'), 'SSB');
  assert.strictEqual(F.radioModeToFilter('LSB'), 'SSB');
  assert.strictEqual(F.radioModeToFilter('CW-R'), null);
  assert.strictEqual(F.radioModeToFilter('CWR'), 'CW');
  assert.strictEqual(F.radioModeToFilter('NFM'), 'FM');
  assert.strictEqual(F.radioModeToFilter('PKTUSB'), 'DIGI');
  assert.strictEqual(F.radioModeToFilter('PSK'), 'DIGI');
  assert.strictEqual(F.radioModeToFilter(''), null);
});

test('ECHOCAT Web: AM is its own entry; AMTOR and the like stay Other; no mode is Unknown', () => {
  assert.strictEqual(F.webCategory('AM'), 'AM');
  assert.strictEqual(F.webCategory('am'), 'AM');
  assert.strictEqual(F.webCategory('AMTOR'), 'other');
  assert.strictEqual(F.webCategory('OLIVIA'), 'other');
  assert.strictEqual(F.webCategory(''), 'unknown');
  assert.strictEqual(F.webCategory(null), 'unknown');
  assert.strictEqual(F.webCategory('USB'), 'SSB');
  assert.strictEqual(F.webCategory('FREEDV-RADEV1'), 'FREEDV');
  for (const m of ['CW', 'SSB', 'FT8', 'FT4', 'FT2', 'JS8', 'FM', 'RTTY', 'PSK31', 'JTTY', 'FREEDV']) assert.strictEqual(F.webCategory(m), m, m);
});

test('ECHOCAT saved list from before AM: Other ticked gains AM; a list that knows AM is kept', () => {
  assert.deepStrictEqual(F.echoModes({ modes: ['CW', 'other'] }), ['CW', 'other', 'AM'], 'AM spots were Other');
  assert.deepStrictEqual(F.echoModes({ modes: ['CW', 'SSB'] }), ['CW', 'SSB'], 'no Other: AM was hidden, stays hidden');
  assert.deepStrictEqual(F.echoModes({ modes: ['other'], amEntry: true }), ['other'], 'AM unticked on purpose');
  assert.deepStrictEqual(F.echoModes({ modes: ['AM', 'other'] }), ['AM', 'other']);
  assert.strictEqual(F.echoModes({ modes: null }), null, 'All');
  assert.strictEqual(F.echoModes({}), null);
  assert.strictEqual(F.echoModes(null), null);
  const saved = { modes: ['other'] };
  F.echoModes(saved);
  assert.deepStrictEqual(saved.modes, ['other'], 'the saved blob is not changed in place');
});

test('wiring: the desktop, the spots pop-out and ECHOCAT Web each offer AM and use the shared rule', () => {
  const html = read('renderer/index.html');
  const menu = html.slice(html.indexOf('id="mode-filter"'), html.indexOf('</div>', html.indexOf('id="mode-filter"') + 200));
  assert.ok(menu.includes('<input type="checkbox" value="AM"> AM</label>'), 'main window Mode filter');
  const libAt = html.indexOf('<script src="../lib/spot-mode-filter.js"></script>');
  assert.ok(libAt > 0 && libAt < html.indexOf('<script src="app.js"></script>'), 'loaded before app.js');
  const app = read('renderer/app.js');
  assert.ok(/function modeMatches\(spotMode, selectedModes\) \{\s*return window\.SpotModeFilter\.matches\(/.test(app));
  assert.ok(/function radioModeToFilter\(catMode\) \{\s*return window\.SpotModeFilter\.radioModeToFilter\(/.test(app));
  assert.ok(read('renderer/spots-popout.html').includes('<option value="AM">AM</option>'), 'spots pop-out');
  const web = read('renderer/remote.html');
  const webMenu = web.slice(web.indexOf('id="rc-mode-filter"'), web.indexOf('</div>', web.indexOf('id="rc-mode-filter"') + 200));
  assert.ok(webMenu.includes('<input type="checkbox" value="AM"> AM</label>'), 'ECHOCAT Web Mode filter');
  assert.ok(web.includes('<!-- spot-mode-filter-js -->'), 'remote.html marker');
  assert.ok(read('lib/remote-server.js').includes("['spot-mode-filter-js', 'spot-mode-filter.js']"), 'remote-server inlines it');
  const remote = read('renderer/remote.js');
  assert.ok(/function spotModeCategory\(mode\) \{(\s*\/\/[^\n]*)*\s*return window\.SpotModeFilter\.webCategory\(mode\);/.test(remote));
  assert.ok(/const savedModes = window\.SpotModeFilter\.echoModes\(f\);/.test(remote), 'applyFilters reads through echoModes');
  assert.ok(/amEntry: true/.test(remote.slice(remote.indexOf('function sendFilters()'), remote.indexOf('function applyFilters('))), 'sendFilters says it knows AM');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
