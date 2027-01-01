#!/usr/bin/env node
'use strict';
// The JTCAT window's TX button shows the engine's TX state, not a guess from
// the QSO (#1320): a QSO under way read "TX On" after the operator turned TX
// off, and a finished one "TX Off" while TX was still enabled. The real engine
// and manager, and the real button logic (lib/jtcat-tx-state.js).
const assert = require('assert');
const { JtcatManager } = require('../lib/jtcat-manager');
const JtcatTxState = require('../lib/jtcat-tx-state');
const RemoteBridge = require('../lib/remote-bridge');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}

// A shack and its window: every change of an engine's TX goes to the button.
function station() {
  const s = { shown: false };
  const manager = new JtcatManager();
  s.button = JtcatTxState.button((on) => { s.shown = on; });
  manager.on('tx-enabled', () => s.button.real(!!manager.engine._txEnabled)); // main.js reads the engine of the moment too
  s.engine = manager.startSlice({ sliceId: 'default', mode: 'FT8' });
  s.manager = manager;
  return s;
}
const all = [];
const make = () => { const s = station(); all.push(s); return s; };

test('TX off in the middle of a QSO stays off on the button, whatever the QSO does next', () => {
  const s = make();
  s.engine._txEnabled = true;
  assert.strictEqual(s.shown, true);
  s.engine._txEnabled = false; // the operator
  for (const phase of ['reply', 'r+report', '73']) {
    s.button.guessFromQso({ phase, call: 'K9XYZ' });
    assert.strictEqual(s.shown, false, phase);
  }
});

test('TX still enabled after a QSO or an error message: the button says so', () => {
  const s = make();
  s.engine._txEnabled = true;
  for (const q of [{ phase: 'done' }, { phase: 'error', error: 'x' }, { phase: 'idle' }, null]) {
    s.button.guessFromQso(q);
    assert.strictEqual(s.shown, true);
  }
  s.button.guess(false); // Run ended
  assert.strictEqual(s.shown, true);
  s.engine._txEnabled = false;
  assert.strictEqual(s.shown, false, 'and follows the engine off, with no QSO message at all');
});

test('the engine still works through the watched property, and only a change is told', () => {
  const s = make();
  let told = 0;
  s.manager.on('tx-enabled', () => told++);
  s.engine._txEnabled = true; s.engine._txEnabled = true; s.engine._txEnabled = false;
  assert.strictEqual(told, 2);
  assert.strictEqual(s.engine._txEnabled, false);
  assert.strictEqual(s.engine.tryImmediateTx(), false, 'TX off: nothing goes out');
});

test('another mode family builds a new engine: the button does not keep the old one\'s TX On', () => {
  for (const mode of ['JTTY', 'PSK31', 'FT8']) {
    const s = make();
    s.engine._txEnabled = true;
    assert.strictEqual(s.shown, true);
    const fresh = s.manager.startSlice({ sliceId: 'default', mode });
    assert.strictEqual(!!fresh._txEnabled, false);
    assert.strictEqual(s.shown, false, mode);
  }
});

test('driving another shack: its QSO messages move the button, as before', () => {
  let shown = null;
  const b = JtcatTxState.button((on) => { shown = on; });
  b.real(false); // this PC, before it connected
  const apply = (msg) => {
    for (const [ch, d] of RemoteBridge.IN['jtcat-qso-state'](msg)) {
      if (ch === 'jtcat-tx-on') b.real(d.on);
      if (ch === 'jtcat-qso-state') b.guessFromQso(d);
    }
  };
  apply({ type: 'jtcat-qso-state', phase: 'reply', call: 'K9XYZ' });
  assert.strictEqual(shown, true);
  apply({ type: 'jtcat-qso-state', phase: 'done', call: 'K9XYZ' });
  assert.strictEqual(shown, false);
});

for (const s of all) s.manager.stopAll();
console.log(`\nJTCAT TX state: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
