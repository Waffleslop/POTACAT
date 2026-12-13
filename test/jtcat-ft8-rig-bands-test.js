#!/usr/bin/env node
'use strict';
// #1165 (IC-9700, 2026-12): JTCAT FT8 could not pick 70cm. The JTCAT band
// picker hides the bands the radio does not have (lib/rig-bands.js), and no
// FT8 table carried 70cm, so an IC-9700 saw 2m and 23cm plus the leftover
// 20m. The same gap hid 70cm FT8 from every HF+VHF/UHF radio (IC-705,
// FT-991A, TS-2000 ...), and ECHOCAT Web offered nothing above 6m at all.
//
// The rule: every band a known radio natively has gets an FT8 dial in every
// FT8 table and an entry in every JTCAT band picker, so the picker never
// leaves a radio with a band it cannot reach.
// 70cm FT8 is 432.174 MHz (the 144.174 / 1296.174 pattern; JTDX's default
// list, PNWVHFS). 432.065 is the old JT65 channel.
// Run: node test/jtcat-ft8-rig-bands-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const { MODEL_BANDS } = require('../lib/rig-bands');
const { DIGITAL_FREQS } = require('../lib/ft8-engine');

const R = (f) => readSrc(path.join(__dirname, '..', f)).replace(/\r\n/g, '\n');
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
console.log('JTCAT FT8 bands follow the radios');

const native = new Set();
for (const list of Object.values(MODEL_BANDS)) for (const b of list) native.add(b);

/** The `'band': kHz` pairs of an object literal that starts at `start`. */
function table(text, start) {
  const i = text.indexOf(start);
  assert.ok(i >= 0, 'table not found: ' + start);
  const body = text.slice(i, text.indexOf('}', i));
  const out = {};
  for (const m of body.matchAll(/'([0-9.]+c?m)':\s*([0-9.]+)/g)) out[m[1]] = Number(m[2]);
  return out;
}

const popout = R('renderer/jtcat-popout.js');
const web = R('renderer/remote.js');
const tables = {
  'lib/ft8-engine.js DIGITAL_FREQS': DIGITAL_FREQS,
  'jtcat-popout.js FT8_BAND_FREQS': table(popout, 'var FT8_BAND_FREQS = {'),
  'jtcat-popout.js multi-slice BAND_FREQS': table(popout, 'var BAND_FREQS = {'),
  'remote.js FT8_BAND_FREQS': table(web, 'const FT8_BAND_FREQS = {'),
};

test('every band a known radio has carries an FT8 dial in every FT8 table', () => {
  for (const [name, t] of Object.entries(tables)) {
    for (const b of native) assert.ok(t[b], `${name} has no FT8 dial for ${b}`);
  }
});

test('70cm FT8 is 432.174 MHz everywhere, the main window QSY table included', () => {
  for (const [name, t] of Object.entries(tables)) assert.strictEqual(t['70cm'], 432174, name);
  const digi = R('renderer/app.js').match(/^\s*digi: \{(.*)\}/m)[1];
  assert.ok(digi.includes("'70cm': 432174"), 'app.js BAND_QSY digi 70cm');
});

test('every JTCAT band picker offers every band a known radio has', () => {
  const pick = {
    'jtcat-popout.html #jp-band': [R('renderer/jtcat-popout.html'), (b) => `value="${b}" data-band="${b}"`],
    'index.html .jtcat-band-btn': [R('renderer/index.html'), (b) => `data-band="${b}" data-freq=`],
    'remote.html #ft8-band-select': [(() => { const h = R('renderer/remote.html'); const i = h.indexOf('id="ft8-band-select"'); return h.slice(i, h.indexOf('</select>', i)); })(), (b) => `value="${b}"`],
  };
  for (const [name, [text, needle]] of Object.entries(pick)) {
    for (const b of native) assert.ok(text.includes(needle(b)), `${name} lacks ${b}`);
  }
});

test('each picker entry carries the same FT8 dial as the engine', () => {
  const html = R('renderer/jtcat-popout.html') + R('renderer/index.html');
  for (const b of native) {
    assert.ok(html.includes(`data-band="${b}" data-freq="${DIGITAL_FREQS[b]}"`), `${b} picker dial is not ${DIGITAL_FREQS[b]}`);
  }
  const h = R('renderer/remote.html');
  const sel = h.slice(h.indexOf('id="ft8-band-select"'), h.indexOf('</select>', h.indexOf('id="ft8-band-select"')));
  for (const b of native) assert.ok(sel.includes(`value="${b}" data-freq="${DIGITAL_FREQS[b]}"`), `web ${b} dial`);
});

test('pickers stay in band order (70cm sits between 1.25m and 23cm)', () => {
  const html = R('renderer/jtcat-popout.html');
  const order = [...html.matchAll(/class="jp-band-opt[^"]*" value="([^"]+)"/g)].map(m => m[1]);
  assert.deepStrictEqual(order.slice(-4), ['2m', '1.25m', '70cm', '23cm']);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
