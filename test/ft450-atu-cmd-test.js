#!/usr/bin/env node
'use strict';
/**
 * FT-450 / FT-450D ATU tune (#1365). Yaesu's FT-450D CAT Operation Reference
 * Book (1710-B, p. 4, AC) defines AC P1 P2 P3 with P1 and P2 fixed at 0 and
 * P3 = 0 off / 1 on / 2 tuning start. The row sent AC011;, which the book does
 * not define, so the ATU button did nothing. Same fault as the FT-2000 (#990).
 *
 * Run: node test/ft450-atu-cmd-test.js
 */
const assert = require('assert');
const { RIG_MODELS } = require('../lib/rig-models');
const { KenwoodCodec } = require('../lib/codecs/kenwood-codec');
const { RigctldCodec } = require('../lib/codecs/rigctld-codec');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
function sent(Codec, run) {
  const out = [];
  run(new Codec(RIG_MODELS['FT-450'], (d) => out.push(String(d))));
  return out;
}

test('USB/serial: a tune writes exactly AC002;', () => {
  assert.deepStrictEqual(sent(KenwoodCodec, (c) => c.startTune()), ['AC002;']);
});
test('rigctld: a tune passes AC002; through', () => {
  assert.deepStrictEqual(sent(RigctldCodec, (c) => c.startTune()).map((s) => s.trim()), ['w AC002;']);
});
test('tuner on and off are the book\'s AC001; and AC000;', () => {
  assert.deepStrictEqual(sent(KenwoodCodec, (c) => { c.setAtuEnabled(true); c.setAtuEnabled(false); }), ['AC001;', 'AC000;']);
});
test('the 8-digit FA and the power limit are untouched', () => {
  assert.strictEqual(RIG_MODELS['FT-450'].commands.setFreq, 'FA{freq:pad8};');
  assert.strictEqual(RIG_MODELS['FT-450'].maxPower, 100);
});

console.log(`\nFT-450 ATU: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
