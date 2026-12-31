#!/usr/bin/env node
'use strict';
// #2132: an over that is refused on a K4's network link sends the radio nothing
// at all: no RX; now, and none queued for link-up. An RX; would cut an operator
// transmitting at the radio. main.js's own functions, the real CAT client, the
// real hold and the real over; only the socket is a list.
// Run: node test/k4-refused-over-test.js
const { respawn, makeMain } = require('./_tx-main');
respawn(__filename);
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CatClient } = require('../lib/cat');
const { createK4TxHold } = require('../lib/k4-tx-hold');
const K4Over = require('../lib/k4-over');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k4-refused-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const TONE = Float32Array.from({ length: 12000 }, (_, i) => 0.5 * Math.sin(i));

function shack({ connected = true, encoder = { encode: () => Buffer.from([1]) }, gain = 1 } = {}) {
  const wire = [], said = [];
  const cat = new CatClient();
  const target = { type: 'k4-network', host: 'k4' };
  cat.connected = connected;
  cat.transport = { write: (d) => { cat.k4TxHold.sending('k4', String(d)); wire.push(String(d)); return true; } };
  const ft8Engine = { _lastTxPeriodKey: '', _txActive: true };
  const main = makeMain({
    trace: { add() {}, problems: [] }, rig: cat, catTarget: target,
    set: {
      ft8Engine, K4Over, _jtcatDirectTxGainLevel: gain,
      k4JtcatOver: K4Over.createK4Over({ link: () => (cat.connected ? cat : null), encoder: () => encoder, log() {}, name: 't' }),
      jtcatNetworkTxStartDelayMs: () => 500, jtcatPeriodUtc: () => 'this period', k4JtcatSay: (t) => said.push(t),
      jtcatRefuseTx: () => main.jtcatUnkeyAtTxEnd(), // the engine's tx-end
    },
  });
  cat.k4TxHold = createK4TxHold({ file: path.join(dir, `${++n}.json`), overInHand: main._isEffectivelyTransmitting });
  test.after(() => main.handleRemotePtt(false)); // the transmit limit's timer ends with the release
  /** tx-start: prepare, and key only when that is ok. */
  const slot = () => {
    cat.k4TxHold.overStarts(main.scope._remoteTxState);
    const over = main.k4JtcatPrepare({ samples: TONE }, 'FT8');
    if (over.ok) main.handleRemotePtt(true, { audio: true, emission: 'DATA', txKind: 'ft8' });
    return over;
  };
  return { main, cat, wire, said, slot, ft8Engine };
}

for (const [what, o] of [
  ['the encoder did not load', { encoder: null }],
  ['the encoder fails', { encoder: { encode() { throw new Error('boom'); } } }],
  ['zero gain', { gain: 0 }],
  ['the link is down', { connected: false }],
]) {
  test(`refused, ${what}: nothing sent, nothing queued, said, and counted as a try`, () => {
    const s = shack(o);
    for (let i = 0; i < 3; i++) assert.strictEqual(s.slot().ok, false);
    assert.deepStrictEqual(s.wire, []);
    assert.strictEqual(s.main.scope._pttReleasePending, false);
    assert.strictEqual(s.main.scope._remoteTxState, false);
    assert.strictEqual(s.said.length, 3);
    assert.strictEqual(s.ft8Engine._lastTxPeriodKey, 'this period');
  });
}

test('a good over is keyed and released as before', () => {
  const s = shack();
  assert.strictEqual(s.slot().ok, true);
  s.main.jtcatUnkeyAtTxEnd();
  assert.deepStrictEqual(s.wire, ['TX;', 'RX;']);
  assert.strictEqual(s.main.scope._remoteTxState, false);
});

test('a refused slot leaves a PTT the operator holds in POTACAT alone', () => {
  const s = shack({ gain: 0 });
  s.main.handleRemotePtt(true, { audio: false });
  s.slot();
  assert.deepStrictEqual(s.wire, ['TX;']);
  assert.strictEqual(s.main.scope._remoteTxState, true);
});

test('the link drops during an over: the release is still owed at link-up', () => {
  const s = shack();
  s.slot();
  s.cat.connected = false;
  s.main.jtcatUnkeyAtTxEnd();
  assert.strictEqual(s.main.scope._pttReleasePending, true);
});

test('a release with the link down, for a K4 POTACAT never keyed: nothing is queued for link-up', () => {
  const s = shack({ connected: false });
  s.main.handleRemotePtt(false);
  assert.strictEqual(s.main.scope._pttReleasePending, false);
});

test('a key-down refused at the link (a Guest Pass): no RX; either', () => {
  const s = shack();
  let asked = 0; // allowed when the dispatcher asks, ended by the time the link asks
  s.main.scope.passEnforcement = { getState: () => 'active', interceptCatCommand: () => ({ allowed: ++asked === 1, reason: 'x', userVisible: 'x' }) };
  assert.strictEqual(s.main.handleRemotePtt(true, { audio: true }), false);
  assert.deepStrictEqual(s.wire, []);
  assert.strictEqual(s.main.scope._remoteTxState, false);
});
