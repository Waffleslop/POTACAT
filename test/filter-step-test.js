// Filter wider / narrower, also when the radio's width is not known (#570: a
// Yaesu on its default width reports none).
// Run: node test/filter-step-test.js
'use strict';
const assert = require('assert');
const F = require('../lib/filter-step');
const { NOMINAL_WIDTH } = require('../lib/scope-overlay');

let pass = 0, fail = 0;
function test(name, fn) { try { fn(); pass++; console.log('  ok   ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack)); } }

test('width not known: the step starts from the mode\'s usual width', () => {
  for (const [mode, up, down] of [['CW', 1000, 200], ['CW-R', 1000, 200], ['USB', 2700, 2100], ['LSB', 2700, 2100], ['', 2700, 2100],
    ['DIGU', 4000, 2000], ['FT8', 4000, 2000], ['DATA-U', 4000, 2000], ['RTTY', 1000, 0]]) {
    for (const none of [0, null, undefined]) {
      assert.strictEqual(F.step(mode, none, 'wider'), up, mode + ' wider');
      assert.strictEqual(F.step(mode, none, 'narrower'), down, mode + ' narrower');
    }
  }
});
test('width known: one preset on from the nearest, as before', () => {
  assert.strictEqual(F.step('CW', 500, 'wider'), 1000);
  assert.strictEqual(F.step('CW', 50, 'wider'), 100);
  assert.strictEqual(F.step('USB', 2350, 'wider'), 2700);
  assert.strictEqual(F.step('USB', 2400, 'narrower'), 2100);
  assert.strictEqual(F.step('DIGU', 3000, 'narrower'), 2000);
});
test('wider never narrows and narrower never widens; at the end there is no step', () => {
  assert.strictEqual(F.step('AM', 0, 'wider'), 0);
  assert.strictEqual(F.step('AM', 0, 'narrower'), 3600);
  assert.strictEqual(F.step('CW', 2400, 'wider'), 0);
  assert.strictEqual(F.step('CW', 50, 'narrower'), 0);
  assert.strictEqual(F.step('DIGU', 300, 'wider'), 500);
  for (const mode of ['CW', 'USB', 'DIGU', 'RTTY', 'AM']) for (let w = 0; w <= 12000; w += 25) {
    const from = w || F.nominal(mode), up = F.step(mode, w, 'wider'), down = F.step(mode, w, 'narrower');
    assert.ok((up === 0 || up > from) && down < from, mode + ' ' + w);
  }
});
test('a width near the end of the list still steps to that end', () => {
  assert.deepStrictEqual([F.step('USB', 1950, 'narrower'), F.step('DIGU', 600, 'narrower')], [1800, 500]);
  assert.deepStrictEqual([F.step('USB', 3500, 'wider'), F.step('CW', 2000, 'wider')], [3600, 2400]);
  for (const mode of ['CW', 'USB', 'DIGU', 'RTTY', 'AM']) { // no dead step while a preset lies that way
    const list = F.PRESETS[{ CW: 'cw', DIGU: 'digital', RTTY: 'digital' }[mode] || 'ssb'];
    for (let w = 25; w <= 12000; w += 25) {
      assert.strictEqual(F.step(mode, w, 'wider') > 0, list.some(p => p > w), mode + ' wider ' + w);
      assert.strictEqual(F.step(mode, w, 'narrower') > 0, list.some(p => p < w), mode + ' narrower ' + w);
    }
  }
});
test('FM without a width, and a direction that is none: nothing', () => {
  for (const m of ['FM', 'NFM', 'WFM']) for (const d of ['wider', 'narrower']) assert.strictEqual(F.step(m, 0, d), 0);
  assert.strictEqual(F.fine('FM', 0, 1), 0);
  assert.strictEqual(F.step('CW', 500, 'x'), 0);
});
test('fine steps: 50 Hz in CW and data, 100 Hz in voice, from the usual width when none is known', () => {
  assert.deepStrictEqual([F.fine('CW', 400, -1), F.fine('CW', 0, -1), F.fine('CW', 50, -1)], [350, 450, 50]);
  assert.deepStrictEqual([F.fine('USB', 2700, 1), F.fine('USB', 0, 1), F.fine('FT8', 3000, -1)], [2800, 2500, 2950]);
});
test('the usual widths are the ones the scope draws', () => {
  for (const [mode, kind] of [['CW', 'cw'], ['USB', 'ssb'], ['DIGU', 'digital'], ['AM', 'am'], ['RTTY', 'cw']]) assert.strictEqual(F.nominal(mode), NOMINAL_WIDTH[kind]);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
