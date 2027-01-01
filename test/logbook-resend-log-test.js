'use strict';
const { readSrc } = require('./_src');
// #1232: "Resend to Logbook" writes each QSO it sends to the session log.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const R = require('../lib/logbook-resend-log');

test('the resend lines name the logger, the call and the result', () => {
  assert.strictEqual(R.resendStartLine({ type: 'log4om', total: 2 }), '[Logbook] Resend to log4om: 2 QSOs');
  assert.strictEqual(R.resendStartLine({ type: 'log4om', total: 1 }), '[Logbook] Resend to log4om: 1 QSO');
  assert.strictEqual(R.resendQsoLine({ type: 'log4om', index: 1, total: 2, call: 'k1abc' }), '[Logbook] Resend 1/2 to log4om: K1ABC sent');
  assert.strictEqual(R.resendQsoLine({ type: 'log4om', index: 2, total: 2, call: 'W2XYZ', error: 'EHOSTUNREACH' }),
    '[Logbook] Resend 2/2 to log4om: W2XYZ FAILED: EHOSTUNREACH');
  assert.strictEqual(R.resendDoneLine({ type: 'log4om', sent: 1, total: 2 }), '[Logbook] Resend to log4om done: sent 1 of 2');
});

test('the resend handler logs the start, each QSO and the total', () => {
  const src = readSrc(path.join(__dirname, '..', 'main.js'));
  // #155: the Logbook's Send > Resend to your logger.
  const i = src.indexOf('async function resendQsosToLogbook(');
  assert.ok(i > 0);
  const body = src.slice(i, src.indexOf('\n  }\n', i));
  assert.match(body, /sendCatLog\(LogbookResendLog\.resendStartLine/);
  assert.match(body, /sendCatLog\(LogbookResendLog\.resendQsoLine\(\{ type, index, total, call \}\)\)/);
  assert.match(body, /error: err\.message/);
  assert.match(body, /sendCatLog\(LogbookResendLog\.resendDoneLine/);
});
