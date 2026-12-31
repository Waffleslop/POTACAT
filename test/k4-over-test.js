#!/usr/bin/env node
'use strict';
// #2132: an over on a K4's network link (lib/k4-over.js). The audio is ready
// before the key goes down; a failure before it means no key, and one during
// the over ends it so the caller unkeys.
// Run: node test/k4-over-test.js
const test = require('node:test');
const assert = require('node:assert');
const { createK4Over, stoppedByFault, notSentText, stoppedText, LINK_DOWN, READY_FRAMES } = require('../lib/k4-over');

const RATE = 12000;
const FT8 = () => { const s = new Float32Array(Math.round(12.64 * RATE)); for (let i = 0; i < s.length; i++) s[i] = 0.5 * Math.sin(2 * Math.PI * 1500 * i / RATE); return s; };

/** A K4, an encoder that can fail at a given frame, and a clock the test turns. */
function bench({ failAt = Infinity, empty = false, noEncoder = false, connected = true } = {}) {
  let t = 0;
  let timers = [];
  const b = {
    events: [], logs: [], encoded: 0, sent: [], keyed: false, link: null,
    run(ms) {
      const end = t + ms;
      for (;;) {
        timers.sort((x, y) => x.at - y.at);
        if (!timers.length || timers[0].at > end) break;
        const h = timers.shift();
        t = h.at;
        h.fn();
      }
      t = end;
    },
    now: () => t,
  };
  const k4 = { resetK4TxSeq() { b.events.push('seq 0'); }, sendK4Audio(f) { assert.ok(b.keyed, 'audio only while keyed'); b.sent.push({ at: t, n: f[0] | (f[1] << 8) }); return true; } };
  b.link = connected ? k4 : null;
  b.over = createK4Over({
    link: () => b.link,
    encoder: () => (noEncoder ? null : { encode() {
      if (b.encoded === failAt) throw new Error('boom');
      const n = b.encoded++;
      return empty ? Buffer.alloc(0) : Buffer.from([n & 255, n >> 8]);
    } }),
    log: (l) => b.logs.push(l),
    name: '[test]',
    clock: { now: () => t, setTimer: (fn, ms) => { const h = { at: t + ms, fn }; timers.push(h); return h; }, clearTimer: (h) => { timers = timers.filter((x) => x !== h); } },
  });
  /** What main.js does: prepare, key only when it is ok, send. */
  b.transmit = (samples = FT8(), o = { gain: 1, leadMs: 500 }) => {
    const p = b.over.prepare(samples, o);
    b.events.push(p.ok ? 'ready' : 'refused');
    if (!p.ok) return p;
    b.keyed = true;
    b.events.push('TX;');
    b.over.send(p, {
      keyed: () => b.keyed,
      onStop: (why) => { b.keyed = false; b.events.push('RX; ' + why); },
      onDone: () => { b.keyed = false; b.events.push('RX; done'); },
    });
    return p;
  };
  return b;
}

test('the lead silence and the first frames of real audio encode before the key', () => {
  const b = bench();
  const p = b.over.prepare(FT8(), { gain: 1, leadMs: 500 });
  assert.strictEqual(p.ok, true);
  assert.strictEqual(b.encoded, Math.ceil(6000 / 720) + READY_FRAMES);
  assert.strictEqual(b.sent.length, 0);
});

test('a good over: ready, TX;, every frame once and in order at real-time pace, RX; after play-out', () => {
  const b = bench();
  const p = b.transmit();
  assert.deepStrictEqual(b.events, ['ready', 'TX;', 'seq 0']);
  assert.strictEqual(b.sent[0].at, 0, 'the first frame goes with the key-down');
  b.run(20000);
  assert.deepStrictEqual(b.sent.map((x) => x.n), Array.from({ length: p.frames.length }, (_, i) => i));
  assert.deepStrictEqual(b.events, ['ready', 'TX;', 'seq 0', 'RX; done']);
  const last = b.sent[b.sent.length - 1];
  assert.ok(last.at <= (p.frames.length - 1) * 60 - 120 + 10);
});

for (const [what, o, why, samples, opts] of [
  ['the encoder did not load', { noEncoder: true }, /encoder for the K4 did not load/],
  ['the first frame throws', { failAt: 0 }, /could not be encoded \(boom\)/],
  ['the first frame of real audio throws', { failAt: 9 }, /could not be encoded \(boom\)/],
  ['an empty frame', { empty: true }, /could not be encoded \(empty Opus frame 0\)/],
  ['the K4 is not connected', { connected: false }, /K4 is not connected/],
  ['silent audio', {}, /silent/, new Float32Array(12000)],
  ['Drive at 0', {}, /^Drive is at 0/, undefined, { gain: 0, leadMs: 100, silentWhy: 'Drive is at 0 %' }],
]) {
  test(`no key at all: ${what}`, () => {
    const b = bench(o);
    const p = b.transmit(samples, opts);
    assert.strictEqual(p.ok, false);
    assert.match(p.why, why);
    b.run(20000);
    assert.deepStrictEqual(b.events, ['refused']);
    assert.match(notSentText(p.why), /^Not sent: .*The radio was not keyed\.$/);
  });
}

test('the encoder fails mid-over: no more audio, and the radio is unkeyed at once', () => {
  const b = bench({ failAt: 100 });
  b.transmit();
  b.run(20000);
  assert.strictEqual(b.sent.length, 100);
  assert.deepStrictEqual(b.events, ['ready', 'TX;', 'seq 0', 'RX; the audio for the K4 could not be encoded (boom)']);
});

test('the link drops mid-over: the over ends within one tick', () => {
  const b = bench();
  b.transmit();
  b.run(3000);
  b.link = null;
  b.run(10);
  assert.strictEqual(b.events.at(-1), 'RX; ' + LINK_DOWN);
});

test('a fault during the over never claims the radio is in receive: nobody knows that', () => {
  for (const why of [LINK_DOWN, 'the frame could not be sent', 'the audio for the K4 could not be encoded (boom)']) {
    const text = stoppedText(why);
    assert.doesNotMatch(text, /The radio is back in receive/, why);
    assert.match(text, /Check that the radio is back in receive\. If the link is down, POTACAT releases the radio when it is back\./);
  }
});

test('the link goes between the audio being ready and the send: stopped, never left keyed', () => {
  const b = bench();
  const p = b.over.prepare(FT8(), { gain: 1, leadMs: 500 });
  b.link = null;
  const stops = [];
  b.over.send(p, { keyed: () => true, onStop: (w) => stops.push(w), onDone: () => assert.fail('not done') });
  assert.deepStrictEqual(stops, [LINK_DOWN]);
});

test('PTT released, HALT and a new over stop it quietly; only a fault is told to the operator', () => {
  const b = bench();
  b.transmit();
  b.over.cancel('HALT');
  b.over.cancel('HALT');
  assert.deepStrictEqual(b.events.slice(3), ['RX; HALT']);
  for (const why of ['PTT released', 'superseded', 'HALT']) assert.strictEqual(stoppedByFault(why), false, why);
  for (const why of [LINK_DOWN, 'the frame could not be sent']) assert.strictEqual(stoppedByFault(why), true, why);
});

test('a new over started while the last one plays out is not unkeyed by it', () => {
  const b = bench();
  const p = b.transmit(new Float32Array(1200).fill(0.5), { gain: 1, leadMs: 0 });
  b.run((p.frames.length - 1) * 60);
  b.transmit();
  b.run(1000);
  assert.ok(b.keyed);
  assert.ok(!b.events.some((e) => /^RX;/.test(e)));
});

test('one kind of over at a time on the link: the second is refused before the key', () => {
  const overs = [];
  const io = { link: () => ({ resetK4TxSeq() {}, sendK4Audio: () => true }), encoder: () => ({ encode: () => Buffer.from([1]) }), log() {}, overs };
  const jtcat = createK4Over({ ...io, name: 'JTCAT' }), macro = createK4Over({ ...io, name: 'macro' });
  const tone = new Float32Array(12000).fill(0.5);
  const o = { gain: 1, leadMs: 0 };
  jtcat.send(jtcat.prepare(tone, o), { keyed: () => true, onStop() {}, onDone() {} });
  assert.strictEqual(macro.prepare(tone, o).why, 'POTACAT is already sending on the K4 link');
  assert.strictEqual(jtcat.prepare(tone, o).ok, true, 'its own next over takes over, as before');
  jtcat.cancel('HALT');
  assert.strictEqual(macro.prepare(tone, o).ok, true);
});
