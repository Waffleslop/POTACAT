#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// #1429: pressing Send in the JS8 window while a message was going out threw
// away the rest of that message and sent the new one instead. The new message
// now waits; Halt drops everything. The real Js8Engine and main's own
// js8Transmit, with the slot clock replayed by hand; nothing is keyed.
// Run: node test/js8-send-waits-test.js
const assert = require('assert');
const path = require('path');
const vm = require('vm');
const { Js8Engine } = require('../lib/js8-engine');
const js8Addr = { composeDirected: (to, text) => (to ? to + ' ' + text : text) };

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}
const MAIN = readSrc(path.join(__dirname, '..', 'main.js'));
const LONG = 'KN4CRD MSG HELLO FROM POTACAT THIS IS A LONGER MESSAGE';

function station() {
  const eng = new Js8Engine();
  eng.setStation({ call: 'KI7LIK', grid: 'EM00' });
  const events = []; const quiet = []; const log = [];
  eng.emit = (name, data) => { events.push([name, data]); return true; };
  const at = MAIN.indexOf('function js8Transmit(text, to) {');
  const ctx = {
    js8Addr, js8Engine: () => eng, onAirCall: () => 'KI7LIK', passLease: null, radioOwner: 'none', settings: { grid: 'EM00' },
    sendCatLog: (m) => log.push(m), js8AutoPickQuietFreq: () => quiet.push(1), js8Threads: { recordOutgoing: () => ({}) }, js8PushThreads() {}, js8PushStatus() {},
  };
  vm.createContext(ctx);
  const send = vm.runInContext('(' + MAIN.slice(at, MAIN.indexOf('\n}\n', at) + 2) + ')', ctx);
  const s = {
    eng, events, quiet, log, send, air: [],
    // What _slotTick does before it emits tx-start, and the frame's end.
    slot() {
      if (!eng._txEnabled || eng._txActive || !eng._txQueue.length) return false;
      eng._txQueue.shift(); eng._txActive = true; s.air.push(eng._txMessage); return true;
    },
    end() { eng.txComplete(); },
    run() { let n = 0; while (s.slot()) { s.end(); n++; } return n; },
    done: () => events.filter((e) => e[0] === 'js8-tx-done').map((e) => e[1].message),
    halt() { eng._txEnabled = false; eng.setTxMessage(''); eng.txComplete(); },
  };
  return s;
}

test('Send while a message is on the air: the first goes out in full, then the second', () => {
  const s = station();
  const a = s.send(LONG, '');
  assert.ok(a.ok && a.frames >= 3, 'needs a long message');
  s.slot();
  const b = s.send('SNR?', 'KN4CRD');
  assert.ok(b.ok);
  assert.strictEqual(b.waiting, true);
  assert.strictEqual(s.eng.txWaitingCount, 1);
  s.end(); s.run();
  assert.deepStrictEqual(s.air, [...Array(a.frames).fill(LONG), ...Array(b.frames).fill('KN4CRD SNR?')]);
  assert.deepStrictEqual(s.done(), [LONG, 'KN4CRD SNR?']);
  assert.strictEqual(s.eng._txEnabled, false, 'disarmed at the end');
  assert.strictEqual(s.eng.txWaitingCount, 0);
});

test('between two parts of a message it waits too, and several go out in the order sent', () => {
  const s = station();
  s.send(LONG, ''); s.slot(); s.end();
  for (const t of ['SNR?', 'GRID?']) assert.ok(s.send(t, 'KN4CRD').waiting);
  s.run();
  assert.deepStrictEqual(s.done(), [LONG, 'KN4CRD SNR?', 'KN4CRD GRID?']);
});

test('a message that waited is not replaced before its first part', () => {
  const s = station();
  s.send('SNR?', 'KN4CRD'); s.slot();
  s.send('GRID?', 'KN4CRD'); s.end();
  assert.ok(s.send('INFO?', 'KN4CRD').waiting);
  s.run();
  assert.deepStrictEqual(s.done(), ['KN4CRD SNR?', 'KN4CRD GRID?', 'KN4CRD INFO?']);
});

test('nothing on the air yet: Send still replaces the queued message, as before', () => {
  const s = station();
  s.send(LONG, '');
  assert.strictEqual(s.send('SNR?', 'KN4CRD').waiting, false);
  s.run();
  assert.deepStrictEqual(s.done(), ['KN4CRD SNR?']);
});

test('Halt drops the message going out and the ones waiting; nothing follows', () => {
  const s = station();
  s.send(LONG, ''); s.slot();
  s.send('SNR?', 'KN4CRD');
  s.halt();
  assert.strictEqual(s.eng.txWaitingCount, 0);
  assert.strictEqual(s.eng._txEnabled, false);
  assert.strictEqual(s.run(), 0);
  assert.deepStrictEqual(s.done(), []);
});

test('disarmed during the last part (no Halt): the waiting message does not go out', () => {
  const s = station();
  s.send('SNR?', 'KN4CRD'); s.slot();
  s.send('GRID?', 'KN4CRD');
  s.eng._txEnabled = false; s.end();
  assert.strictEqual(s.eng._txEnabled, false);
  assert.strictEqual(s.eng.txWaitingCount, 0);
  assert.strictEqual(s.run(), 0);
});

test('the SWR guard cuts a message partway (disarms, ends the part): nothing waits any more', () => {
  const s = station();
  s.send(LONG, ''); s.slot();
  s.send('SNR?', 'KN4CRD');
  s.eng._txEnabled = false; s.end();
  assert.strictEqual(s.eng.txWaitingCount, 0);
  assert.strictEqual(s.run(), 0);
});

test('a refused transmission drops the waiting messages too, and says how many', () => {
  const s = station();
  s.send(LONG, ''); s.slot();
  s.send('SNR?', 'KN4CRD');
  s.eng.txRefused('SWR guard tripped');
  assert.strictEqual(s.events.find((e) => e[0] === 'js8-tx-refused')[1].waitingDropped, 1);
  assert.strictEqual(s.run(), 0);
});

test('stopping JS8 drops them', () => {
  const s = station();
  s.send(LONG, ''); s.slot(); s.send('SNR?', 'KN4CRD');
  s.eng.stop();
  assert.strictEqual(s.eng.txWaitingCount, 0);
});

test('a waiting CQ does not move the message on the air to another offset', () => {
  const s = station();
  s.send(LONG, ''); s.slot();
  assert.ok(s.send('CQ CQ CQ', '').waiting);
  assert.strictEqual(s.quiet.length, 0);
});

test('a message that cannot be sent is refused, not kept waiting', () => {
  const s = station();
  s.send(LONG, ''); s.slot();
  assert.strictEqual(s.send('   ', '').ok, false);
  assert.strictEqual(s.eng.txWaitingCount, 0);
});

test('the window and the phone are told', () => {
  assert.ok(/txWaiting: eng \? eng\.txWaitingCount : 0/.test(MAIN));
  assert.ok(MAIN.includes('waiting: r.waiting'));
  const ui = readSrc(path.join(__dirname, '..', 'renderer', 'js8call-popout.js'));
  assert.ok(ui.includes('Waiting. It goes out when the message being sent now is finished'));
  assert.ok(ui.includes("' waiting'"));
  const proto = readSrc(path.join(__dirname, '..', 'lib', 'echocat-protocol.js'));
  assert.ok(proto.includes('txWaiting: f.optInteger') && proto.includes('waiting: f.optBoolean'));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
