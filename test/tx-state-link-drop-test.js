#!/usr/bin/env node
'use strict';
/**
 * The radio link drops while POTACAT is keyed, and comes back.
 *
 * RigController sends receive on every connect, but used to keep its own
 * "transmitting" and "PTT commanded" flags from before the drop; a release
 * asked for while the link was down returns early and changed nothing. So the
 * app went on showing transmit after the link was back, until a PTT report
 * said otherwise. A radio that reports none kept it until the next key-up.
 *
 * Now: the drop ends "transmitting" (and says so with a 'ptt' event), the
 * release stays owed while the link is down (closing POTACAT warns about it),
 * and the reconnect, which sends receive, clears both.
 *
 * Fake transport, real controller and codec. No radio.
 *
 * Run: node test/tx-state-link-drop-test.js
 */
const assert = require('assert');
const path = require('path');
const { EventEmitter } = require('events');
const { RigController } = require('../lib/rig-controller');
const { KenwoodCodec } = require('../lib/codecs/kenwood-codec');
const { getModel } = require('../lib/rig-models');
const { readFileOnly } = require('./_src');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}

/** A controller on a fake link. `rig.sent` is every CAT line written; `rig.ptt` every 'ptt' event. */
function link(modelName = 'FT-710') {
  const transport = new EventEmitter();
  transport.connect = () => {};
  transport.disconnect = () => {};
  const sent = [];
  transport.write = (d) => { sent.push(String(d)); return true; };
  transport._target = { path: 'COM-TEST', baudRate: 38400 };
  const model = getModel(modelName, null);
  const codec = new KenwoodCodec(model, (d) => transport.write(d));
  const rig = new RigController(model, transport, codec);
  const ptt = [];
  rig.on('ptt', (on) => ptt.push(on));
  rig.on('error', () => {});
  const up = () => transport.emit('connect');
  const down = () => transport.emit('close');
  const end = () => { rig._stopPolling(); for (const t of rig._pendingTimers || []) clearTimeout(t); };
  return { rig, transport, codec, sent, ptt, up, down, end };
}
const RX = 'TX0;', TX = 'TX1;';

test('keyed, the link drops: "transmitting" ends at once and is announced; the release stays owed', () => {
  const l = link();
  l.up();
  l.rig.setTransmit(true);
  assert.deepStrictEqual([l.rig._transmitting, l.rig._pttCommanded], [true, true]);
  l.down();
  assert.strictEqual(l.rig._transmitting, false, 'not shown as transmitting on a dead link');
  assert.deepStrictEqual(l.ptt, [false], "one 'ptt' false, so the meters rest and the windows follow");
  assert.strictEqual(l.rig._pttCommanded, true, 'the release could not be sent: still owed');
  l.end();
});

test('a release asked for while the link is down changes nothing, and the reconnect settles it', () => {
  const l = link();
  l.up();
  l.rig.setTransmit(true);
  l.down();
  const before = l.sent.length;
  l.rig.setTransmit(false);
  assert.strictEqual(l.sent.length, before, 'nothing can be written');
  assert.strictEqual(l.rig._pttCommanded, true, 'still owed');
  l.up();
  assert.ok(l.sent.slice(before).includes(RX), 'the reconnect sends receive');
  assert.deepStrictEqual([l.rig._transmitting, l.rig._pttCommanded], [false, false], 'and the state follows it');
  assert.ok(l.rig._pttReleasedAt > 0, 'counted as POTACAT\'s own release (the report in flight is ours)');
  l.end();
});

test('keyed, the link drops and comes back with no release asked: not transmitting, nothing owed', () => {
  const l = link();
  l.up();
  l.rig.setTransmit(true);
  l.down();
  l.up();
  assert.deepStrictEqual([l.rig._transmitting, l.rig._pttCommanded], [false, false]);
  assert.strictEqual(l.sent.filter((s) => s === TX).length, 1, 'never keyed again by the reconnect');
  assert.deepStrictEqual(l.ptt, [false], 'announced once');
  l.end();
});

test('with the state cleared, the no-reply watchdog runs again after a reconnect', () => {
  const l = link();
  l.up();
  l.rig.setTransmit(true);
  l.down();
  l.up();
  // The watchdog stands down while _transmitting is set: a stale flag kept it off for good.
  l.rig._lastReadOkMs = Date.now() - RigController.POLL_STALE_MS - 1000;
  l.rig._checkPollStaleness();
  assert.strictEqual(l.rig._linkStale, true);
  l.end();
});

test('a radio still keyed after the reconnect says so on its next report, IF report included', () => {
  const l = link('TS-590S/SG');
  l.up();
  // The radio reports transmit by its IF frame (P8 = 1), then the link drops.
  // IF: 11 digits of frequency, P8 (transmit) at index 28, 38 characters with the ';'.
  const ifFrame = (tx) => 'IF' + '00014074000' + '     +00000000 ' + (tx ? '1' : '0') + '20000000' + ';';
  assert.strictEqual(ifFrame(true).length, 38);
  assert.strictEqual(ifFrame(true).charAt(28), '1');
  l.transport.emit('data', Buffer.from(ifFrame(true)));
  assert.strictEqual(l.rig._transmitting, true);
  l.down(); l.up();
  assert.strictEqual(l.rig._transmitting, false);
  l.transport.emit('data', Buffer.from(ifFrame(true)));
  assert.strictEqual(l.rig._transmitting, true, 'the same report as before the drop is news after it');
  l.transport.emit('data', Buffer.from(ifFrame(false)));
  assert.strictEqual(l.rig._transmitting, false);
  l.end();
});

test('a receive report after the reconnect adds no event: a CW message sent then keeps its transmit hold', () => {
  const l = link('TS-590S/SG');
  const ifRx = 'IF' + '00014074000' + '     +00000000 ' + '0' + '20000000' + ';';
  l.up();
  l.transport.emit('data', Buffer.from(ifRx));
  l.down(); l.up();
  l.ptt.length = 0;
  l.rig.noteTransmitting(3000, { queue: true }); // the radio is sending its own text buffer
  assert.strictEqual(l.rig._transmitting, true);
  l.transport.emit('data', Buffer.from(ifRx)); // a report from before the radio started keying
  assert.strictEqual(l.rig._transmitting, true, 'the hold is not ended by a report that is not news');
  assert.deepStrictEqual(l.ptt, [true]);
  l.rig._cancelCwHold();
  l.end();
});

test('not keyed: a drop and a reconnect announce nothing and change nothing', () => {
  const l = link();
  l.up(); l.down(); l.up();
  assert.deepStrictEqual(l.ptt, []);
  assert.deepStrictEqual([l.rig._transmitting, l.rig._pttCommanded], [false, false]);
  assert.ok(!l.rig._pttReleasedAt, 'no release of ours to record');
  l.end();
});

test('a normal key-down and key-up on a live link are unchanged', () => {
  const l = link();
  l.up();
  const from = l.sent.length;
  l.rig.setTransmit(true); l.rig.setTransmit(false);
  assert.deepStrictEqual(l.sent.slice(from).filter((s) => s === TX || s === RX), [TX, RX]);
  assert.deepStrictEqual([l.rig._transmitting, l.rig._pttCommanded], [false, false]);
  l.end();
});

test('closing POTACAT still counts a release owed on a dead link', () => {
  const src = readFileOnly(path.join(__dirname, '..', 'main', 'tx-at-quit.js'));
  assert.ok(/else if \(cat && cat\._pttCommanded\) out\.push\('the radio link'\);/.test(src));
});

console.log(`\nTX state after a link drop: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
