'use strict';
const { readSrc } = require('./_src');
// #1283: JTCAT (FT8/FT4) over a K4 network link. The over fell to the renderer
// route (the PC's default output) while TX; keyed the radio: no audio, no power.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { RATE, FRAME, FRAME_MS, PACE_LEAD_MS, openK4TxFrames, framesDue, startK4TxPump } = require('../lib/k4-jtcat-tx');

/** Every frame of an over, encoded. */
function allFrames(samples, o) { const f = openK4TxFrames(samples, o); return Array.from({ length: f.length }, (_, k) => f.frame(k)); }
/** Frames already encoded, as the pump takes them. */
const ready = (list) => ({ length: list.length, frame: (k) => list[k] });
const MAIN = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');

function fakeClock() {
  let t = 0;
  let q = [];
  return {
    now: () => t,
    setTimer: (fn, ms) => { const h = { at: t + ms, fn }; q.push(h); return h; },
    clearTimer: (h) => { q = q.filter((x) => x !== h); },
    run(untilMs) {
      while (q.length) {
        q.sort((a, b) => a.at - b.at);
        const h = q.shift();
        if (h.at > untilMs) { q.unshift(h); break; }
        t = h.at;
        h.fn();
      }
      t = Math.max(t, untilMs);
    },
  };
}

test('frames: lead + over + tail, padded to whole 60 ms frames, clipped', () => {
  assert.strictEqual(FRAME, 720);
  assert.strictEqual(FRAME_MS, 60);
  const seen = [];
  const encode = (buf) => { seen.push(new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length))); return Buffer.from([seen.length]); };
  const samples = new Float32Array(1000).fill(0.5);
  samples[0] = 2; samples[1] = -2; samples[2] = NaN;
  const frames = allFrames(samples, { leadSamples: 100, tailSamples: 200, encode });
  assert.strictEqual(frames.length, Math.ceil(1300 / 720));
  assert.strictEqual(seen[0][99], 0);       // lead is silence
  assert.strictEqual(seen[0][100], 32767);  // +2 clipped
  assert.strictEqual(seen[0][101], -32767); // -2 clipped
  assert.strictEqual(seen[0][102], 0);      // NaN
  assert.strictEqual(seen[0][103], Math.round(0.5 * 32767));
  assert.strictEqual(seen[1][719], 0);      // padding past the tail
});

test('an empty Opus frame throws instead of sending silence', () => {
  assert.throws(() => allFrames(new Float32Array(800), { encode: () => Buffer.alloc(0) }), /empty Opus frame 0/);
});

test('real Opus frames (when the addon loads here)', (t) => {
  let OpusEncoder;
  try { ({ OpusEncoder } = require('@discordjs/opus')); } catch { return t.skip('@discordjs/opus not loadable here'); }
  const enc = new OpusEncoder(RATE, 1);
  const s = new Float32Array(RATE * 2);
  for (let i = 0; i < s.length; i++) s[i] = 0.5 * Math.sin(2 * Math.PI * 1500 * i / RATE);
  const frames = allFrames(s, { leadSamples: 6000, tailSamples: 2400, encode: (b) => enc.encode(b) });
  assert.strictEqual(frames.length, Math.ceil((24000 + 8400) / 720));
  for (const f of frames) assert.ok(f.length > 0);
});

test('framesDue: PACE_LEAD_MS ahead of real time, never past the end', () => {
  assert.strictEqual(framesDue(0, 100), Math.floor(PACE_LEAD_MS / 60) + 1);
  assert.strictEqual(framesDue(600, 100), Math.floor((600 + PACE_LEAD_MS) / 60) + 1);
  assert.strictEqual(framesDue(1e6, 100), 100);
});

test('pump: real-time pace, every frame once, in order, then done', () => {
  const clk = fakeClock();
  const frames = Array.from({ length: 37 }, (_, i) => Buffer.from([i]));
  const sent = [];
  let done = null;
  startK4TxPump(ready(frames), { send: (f, n) => { assert.strictEqual(n, 720); sent.push({ i: f[0], at: clk.now() }); }, keepGoing: () => null, onDone: (s, total, ms) => { done = { s, total, ms }; }, now: clk.now, setTimer: clk.setTimer, clearTimer: clk.clearTimer });
  clk.run(10000);
  assert.deepStrictEqual(sent.map((x) => x.i), frames.map((_, i) => i));
  for (const x of sent) assert.ok(x.at <= Math.max(0, x.i * 60 - PACE_LEAD_MS) + 10, `frame ${x.i} at ${x.at} ms is not ahead of play-out`);
  for (const x of sent) assert.ok(x.at >= x.i * 60 - PACE_LEAD_MS - 60, `frame ${x.i} at ${x.at} ms went out too early`);
  assert.strictEqual(done.s, 37);
  assert.ok(done.ms >= 36 * 60 - PACE_LEAD_MS - 60 && done.ms <= 36 * 60, 'over took ' + done.ms + ' ms');
});

test('pump: PTT released mid-over stops sending', () => {
  const clk = fakeClock();
  let active = true;
  let stopped = null;
  const sent = [];
  startK4TxPump(ready(Array.from({ length: 200 }, () => Buffer.from([1]))), { send: () => { sent.push(clk.now()); }, keepGoing: () => (active ? null : 'PTT released'), onStop: (why, s) => { stopped = { why, s }; }, onDone: () => assert.fail('not done'), now: clk.now, setTimer: clk.setTimer, clearTimer: clk.clearTimer });
  clk.run(3000);
  active = false;
  const before = sent.length;
  clk.run(20000);
  assert.strictEqual(stopped.why, 'PTT released');
  assert.ok(sent.length - before <= 0, 'no frames after PTT release');
  assert.ok(before > 40 && before < 60);
});

test('pump: a failed send stops it; cancel() stops it once', () => {
  const clk = fakeClock();
  const stops = [];
  startK4TxPump(ready([Buffer.from([1]), Buffer.from([2])]), { send: () => false, keepGoing: () => null, onStop: (why) => stops.push(why), now: clk.now, setTimer: clk.setTimer, clearTimer: clk.clearTimer });
  assert.deepStrictEqual(stops, ['the frame could not be sent']);
  const stops2 = [];
  const p = startK4TxPump(ready(Array.from({ length: 100 }, () => Buffer.from([1]))), { send: () => true, keepGoing: () => null, onStop: (why) => stops2.push(why), now: clk.now, setTimer: clk.setTimer, clearTimer: clk.clearTimer });
  p.cancel('superseded');
  p.cancel('again');
  clk.run(1e6);
  assert.deepStrictEqual(stops2, ['superseded']);
});

test('main.js: a K4 network rig gets its own JTCAT TX branch before the renderer route', () => {
  const i = MAIN.indexOf("} else if (k4Over) {");
  assert.ok(i > 0, 'dispatcher has the K4 branch');
  const j = MAIN.indexOf("win.webContents.send('jtcat-tx-audio', jtcatRendererTxPayload(data, ft8Engine, ", i);
  assert.ok(j > i, 'the renderer route still follows it');
  assert.match(MAIN.slice(i, j), /k4JtcatTx\(k4Over\)/);
  const t = MAIN.indexOf('function k4JtcatTxTarget() {');
  const body = MAIN.slice(t, MAIN.indexOf('\n}\n', t));
  assert.match(body, /catTarget\.type === 'k4-network'/);
  assert.match(body, /!settings\.remoteAudioOutput/);
});

test('main.js: the K4 over is prepared before the key-down, and a refusal keys nothing (#2132)', () => {
  const h = MAIN.slice(MAIN.indexOf("ft8Engine.on('tx-start', (data) => {"), MAIN.indexOf("ft8Engine.on('tx-end', () => {"));
  const prep = h.search(/k4JtcatTxTarget\(\) \? k4JtcatPrepare\(data, modeForTx\) : null;\n\s*if \(k4Over && !k4Over\.ok\) return;/);
  assert.ok(prep > 0);
  assert.ok(prep < h.indexOf('fakeItShiftForTx(data)'), 'before the dial moves');
  assert.ok(prep < h.indexOf('rigPresetFlushPending()'), 'before a pending preset goes to the radio');
  assert.ok(h.indexOf('k4TxHold.overStarts(_remoteTxState)') < h.indexOf('const sdrRefusal'), 'the over begins before every refusal but Mercury\'s, whose tx-end sends nothing');
  assert.ok(prep < h.indexOf('jtcatNoteTxSent('), 'an over that was not sent is not noted, or logged, as sent');
  assert.ok(prep < h.indexOf('handleRemotePtt(true'), 'before the key-down');
  const p = MAIN.slice(MAIN.indexOf('function k4JtcatPrepare('), MAIN.indexOf('function k4JtcatTx('));
  assert.ok(!/handleRemotePtt/.test(p), 'preparing never touches PTT');
  assert.match(p, /k4JtcatSay\(K4Over\.notSentText\(over\.why\)\);\n\s*jtcatRefuseTx\(over\.why, eng\);/);
  const end = MAIN.slice(MAIN.indexOf("ft8Engine.on('tx-end', () => {"), MAIN.indexOf("fakeItRestoreDial('end of transmission')"));
  assert.ok(/else jtcatUnkeyAtTxEnd\(\);/.test(end) && !/handleRemotePtt\(false\)/.test(end), 'tx-end asks whether the over keyed');
});
