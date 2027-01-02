#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// #1429: pressing Send in the JS8 window while a message was going out threw
// away the rest of that message and sent the new one instead. The new message
// now waits; Halt drops everything. The real Js8Engine and main's own
// js8Transmit (main/js8-send.js), with the slot clock replayed by hand; nothing is keyed.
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
  const heard = {};
  eng.emit = (name, data) => { events.push([name, data]); if (heard[name]) heard[name](data); return true; };
  const recorded = []; const told = []; const phone = [];
  const fnOf = (head) => { const at = MAIN.indexOf(head); assert.ok(at > 0, head); return MAIN.slice(at, MAIN.indexOf('\n}\n', at) + 2); };
  const ctx = {
    js8Addr, js8Engine: () => eng, onAirCall: () => 'KI7LIK', passLease: null, radioOwner: 'none', settings: { grid: 'EM00' },
    sendCatLog: (m) => log.push(m), js8AutoPickQuietFreq: () => quiet.push(1), js8Threads: { recordOutgoing: (t) => { recorded.push(t); return {}; } }, js8PushThreads() {}, js8PushStatus() {}, PassEnforcementLib: {},
    _currentFreqHz: 14078000, tuneRadio() {}, _jtcatExpectedDialHz: 0, Js8RxAssembler: class {}, js8RxAssembler: null, pushActivityState() {}, JS8_DIAL_KHZ: { '20m': 14078, '40m': 7078 },
    js8PopoutWin: { isDestroyed: () => false, webContents: { send: (ch, r) => told.push([ch, r.error]) } }, remoteServer: { sendJs8SendResult: (r) => phone.push(r.error) },
  };
  vm.createContext(ctx);
  eng.on = (name, fn) => { heard[name] = fn; return eng; };
  const { js8Transmit: send, js8WatchWaiting, js8DropTx } = require('../main/js8-send')({ ...ctx, js8Engine: () => eng, now: () => ctx });
  js8WatchWaiting(eng);
  ctx.js8DropTx = js8DropTx;
  vm.runInContext(fnOf('function js8TuneBand(band) {'), ctx);
  const s = {
    eng, ctx, events, quiet, log, send, recorded, told, phone, band: (b) => ctx.js8TuneBand(b), air: [],
    // What _slotTick does before it emits tx-start, and the frame's end.
    slot() {
      if (!eng._txEnabled || eng._txActive || !eng._txQueue.length) return false;
      eng._beginFrame(); s.air.push(eng._txMessage); return true;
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

test('a refused transmission drops the waiting messages too, and says so', () => {
  const s = station();
  s.send(LONG, ''); s.slot();
  s.send('SNR?', 'KN4CRD');
  s.eng.txRefused('SWR guard tripped');
  assert.ok(s.events.some((e) => e[0] === 'js8-tx-refused'));
  assert.deepStrictEqual(s.told, [['js8call-send-result', '1 waiting message was not sent: SWR guard tripped.']]);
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

/** A long message on the air (its first part), with these waiting behind it. */
function busy(...texts) {
  const s = station();
  s.send(LONG, ''); s.slot();
  for (const t of texts) assert.ok(s.send(t, 'KN4CRD').waiting);
  return s;
}

test('a band change in POTACAT drops what waits and the parts not sent yet, and says so', () => {
  const s = busy('SNR?', 'GRID?');
  s.band('40m');
  assert.deepStrictEqual(s.told, [['js8call-send-result', 'The rest of the message and 2 waiting messages were not sent: the band changed.']]);
  assert.deepStrictEqual(s.phone, [s.told[0][1]]);
  s.end();
  assert.deepStrictEqual([s.eng._txEnabled, s.run(), s.done()], [false, 0, []], 'and it is not called fully transmitted');
  const between = station();
  between.send(LONG, ''); between.slot(); between.end(); between.band('40m');
  assert.deepStrictEqual(between.told.map((t) => t[1]), ['The rest of the message was not sent: the band changed.']);
  assert.strictEqual(between.run(), 0);
  assert.ok(between.send('SNR?', 'KN4CRD').ok);
  assert.strictEqual(between.run(), 1, 'the next Send works');
});

test('the same band picked again drops nothing; another band drops a message not started yet too', () => {
  const s = busy('SNR?');
  s.band('20m');
  assert.deepStrictEqual([s.told.length, s.eng.txWaitingCount], [0, 1]);
  const q = station(); q.send('SNR?', 'KN4CRD'); q.band('40m');
  assert.deepStrictEqual([q.told.map((t) => t[1]), q.run(), q.eng._txEnabled], [['The message was not sent: the band changed.'], 0, false]);
});

test('the same text pressed again while it waits goes out once', () => {
  const s = busy('SNR?');
  for (let i = 0; i < 3; i++) assert.ok(s.send('SNR?', 'KN4CRD').ok);
  assert.strictEqual(s.eng.txWaitingCount, 1);
  while (s.eng._txQueueMessage === LONG) { if (s.eng._txActive) s.end(); else s.slot(); }
  assert.ok(s.send('SNR?', 'KN4CRD').ok, 'packed as the next one, not started: still the same message');
  s.run();
  assert.deepStrictEqual(s.done(), [LONG, 'KN4CRD SNR?']);
});

test('three wait at most; a fourth is refused with a line, and the typed text stays', () => {
  const s = busy('ONE', 'TWO', 'THREE');
  const r = s.send('FOUR', 'KN4CRD');
  assert.strictEqual(r.ok, false);
  assert.ok(/^Three messages are already waiting\./.test(r.error));
  assert.ok(s.send('TWO', 'KN4CRD').ok, 'one that already waits is not a fourth');
  assert.strictEqual(s.eng.txWaitingCount, 3);
  const ui = readSrc(path.join(__dirname, '..', 'renderer', 'js8call-popout.js'));
  const fn = ui.slice(ui.indexOf('async function transmit(text, to) {'), ui.indexOf("sendBtn.addEventListener('click'"));
  assert.ok(fn.indexOf("textEl.value = ''") < fn.indexOf('} else {'), 'only a send that was taken empties the box');
});

test('another callsign, or a Guest Pass starting or ending, drops them', () => {
  const s = busy('SNR?');
  s.eng.setStation({ call: 'KI7LIK', grid: 'EM01' });
  assert.strictEqual(s.eng.txWaitingCount, 1, 'the same call: nothing changes');
  s.eng.setStation({ call: 'N0CALL' });
  assert.deepStrictEqual(s.told.map((t) => t[1]), ['1 waiting message was not sent: the callsign changed.']);
  s.end(); while (s.slot()) s.end();
  assert.deepStrictEqual(s.done(), [LONG]);
  // One already packed under the old call, not started yet.
  const p = station(); p.send('GRID?', 'KN4CRD'); p.slot(); p.send('SNR?', 'KN4CRD'); p.end();
  p.eng.setStation({ call: 'N0CALL' });
  assert.strictEqual(p.run(), 0);
  // The pass drops them before the conversations and the callsign change hands.
  for (const [head, swap, why] of [['function passLeaseBegin() {', 'js8Threads = new Js8Threads({});', 'a Guest Pass started'], ['function passLeaseEnd() {', 'js8Threads = was.js8Threads;', 'the Guest Pass ended']]) {
    const fn = MAIN.slice(MAIN.indexOf(head), MAIN.indexOf('\n}\n', MAIN.indexOf(head)));
    const at = fn.indexOf(`js8DropTx('${why}', { phone: false })`);
    assert.ok(at > 0 && at < fn.indexOf(swap), head);
  }
  const g = busy('SNR?'); g.eng.dropTx('a Guest Pass started', { phone: false });
  assert.deepStrictEqual([g.told.length, g.phone.length, g.eng.txWaitingCount], [1, 0, 0], "the guest's phone is not told of the owner's message");
});

test('telling the window fails: the drop, Halt and the end of a Guest Pass still go through', () => {
  const boom = () => { throw new Error('window gone'); };
  const s = busy('SNR?');
  s.ctx.js8PopoutWin = { isDestroyed: boom };
  s.eng._txEnabled = false; s.end();
  assert.deepStrictEqual([s.eng.txWaitingCount, s.run()], [0, 0]);
  assert.ok(s.log.some((l) => /window gone/.test(l)));
  // The pass's own end, with a listener that throws straight out of the engine.
  const p = busy('SNR?');
  const emit = p.eng.emit; p.eng.emit = (name, d) => (name === 'js8-tx-dropped' ? boom() : emit(name, d));
  const at = MAIN.indexOf('function passLeaseEnd() {'); const did = [];
  const note = (n) => (...a) => { did.push(n); return a.length > 0; };
  const owner = { own: true };
  const ctx = {
    settings: { myCallsign: 'N0CALL', grid: 'EM00' }, js8Threads: {}, js8Station: { call: 'KI7LIK' }, js8DropTx: p.ctx.js8DropTx, js8Engine: () => p.eng,
    passLease: { js8Threads: owner, txDrive: 40, ownerPower: 90, txEq: null }, _currentTxPower: 5, currentTxDrive: () => 10, ipcMain: { emit: note('drive') },
    setRadioTxPowerRaw: note('power'), remoteServer: { setLeaseCall: note('phone') }, js8PushThreads: note('threads'), connectAprsGate: note('aprs'),
    passLeaseReconnectReporters: note('reporters'), passLeaseTellWindows: note('windows'), sendCatLog: note('log'), console,
    clearSpotTarget() {}, jtcatTxHold: { giveBack: note('tx') }, // #2220
  };
  vm.runInContext('(' + MAIN.slice(at, MAIN.indexOf('\n}\n', at) + 2) + ')', vm.createContext(ctx))();
  assert.strictEqual(ctx.js8Threads, owner, "the owner's conversations are back");
  assert.strictEqual(ctx.js8Station.call, 'N0CALL');
  assert.strictEqual(p.eng._myCall, 'N0CALL');
  for (const n of ['phone', 'drive', 'power', 'threads', 'aprs', 'reporters', 'windows', 'tx']) assert.ok(did.includes(n), n);
});

test('transmit switched off drops what waits; switched on again, nothing old goes out', () => {
  for (const between of [false, true]) {
    const s = busy('SNR?');
    if (between) s.end();
    s.eng._txEnabled = false;
    assert.deepStrictEqual(s.told.map((t) => t[1]), ['1 waiting message was not sent: transmit was stopped.']);
    if (!between) s.end();
    s.eng._txEnabled = true;
    assert.strictEqual(s.run(), 0);
    assert.deepStrictEqual(s.done(), []);
  }
});

test('the conversation shows a waiting message when it starts, never one that was dropped', () => {
  const s = busy('SNR?', 'GRID?');
  assert.deepStrictEqual(s.recorded, [LONG]);
  s.end(); s.slot();
  while (s.eng._txMessage === LONG) { s.end(); s.slot(); }
  assert.deepStrictEqual(s.recorded, [LONG, 'KN4CRD SNR?']);
  s.halt();
  assert.deepStrictEqual(s.recorded, [LONG, 'KN4CRD SNR?']);
  assert.strictEqual(s.told.length, 1);
});

test('another JS8 speed: a waiting message is packed and encoded for the new one', () => {
  const V = require('../lib/js8-varicode');
  const frames = (submode) => V.buildMessageFrames({ mycall: 'KI7LIK', mygrid: 'EM00', selectedCall: '', text: 'KN4CRD HOW COPY IN THE WIND TODAY', forceIdentify: true, submode }).frames.map((f) => f.frame);
  const text = 'HOW COPY IN THE WIND TODAY';
  for (const packed of [false, true]) { // still waiting, or packed as the next one
    const s = station(); const asked = [];
    s.eng._worker = { postMessage: (m) => { if (m.type === 'encode') asked.push(m); } }; s.eng._workerReady = true;
    s.send('SNR?', 'KN4CRD'); s.slot(); s.send(text, 'KN4CRD');
    if (packed) s.end();
    assert.ok(s.eng.setSubmode('FAST'));
    if (!packed) s.end();
    const id = s.eng.submode.id;
    assert.notDeepStrictEqual(frames(id), frames(0), 'the two speeds pack this text differently');
    assert.deepStrictEqual(s.eng._txQueue.map((q) => q.frame), frames(id));
    assert.deepStrictEqual([asked[asked.length - 1].submode, asked[asked.length - 1].frame], [id, frames(id)[0]]);
    assert.ok(s.send('GRID?', 'KN4CRD').waiting, 'it still counts as one that waited');
    s.run();
    assert.deepStrictEqual(s.done(), ['KN4CRD SNR?', 'KN4CRD ' + text, 'KN4CRD GRID?']);
  }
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
