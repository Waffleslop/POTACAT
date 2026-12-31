#!/usr/bin/env node
'use strict';
// #1463: the JTCAT window's PWR bar stopped at 94% at 1500 W, because its full
// scale jumped to 1600 W at 1500.4 W. This runs the window's own power handler.
// Run: node test/pwr-scale-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
const R = (f) => readSrc(path.join(__dirname, '..', f)).replace(/\r\n/g, '\n');
const page = R('renderer/jtcat-popout.js');
const from = page.indexOf('  var jpPwrGroup ='), to = page.indexOf("  // --- TX Pwr: the RADIO's RF power", from);
assert.ok(from > 0 && to > from, 'the PWR meter is where the test looks');

// A new window: feed it readings, get the bar's length in percent and its text.
function meter() {
  const els = {};
  const el = (id) => els[id] || (els[id] = { style: {}, classList: { remove() {} }, textContent: '' });
  let feed;
  const PwrScale = (() => { try { return require('../lib/pwr-scale'); } catch { return undefined; } })();
  new Function('document', 'window', 'PwrScale', page.slice(from, to))({ getElementById: el }, { api: { onCatFwdPower: (cb) => { feed = cb; } } }, PwrScale);
  return (w) => { feed(w); return { bar: parseFloat(els['jp-pwr-bar'].style.width), text: els['jp-pwr-val'].textContent }; };
}

test('1500.4 W, then 1500 W: the bar is full, not 94%', () => {
  const m = meter();
  assert.deepStrictEqual(m(1500.4), { bar: 100, text: '1500 W' });
  assert.ok(m(1500).bar > 99.9, String(m(1500).bar));
});
test('a hair over 100 W or 10 W does not shrink the bar either', () => {
  for (const [over, full] of [[100.4, 100], [101, 101], [10.4, 10]]) {
    const m = meter();
    assert.strictEqual(m(over).bar, 100, over + ' W');
    assert.ok(m(full).bar > 95, full + ' W after ' + over);
  }
});
test('low power is still drawn on 10 W and 100 W, and below an earlier peak it shows below full', () => {
  const m = meter();
  assert.strictEqual(m(1).bar, 10);
  assert.strictEqual(m(50).bar, 50);
  assert.strictEqual(m(1).bar, 1);
  m(1000);
  assert.strictEqual(m(500).bar, 50);
  assert.deepStrictEqual(m(0), { bar: 0, text: '\u2014' });
});
test('the window loads the scale before its own code', () => {
  const html = R('renderer/jtcat-popout.html');
  const at = html.indexOf('<script src="../lib/pwr-scale.js"></script>');
  assert.ok(at > 0 && at < html.indexOf('<script src="jtcat-popout.js"></script>'));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
