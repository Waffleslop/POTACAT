#!/usr/bin/env node
'use strict';
// Idle receive's JTCAT window, switched to FT8 by the operator, is theirs:
// their first transmit must not end idle and close the window mid-TX (K3SBP
// 2026-12-15: WSPR window switched to FT8, the reply to RA6MQ cancelled 0.13 s
// in, "[Auto-RX] WSPR receive stopped" then "Engine stopped").
// Run: node test/idle-jtcat-adopt-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const { operatorTakesWindow } = require('../lib/idle-jtcat-adopt');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}

test('the reporter\'s case: idle WSPR, the operator picks FT8 -> the window is theirs', () => {
  assert.strictEqual(operatorTakesWindow({ idleActive: true, idleMode: 'WSPR', mode: 'FT8' }), true);
  assert.strictEqual(operatorTakesWindow({ idleActive: true, idleMode: 'PSK31', mode: 'FT4' }), true);
  assert.strictEqual(operatorTakesWindow({ idleActive: true, idleMode: 'JTTY', mode: 'WSPR' }), true);
});

test('idle putting its own mode into the window is not the operator', () => {
  assert.strictEqual(operatorTakesWindow({ idleActive: true, idleMode: 'JTTY', mode: 'JTTY' }), false);
  assert.strictEqual(operatorTakesWindow({ idleActive: true, idleMode: 'WSPR', mode: 'wspr' }), false);
});

test('no idle session, POTACAT\'s own hand-back, or no mode: nothing to take', () => {
  assert.strictEqual(operatorTakesWindow({ idleActive: false, idleMode: 'WSPR', mode: 'FT8' }), false);
  assert.strictEqual(operatorTakesWindow({ idleActive: true, idleMode: 'WSPR', mode: 'FT8', internal: { handBack: true } }), false);
  assert.strictEqual(operatorTakesWindow({ idleActive: true, idleMode: 'WSPR', mode: '' }), false);
  assert.strictEqual(operatorTakesWindow(null), false);
});

// A model of the idle JTCAT teardown in main.js cancelAutoSstv: it closes the
// window only when idle opened it, and hands the mode back only when one is
// saved. With the adoption, neither happens.
function teardown(state) {
  const acts = [];
  if (state.openedPopout) acts.push('close window');
  else if (state.prevMode && state.engineMode !== state.prevMode) acts.push('switch mode to ' + state.prevMode);
  return acts;
}
function adopt(state, mode) {
  if (operatorTakesWindow({ idleActive: true, idleMode: state.idleMode, mode })) {
    state.openedPopout = false;
    state.prevMode = null;
  }
}

test('before the fix the first transmit closed the window; after it the window stays and keeps FT8', () => {
  const before = { idleMode: 'WSPR', openedPopout: true, prevMode: 'FT8', engineMode: 'FT8' };
  assert.deepStrictEqual(teardown(before), ['close window'], 'the bug: the teardown closes the operator\'s FT8 window');
  const after = { idleMode: 'WSPR', openedPopout: true, prevMode: 'FT4', engineMode: 'WSPR' };
  adopt(after, 'FT8');
  assert.deepStrictEqual(teardown(after), [], 'no close, and no switch back over the operator\'s pick');
});

const main = readSrc(path.join(__dirname, '..', 'main.js'));
test('main.js: the mode change adopts the window first, then changes the mode', () => {
  const i = main.indexOf("ipcMain.on('jtcat-set-mode'");
  const h = main.slice(i, main.indexOf('\n  });', i));
  const a = h.indexOf('IdleJtcatAdopt.operatorTakesWindow({ idleActive: autoIdleJtcatActive, idleMode: autoIdleRxLabel, mode, internal })');
  assert.ok(a > 0, 'the rule is asked');
  const body = h.slice(a);
  assert.ok(/autoIdleJtcatOpenedPopout = false;/.test(body));
  assert.ok(/autoIdlePrevJtcatMode = null;/.test(body));
  assert.ok(/markUserActive\(\{ operatorTook: /.test(body), 'idle ends as an operator take: the radio stays');
  assert.ok(a < h.indexOf('startJtcat(mode)') && a < h.indexOf('jtcatOperatorModeChange(mode'), 'before the mode changes');
});

test('main.js: the teardown still closes only a window idle opened, and hands back only a saved mode', () => {
  const i = main.indexOf('  if (autoIdleJtcatActive) {\n    // WSPR/PSK31-on-idle teardown');
  assert.ok(i > 0);
  const t = main.slice(i, i + 2000);
  assert.ok(/if \(autoIdleJtcatOpenedPopout && jtcatPopoutWin && !jtcatPopoutWin\.isDestroyed\(\)\) \{\s*try \{ jtcatPopoutWin\.close\(\); \}/.test(t));
  assert.ok(/\} else if \(restoreMode && jtcatPopoutWin/.test(t));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
