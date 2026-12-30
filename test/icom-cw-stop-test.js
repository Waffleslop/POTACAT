#!/usr/bin/env node
'use strict';
// Stop ends a CW message on an Icom: 17 FF, then PTT off. Only PTT off was
// sent, and the radio went on to the end of the message.
// Run: node test/icom-cw-stop-test.js
const assert = require('assert');
const { EventEmitter } = require('events');
const { RigController } = require('../lib/rig-controller');
const { CivCodec } = require('../lib/codecs/civ-codec');
const { RigctldCodec } = require('../lib/codecs/rigctld-codec');
const { RIG_MODELS } = require('../lib/rig-models');

let passed = 0, failed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
async function run(name, fn) {
  try { await fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack)); }
}
const hex = (b) => Buffer.from(b, 'latin1').toString('hex').toUpperCase().replace(/..(?=.)/g, '$& ');

function rig(Codec, model, { paced = false } = {}) {
  const transport = new EventEmitter();
  transport.connect = transport.disconnect = transport.write = () => {};
  const writes = [], logs = [];
  const codec = new Codec(model, (d) => writes.push(Buffer.isBuffer(d) ? d.toString('latin1') : String(d)));
  if (paced) codec.enablePacing();
  const r = new RigController(model, transport, codec);
  r.connected = true;
  r._lastReadOkMs = Date.now();
  codec.on('log', (m) => logs.push(m));
  return { r, codec, writes, logs };
}
const done = (x) => { x.r.disconnect(); if (x.codec._pacer) x.codec._pacer.reset(); };
const from = (codec, cmd) => codec._handleFrame(Buffer.from([0xFE, 0xFE, 0xE0, 0x94, cmd, 0xFD]));

test('IC-7300: Stop sends 17 FF, then PTT off, byte for byte', async () => {
  const x = rig(CivCodec, RIG_MODELS['IC-7300']);
  x.r.sendCwText('CQ POTA DE N0CALL N0CALL K');
  await new Promise((r) => setTimeout(r, 300)); // the text goes out after its own setup
  assert.ok(x.writes.some((w) => hex(w).startsWith('FE FE 94 E0 17 43 51')), 'the message was sent');
  x.writes.length = 0;
  x.r.stopCwText();
  assert.deepStrictEqual(x.writes.map(hex), ['FE FE 94 E0 17 FF FD', 'FE FE 94 E0 1C 00 00 FD']);
  done(x);
});

test('every Icom model: the same order at its own address', () => {
  const ids = Object.keys(RIG_MODELS).filter((k) => RIG_MODELS[k].brand === 'Icom');
  assert.ok(ids.length > 5, ids.length + ' models');
  for (const id of ids) {
    const x = rig(CivCodec, RIG_MODELS[id]);
    x.codec.sendCwText('TEST');
    x.writes.length = 0;
    x.r.stopCwText();
    assert.deepStrictEqual(x.writes.map((w) => hex(w).split(' ').slice(4).join(' ')), ['17 FF FD', '1C 00 00 FD'], id);
    done(x);
  }
});

test('no CW text sent on this link: PTT off alone, as before', () => {
  const x = rig(CivCodec, RIG_MODELS['IC-7300']);
  x.r.stopCwText();
  assert.deepStrictEqual(x.writes.map(hex), ['FE FE 94 E0 1C 00 00 FD']);
  done(x);
});

test('a paced link with a poll in flight: both go ahead of the waiting polls, in order', () => {
  const x = rig(CivCodec, RIG_MODELS['IC-7300'], { paced: true });
  x.codec.sendCwText('TEST');
  x.codec.getSmeter(); x.codec.getPower(); x.codec.getNb();
  x.writes.length = 0;
  x.r.stopCwText();
  x.codec._pacer.replied(); x.codec._pacer.replied();
  assert.deepStrictEqual(x.writes.map((w) => hex(w).slice(12)), ['17 FF FD', '1C 00 00 FD']);
  done(x);
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const body = (w) => hex(w).slice(12);
const TEXT = 'CQ CQ POTA DE N0CALL N0CALL N0CALL PSE K '.repeat(2);
const acks = (x) => { for (let i = 0; i < 20; i++) x.codec._pacer.replied(); };

test('a new message ends the old one first: 17 FF, PTT off, then its text, paced or not', async () => {
  for (const paced of [false, true]) {
    const x = rig(CivCodec, RIG_MODELS['IC-7300'], { paced });
    x.codec.sendCwText(TEXT); // paced: one part on the wire, the rest waiting
    x.codec.getSmeter();
    x.writes.length = 0;
    x.r.sendCwText('NEW');
    if (paced) acks(x);
    await wait(80);
    if (paced) acks(x);
    assert.deepStrictEqual(x.writes.map(body).filter((b) => /^(17|1C 00 0)/.test(b)), ['17 FF FD', '1C 00 00 FD', '17 4E 45 57 FD'], 'paced ' + paced);
    done(x);
  }
});

test('Stop drops text that has not reached the radio: the short wait before it, and parts queued on a paced link', async () => {
  for (const paced of [false, true]) {
    const x = rig(CivCodec, RIG_MODELS['IC-7300'], { paced });
    x.codec._cwTextSent = true;
    x.r.sendCwText(TEXT);
    x.r.stopCwText(); // inside the 50 ms
    await wait(80);
    if (paced) acks(x);
    assert.ok(!x.writes.some((w) => /^17 (?!FF)/.test(body(w))), 'paced ' + paced);
    done(x);
  }
  const x = rig(CivCodec, RIG_MODELS['IC-7300'], { paced: true });
  x.r.sendCwText(TEXT);
  await wait(80);
  acks(x); // PTT off answered: some of the text may still be waiting
  x.codec.sendCwText(TEXT + 'MORE');
  assert.ok(x.codec._pacer._queue.some((q) => q.buf[4] === 0x17), 'text is waiting');
  x.writes.length = 0;
  x.r.stopCwText();
  acks(x);
  assert.deepStrictEqual(x.writes.map(body).filter((b) => /^(17|1C 00 0)/.test(b)), ['17 FF FD', '1C 00 00 FD']);
  done(x);
});

test('a phone\'s emergency stop, a rig switch and closing use the full CW stop', () => {
  const main = require('./_src').readMainProcess().replace(/\r\n/g, '\n');
  const x = rig(CivCodec, RIG_MODELS['IC-7300']);
  x.codec.sendCwText('TEST');
  const cut = (from, to) => { const i = main.indexOf(from); assert.ok(i >= 0, from); return main.slice(i, main.indexOf(to, i) + to.length); };
  const calls = [];
  const cat = { connected: true, setTransmit: (on) => x.codec.setTransmit(on), stopCwText: () => x.r.stopCwText() };
  const names = { cat, winKeyer: { connected: true, cancelText: () => calls.push('winkeyer') }, keyer: null, smartSdr: null, _cwPythonProc: null,
    _cwTxLockoutTimer: null, _cwTxLockoutUntilMs: 0, _lastCwSendText: '', _lastCwSendAt: 0, _broadcastEffectiveTxState() {},
    abortCwPersistentText: () => calls.push('keyer process'), dropCwKeyLine: () => calls.push('key port'), stopCwSidetoneCopy() {},
    cwMacroVars: { stopDeviceCwText() {} }, handlers: {} };
  names.remoteServer = { on: (ev, fn) => { names.handlers[ev] = fn; } };
  const make = new Function(...Object.keys(names), cut('function cancelAllCwSends() {', '\n}\n') + cut("  remoteServer.on('estop', () => {\n    stopCw", '\n  });\n')
    + 'return { ' + cut('    cat: () => { cancelAllCwSends();', '},') + ' };');
  const release = make(...Object.values(names));
  for (const press of [names.handlers.estop, release.cat]) {
    x.writes.length = 0; calls.length = 0;
    press();
    assert.deepStrictEqual(x.writes.map(body).slice(0, 2), ['17 FF FD', '1C 00 00 FD']);
    assert.deepStrictEqual(calls, ['keyer process', 'winkeyer', 'key port']);
  }
  done(x);
});

test('NG to 17 FF is the CW stop\'s: a tune is not sent again, and it is said once', () => {
  const x = rig(CivCodec, RIG_MODELS['IC-7300']);
  let retried = 0;
  x.codec._retryFreqAfterNak = () => { retried++; return true; };
  x.codec.sendCwText('TEST');
  for (let i = 0; i < 2; i++) {
    x.codec._freqSet = { hz: 14060000 };
    x.r.stopCwText();
    from(x.codec, 0xFA);
    assert.strictEqual(retried, i, 'not taken for the refusal of a tune');
    from(x.codec, 0xFA);
    assert.strictEqual(retried, i + 1, 'the next NG is somebody else\'s, as before');
  }
  assert.strictEqual(x.logs.filter((l) => /17 FF\) not taken/.test(l)).length, 1);
  x.r.stopCwText();
  from(x.codec, 0xFB);
  x.codec._freqSet = { hz: 14060000 };
  from(x.codec, 0xFA);
  assert.strictEqual(retried, 3, 'after an OK there is nothing left to wait for');
  done(x);
});

function hamlib(rigId, stopLine) {
  const x = rig(RigctldCodec, { brand: 'Hamlib', protocol: 'rigctld', caps: {}, cw: {} });
  x.codec.probeCaps();
  x.codec.onData(`Caps dump for model:\t${rigId}\nCan send Morse:\tY\n${stopLine}RPRT 0\n`);
  x.codec.sendCwText('TEST');
  x.writes.length = 0;
  x.r.stopCwText();
  done(x);
  return x.writes;
}
test('Hamlib: \\stop_morse goes first where dump_caps says an Icom can', () => {
  assert.deepStrictEqual(hamlib(3073, 'Can stop Morse:\tY\n'), ['\\stop_morse\n', 'T 0\n']);
});
test('Hamlib: an older version, a backend without it, or another make gets T 0 alone', () => {
  assert.deepStrictEqual(hamlib(3073, ''), ['T 0\n'], 'no such line before Hamlib 4.6');
  assert.deepStrictEqual(hamlib(3073, 'Can stop Morse:\tN\n'), ['T 0\n']);
  assert.deepStrictEqual(hamlib(2037, 'Can stop Morse:\tY\n'), ['T 0\n']);
});

(async () => {
  for (const [name, fn] of tests) await run(name, fn);
  console.log(`\nIcom CW stop: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
