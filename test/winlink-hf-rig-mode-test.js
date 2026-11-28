// Winlink HF (ARDOP, VARA) on a radio whose data mode sends one tone at a
// time: the QMX's Digi mode. QRP Labs' QMX manual (firmware 1_04_003, p. 3 and
// p. 88) says multi-tone modes go out in USB, so a Winlink HF session tunes
// USB there and its key-down never swaps the radio to DATA (wb9qdl, 2026-11-28:
// a short carrier and a flashing E in Digi mode).
// Run: node test/winlink-hf-rig-mode-test.js
'use strict';
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const W = require('../lib/winlink-modes');
const { getModel } = require('../lib/rig-models');
const { resolveSetupNotes } = require('../lib/rig-setup-notes');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

console.log('winlink-hf-rig-mode: the rule');
test('the QMX runs Winlink HF in USB', () => {
  const qmx = getModel('QMX');
  assert.strictEqual(qmx.multiToneMode, 'USB');
  assert.strictEqual(W.hfRigMode(qmx), 'USB');
  assert.strictEqual(W.hfKeysInVoiceMode(qmx), true);
});
test('every other radio, and no model, keeps the data mode', () => {
  for (const name of ['FT-891', 'IC-7300', 'TS-590SG', 'K3', 'QDX']) {
    const m = getModel(name);
    if (!m) continue;
    assert.strictEqual(W.hfRigMode(m), 'DIGU', name);
    assert.strictEqual(W.hfKeysInVoiceMode(m), false, name);
  }
  assert.strictEqual(W.hfRigMode(null), 'DIGU');
  assert.strictEqual(W.hfRigMode({}), 'DIGU');
});
test('only the QMX carries multiToneMode today', () => {
  const { RIG_MODELS } = require('../lib/rig-models');
  const withIt = Object.keys(RIG_MODELS).filter((k) => RIG_MODELS[k].multiToneMode);
  assert.deepStrictEqual(withIt, ['QMX']);
});

console.log('winlink-hf-rig-mode: wiring');
const main = readSrc(path.join(__dirname, '..', 'main.js'));
test('both HF tunes (gateway pick and session) ask winlinkHfRigMode(), not DIGU', () => {
  assert.ok(main.includes(": winlinkHfRigMode(), undefined, { origin: 'Winlink gateway pick', purpose: 'winlink' });"), 'gateway pick');
  assert.ok(main.includes(": winlinkHfRigMode(), undefined, { origin: 'Winlink session', purpose: 'winlink' });"), 'session');
  assert.ok(!/\? 'FM'\) : 'DIGU', undefined, \{ origin: 'Winlink/.test(main), 'no hard DIGU left on a Winlink tune');
});
test('the Winlink key-down stays in USB on such a radio (no DATA swap)', () => {
  assert.ok(/!WinlinkModes\.isFmMode\(winlinkState\.session\.mode\) && WinlinkModes\.hfKeysInVoiceMode\(getActiveRigModel\(\)\)\s*\? \{ forceDataMode: false, noDataSwap: true \}/.test(main));
});

console.log('winlink-hf-rig-mode: the setup note');
test('a QMX shows the note, with the manual cited', () => {
  const list = resolveSetupNotes({ model: 'QMX', modelInfo: getModel('QMX'), radioType: 'serialcat' });
  const n = list.find((x) => x.id === 'qmx-winlink-usb');
  assert.ok(n, 'note present');
  assert.ok(n.steps.join(' ').includes('SSB menu, Input to USB or Auto'));
  assert.ok(/QMX operating manual, firmware 1_04_003/.test(n.source) && / p\. 88/.test(n.source));
  const other = resolveSetupNotes({ model: 'FT-891', modelInfo: getModel('FT-891'), radioType: 'serialcat' });
  assert.ok(!other.some((x) => x.id === 'qmx-winlink-usb'), 'not on other radios');
});

console.log(`\nwinlink-hf-rig-mode: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
