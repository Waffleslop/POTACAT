#!/usr/bin/env node
'use strict';
/**
 * Once POTACAT has begun closing with a radio keyed (lib/tx-at-quit.js), no
 * new transmission starts. A voice key-down was already refused then; CW text
 * and a paddle key-down are refused the same way. Key-up always passes, and
 * an empty text (which sends nothing) is not held up.
 *
 * sendCwTextToRadio and the paddle router are run as they stand in main.js,
 * with the real "closing" state and stand-ins for the radio.
 *
 * Run: node test/cw-closing-test.js
 */
const assert = require('assert');
const path = require('path');
const vm = require('vm');
const { readSrc } = require('./_src');
const { createTxAtQuit } = require('../lib/tx-at-quit');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}

const MAIN = readSrc(path.join(__dirname, '..', 'main.js'));
function fnBody(header) {
  const i = MAIN.indexOf('\n' + header);
  assert.ok(i >= 0, 'missing: ' + header);
  let depth = 0;
  for (let k = MAIN.indexOf(') {', i) + 2; k < MAIN.length; k++) {
    if (MAIN[k] === '{') depth++;
    else if (MAIN[k] === '}') { depth--; if (depth === 0) return MAIN.slice(i + 1, k + 1); }
  }
  throw new Error('unbalanced: ' + header);
}

/** The real closing state: `closing` true puts it where a close with the radio keyed puts it. */
function quitState(closing) {
  const q = createTxAtQuit({ release: () => true, unconfirmed: () => ['the radio link'], log: () => {} });
  if (closing) assert.strictEqual(q.hold(() => {}), true, 'the close is held while the radio is let go');
  assert.strictEqual(q.closing, !!closing);
  return q;
}

function cwTextSandbox(closing) {
  const sent = [];
  const ctx = {
    sent, txAtQuit: quitState(closing), Date,
    ownTxPrivilegeRefused: () => false, cwRefusedBySwr: () => false,
    expandCwGreeting: (t) => t, idleKeyDown: { beforeKey: () => { sent.push('idle ended'); } },
    _sendCwTextToRadioImpl: (text) => { sent.push(text); },
    sendCatLog: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext('let _lastCwKeyMs = 0;\n' + fnBody('function sendCwTextToRadio(') + '\nthis.send = sendCwTextToRadio; this.lastKey = () => _lastCwKeyMs;', ctx);
  return ctx;
}

test('CW text is sent when POTACAT is not closing', () => {
  const s = cwTextSandbox(false);
  s.send('CQ TEST');
  assert.deepStrictEqual(s.sent, ['idle ended', 'CQ TEST']);
});

test('CW text is refused once POTACAT has begun closing: nothing reaches a keyer or the radio', () => {
  const s = cwTextSandbox(true);
  s.send('CQ TEST');
  assert.deepStrictEqual(s.sent, []);
  assert.strictEqual(s.lastKey(), 0, 'not counted as a transmission');
});

const PAST_THE_GATES = 'past the gates';
function paddleSandbox(closing) {
  const seen = [];
  const ctx = {
    seen, txAtQuit: quitState(closing),
    passTxAllowed: () => true, cwRefusedBySwr: () => false,
    cat: { noteTransmitting: () => { seen.push('radio told a key-down is coming'); } },
    // The first thing the router does for every edge it lets through.
    _cwOwnKeyFor: () => { seen.push(PAST_THE_GATES); throw new Error(PAST_THE_GATES); },
  };
  vm.createContext(ctx);
  vm.runInContext('let paddleKeyRig = null;\n' + fnBody('function buildPaddleKeyRig(') + '\nthis.key = buildPaddleKeyRig();', ctx);
  ctx.edge = (down) => { try { ctx.key({ down }); } catch (e) { if (e.message !== PAST_THE_GATES) throw e; } return seen; };
  return ctx;
}

test('a paddle key-down keys when POTACAT is not closing', () => {
  assert.deepStrictEqual(paddleSandbox(false).edge(true), ['radio told a key-down is coming', PAST_THE_GATES]);
});

test('a paddle key-down is refused once POTACAT has begun closing', () => {
  assert.deepStrictEqual(paddleSandbox(true).edge(true), []);
});

test('a paddle key-up always passes, closing or not', () => {
  assert.deepStrictEqual(paddleSandbox(true).edge(false), [PAST_THE_GATES]);
  assert.deepStrictEqual(paddleSandbox(false).edge(false), [PAST_THE_GATES]);
});

test('the three key-down routes ask the same closing state', () => {
  assert.ok(/if \(state && txAtQuit\.closing\) return false;/.test(fnBody('function handleRemotePtt(')), 'voice PTT');
  assert.ok(/if \(text && txAtQuit\.closing\) return;/.test(fnBody('function sendCwTextToRadio(')), 'CW text');
  assert.ok(/if \(down && txAtQuit\.closing\) return;/.test(fnBody('function buildPaddleKeyRig(')), 'the paddle');
  const body = fnBody('function sendCwTextToRadio(');
  assert.ok(body.indexOf('txAtQuit.closing') < body.indexOf('_sendCwTextToRadioImpl('), 'asked before any backend');
});

console.log(`\nCW while closing: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
