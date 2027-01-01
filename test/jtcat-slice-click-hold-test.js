#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// #1570: several slices on a Flex, "Stay on my own audio frequency" on. A click
// on a slice's waterfall moved the red TX mark but not the transmitter: the
// click was not marked as the operator's own, so the hold ignored it. The
// pop-out's own click code and main's own message handler are run here against
// a real engine.
const assert = require('assert');
const path = require('path');
const vm = require('vm');
const { Ft8Engine } = require('../lib/ft8-engine');

const root = path.join(__dirname, '..');
const pop = readSrc(path.join(root, 'renderer', 'jtcat-popout.js'));
const pre = readSrc(path.join(root, 'preload-jtcat-popout.js'));
const main = readSrc(path.join(root, 'main.js'));
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
function cut(text, from, to) {
  const a = text.indexOf(from);
  assert.ok(a >= 0, 'not found: ' + from);
  const b = text.indexOf(to, a);
  assert.ok(b > a, 'not found: ' + to);
  return text.slice(a, b + to.length);
}

// One slice waterfall, 600 px wide, wired to the engine as the app wires it.
function clickSliceAt(engine, x) {
  const handlers = {};
  const remembered = [];
  const mainCtx = {
    jtcatManager: { txEngine: engine }, ft8Engine: null,
    rememberJtcatTxFreq: (e) => remembered.push(e._txFreq),
    ipcMain: { on: (ch, fn) => { handlers[ch] = fn; } },
  };
  vm.runInNewContext(cut(main, "ipcMain.on('jtcat-set-tx-freq'", '\n  });'), mainCtx);
  const preLine = /jtcatSetTxFreq: (\(hz, operator\) => ipcRenderer\.send\('jtcat-set-tx-freq', hz, !!operator\))/.exec(pre);
  assert.ok(preLine, 'the preload passes the operator mark on');
  const jtcatSetTxFreq = vm.runInNewContext(preLine[1], { ipcRenderer: { send: (ch, ...a) => handlers[ch]({}, ...a) } });

  let click = null;
  const canvas = { addEventListener: (t, fn) => { if (t === 'click') click = fn; }, getBoundingClientRect: () => ({ left: 0, width: 600 }) };
  const txLine = { style: {} }, txHz = { style: {} };
  vm.runInNewContext(cut(pop, '(function(sliceId, canvasEl, txLineEl, txHzEl) {', '})(cfg.sliceId, canvas, txLine, txHz);'), {
    cfg: { sliceId: 'slice-a' }, canvas, txLine, txHz, jtcatManager: null,
    window: { api: { jtcatSetTxFreq, saveSettings() {} } },
  });
  click({ clientX: x });
  return { mark: txHz.textContent, remembered };
}

test('hold on: the click moves the mark and the transmitter to the same place', () => {
  const eng = new Ft8Engine();
  eng.setTxFreq(1500);
  eng.setHoldTxFreq(true);
  const r = clickSliceAt(eng, 400);
  assert.strictEqual(r.mark, 2000);
  assert.strictEqual(eng._txFreq, 2000, 'the transmitter');
});
test('hold on: the new place is the one held afterwards', () => {
  const eng = new Ft8Engine();
  eng.setHoldTxFreq(true);
  const r = clickSliceAt(eng, 400);
  eng.setTxFreq(900); // what answering a station does
  assert.strictEqual(eng._txFreq, 2000);
  assert.deepStrictEqual(r.remembered, [2000], 'kept for the next start, as from the single waterfall');
});
test('hold off: as before, both move', () => {
  const eng = new Ft8Engine();
  const r = clickSliceAt(eng, 200);
  assert.strictEqual(r.mark, 1000);
  assert.strictEqual(eng._txFreq, 1000);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
