#!/usr/bin/env node
'use strict';
/**
 * TS-590S/SG TX meters (#1308). Kenwood's PC Command Reference for the
 * TS-590S/TS-590SG (B5A-0316-00, p. 24, RM): `RM P1;` SETS the meter function
 * (1 SWR, 2 COMP, 3 ALC); the read is a bare `RM;`, answered with all three,
 * `RM P1 P2P2P2P2;` each. POTACAT asked with RM1; and RM3; every 2 s of TX,
 * which switched the radio's meter to SWR and back to ALC, and the radio beeped
 * each time (K8AZA, TS-590SG). Other Kenwood rows keep their own RM form until
 * their own guide is checked.
 *
 * Run: node test/ts590-meter-read-test.js
 */
const assert = require('assert');
const { RIG_MODELS } = require('../lib/rig-models');
const { KenwoodCodec } = require('../lib/codecs/kenwood-codec');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
function codecFor(model) {
  const out = [];
  const c = new KenwoodCodec(RIG_MODELS[model], (d) => out.push(String(d)));
  return { c, out };
}

test('TS-590S/SG: the SWR + ALC poll writes one RM; and never RM1;, RM2; or RM3;', () => {
  const { c, out } = codecFor('TS-590S/SG');
  c.getSwr();
  c.getAlc();
  assert.deepStrictEqual(out, ['RM;']);
  for (const w of out) assert.ok(!/^RM[0-9]/.test(w), w + ' is a meter SET on the TS-590');
});

test('TS-590S/SG: the answer to RM; gives SWR from RM1 and ALC from RM3, COMP ignored', () => {
  const { c } = codecFor('TS-590S/SG');
  const swr = [], alc = [];
  c.on('swr', (v) => swr.push(v));
  c.on('alc', (v) => alc.push(v));
  c.onData(Buffer.from('RM10005;RM20000;RM30012;'));
  assert.strictEqual(swr.length, 1, 'one SWR reading');
  assert.strictEqual(alc.length, 1, 'one ALC reading');
  // Kenwood meters are 0-30 dots (p. 24): SWR wire = raw * 120 / 30, ALC wire = raw * 255 / 30.
  assert.strictEqual(swr[0], 20);
  assert.strictEqual(alc[0], 102);
});

test('other Kenwood rows are unchanged by this fix (TS-480 still RM1; RM3;)', () => {
  const { c, out } = codecFor('TS-480');
  c.getSwr();
  c.getAlc();
  assert.deepStrictEqual(out, ['RM1;', 'RM3;']);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
