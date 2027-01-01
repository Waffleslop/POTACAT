// Audio IPC backpressure policy — the deadlock that blanked the waterfall.
//
// K3SBP 2026-08-05: POTACAT up overnight on WSPR-on-idle, then the JTCAT
// popout was opened. The engine was ALREADY running, so ~190 frames/sec hit
// the new window during the second it took to load — 120 frames with no
// listener registered, hence no acks. The backlog pinned at the cap, main
// dropped every frame from then on ("1875 frames dropped" every 10 s), and
// because a renderer can only ack frames it RECEIVES, the deficit could never
// drain: the waterfall was dead for the life of the window while decode ran
// fine off main's own copy of the feed.
//
// Run: node test/audio-backpressure-test.js
'use strict';

const assert = require('assert');
const bp = require('../lib/audio-backpressure');

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.log('  ✗ FAIL: ' + label); }
}

const OPTS = bp.DEFAULTS;
const FPS = 190;
const FRAME_MS = 1000 / FPS;

// Drive N frames from t0, acking per the renderer's batching rule.
// `alive` decides whether the renderer is draining at all.
function run(info, t0, frames, { alive, batch = 20 }) {
  let sent = 0, unacked = 0, t = t0;
  for (let i = 0; i < frames; i++) {
    t = t0 + i * FRAME_MS;
    const v = bp.offerFrame(info, t, OPTS);
    if (v.send) {
      sent++;
      if (alive) {
        unacked++;
        if (unacked >= batch) { bp.noteAck(info, unacked, t, OPTS); unacked = 0; }
      }
    }
  }
  if (alive && unacked) bp.noteAck(info, unacked, t, OPTS);
  return { sent, endMs: t };
}

console.log('healthy consumer:');
{
  const info = bp.createConsumer(0, OPTS);
  const { sent } = run(info, 0, 2000, { alive: true });
  check(sent === 2000, `every frame delivered to a draining renderer (${sent}/2000)`);
  check(info.resyncs === 0, 'no resync needed');
  check(bp.backlog(info) < OPTS.maxBacklog, `backlog stays under the cap (${bp.backlog(info)})`);
}

console.log('\nthe cap still protects a blocked renderer:');
{
  // A renderer that never acks must NOT receive an unbounded stream — that
  // is the 2.2 GB main-RSS leak the cap exists to prevent.
  const info = bp.createConsumer(0, OPTS);
  const { sent } = run(info, 0, 2000, { alive: false }); // ~10.5 s of frames
  check(sent < 400, `a dead consumer gets a small fraction of frames (${sent}/2000)`);
  check(sent >= OPTS.maxBacklog, `…but the first window is delivered (${sent})`);
}

console.log('\nthe deadlock — a consumer that saturated while loading:');
{
  const info = bp.createConsumer(0, OPTS);
  // Phase 1: window exists, no listener yet. 1 s of frames, zero acks.
  const p1 = run(info, 0, Math.round(FPS), { alive: false });
  check(bp.backlog(info) >= OPTS.maxBacklog, `saturated during load (backlog ${bp.backlog(info)})`);
  check(p1.sent === OPTS.maxBacklog, `only the cap got through (${p1.sent})`);

  // Phase 2: the renderer is now alive and would ack anything it receives.
  // Before the fix this delivered ZERO frames, forever. Measure how long the
  // operator actually waits for the waterfall to come back.
  let firstFrameMs = null;
  {
    const t0 = p1.endMs + FRAME_MS;
    let unacked = 0;
    for (let i = 0; i < Math.round(FPS * 5); i++) {
      const t = t0 + i * FRAME_MS;
      const v = bp.offerFrame(info, t, OPTS);
      if (v.send) {
        if (firstFrameMs === null) firstFrameMs = t;
        if (++unacked >= 20) { bp.noteAck(info, unacked, t, OPTS); unacked = 0; }
      }
    }
  }
  check(firstFrameMs !== null, 'frames resume once the renderer is alive');
  // Recovery is one stall interval from the last ack — here the consumer's
  // creation, since it never managed to ack during load.
  check(firstFrameMs !== null && firstFrameMs <= OPTS.stallResyncMs + 50,
    `waterfall comes back within the stall interval (${Math.round(firstFrameMs)}ms)`);
  check(info.resyncs >= 1, `recovery went through a resync (${info.resyncs})`);

  // Phase 3: steady state is clean — no further forgiveness needed.
  const resyncsBefore = info.resyncs;
  const p3 = run(info, p1.endMs + FRAME_MS + FPS * 5 * FRAME_MS, Math.round(FPS * 10), { alive: true });
  check(p3.sent === Math.round(FPS * 10), `steady state delivers everything (${p3.sent})`);
  check(info.resyncs === resyncsBefore, 'no resyncs once healthy');
}

console.log('\nforgiveness backs off for a consumer that never recovers:');
{
  const info = bp.createConsumer(0, OPTS);
  run(info, 0, Math.round(FPS * 60), { alive: false }); // 60 s, never acks
  check(info.resyncs > 0, `some forgiveness happened (${info.resyncs})`);
  check(info.resyncs <= 8, `but it backs off rather than repeating (${info.resyncs} in 60 s)`);
  check(info.resyncMs > OPTS.stallResyncMs, `interval grew (${info.resyncMs}ms)`);
  check(info.resyncMs <= OPTS.stallResyncMaxMs, `and is capped (${info.resyncMs}ms)`);
}

console.log('\nan ack restores trust immediately:');
{
  const info = bp.createConsumer(0, OPTS);
  run(info, 0, Math.round(FPS * 20), { alive: false }); // back off hard
  const backedOff = info.resyncMs;
  check(backedOff > OPTS.stallResyncMs, `backed off first (${backedOff}ms)`);
  bp.noteAck(info, 5, 20000, OPTS);
  check(info.resyncMs === OPTS.stallResyncMs, 'a real ack resets the backoff');
}

console.log('\nbookkeeping:');
{
  const info = bp.createConsumer(0, OPTS);
  bp.offerFrame(info, 0, OPTS);
  bp.noteAck(info, 999, 1, OPTS);
  check(info.acked === info.sent, 'an over-count ack cannot drive acked past sent');
  check(bp.backlog(info) === 0, 'backlog floors at zero');
  const before = info.acked;
  bp.noteAck(info, 0, 2, OPTS);
  bp.noteAck(info, -5, 3, OPTS);
  check(info.acked === before, 'zero/negative acks are ignored');
}

console.log('\ndrop logging is rate-limited:');
{
  const info = bp.createConsumer(0, OPTS);
  run(info, 0, OPTS.maxBacklog, { alive: false }); // saturate
  let logs = 0;
  for (let i = 0; i < 400; i++) {
    // Hold the clock inside one stall interval so these are drops, not resyncs.
    const v = bp.offerFrame(info, 1000 + i, OPTS);
    if (v.logDrop) logs++;
  }
  check(logs <= 1, `at most one drop log per 10 s window (${logs})`);
}

// K3SBP 2026-12-12: on Flex Direct with ECHOCAT driving FT8, the log said
// "Backpressure on jtcat-vita49-audio (wc#1): 42 frames dropped ... (renderer
// not keeping up)" and it was read as the decoder losing radio audio. The
// decoder's own per-cycle count showed 179000-181000 of 180000 samples every
// cycle: the frames were the main window's waterfall copy. The line now says
// how much audio, which window, and that the decoder lost nothing.
console.log('\ndrop line says what was lost:');
{
  check(Math.abs(bp.frameDurationMs({ pcm: new Float32Array(128), sampleRate: 24000 }) - 5.333) < 0.01,
    'a 128-sample 24 kHz frame is 5.33 ms');
  check(bp.frameDurationMs({ pcm: new Float32Array(120), sampleRate: 12000 }) === 10, 'a 120-sample 12 kHz frame is 10 ms');
  check(bp.frameDurationMs(null) === 0 && bp.frameDurationMs({ pcm: [1] }) === 0 && bp.frameDurationMs({ pcm: [], sampleRate: 24000 }) === 0,
    'unknown or empty frames count as 0 ms');

  const info = bp.createConsumer(0, OPTS);
  run(info, 0, OPTS.maxBacklog, { alive: false }); // saturate
  for (let i = 0; i < 42; i++) bp.offerFrame(info, 1000 + i, OPTS, 1000 * 128 / 24000);
  check(info.dropped === 42, '42 frames dropped');
  check(Math.abs(info.droppedMs - 224) < 0.01, `their audio time adds up (${info.droppedMs.toFixed(1)} ms)`);
  bp.offerFrame(info, 1100, OPTS); // no duration given: counted, adds no time
  check(info.dropped === 43 && Math.abs(info.droppedMs - 224) < 0.01, 'a frame without a duration adds no time');

  const wf = bp.describeDrop({ channel: 'jtcat-vita49-audio', target: 'main window, wc#1', dropped: 42, droppedMs: 224, backlog: 120 });
  check(wf.startsWith('[Audio] Backpressure on jtcat-vita49-audio (main window, wc#1): 42 frames (0.22 s of audio) dropped, backlog=120'),
    'waterfall line keeps the searchable prefix and gives the time: ' + wf);
  check(/waterfall copy only/.test(wf) && /decoder is fed in the main process and lost nothing/.test(wf),
    'waterfall line says the decoder lost nothing');
  check(!/renderer not keeping up/.test(wf), 'waterfall line drops the misleading tail');

  const bridge = bp.describeDrop({ channel: 'smartsdr-audio-frame', target: 'wc#3', dropped: 12, droppedMs: 0, backlog: 120 });
  check(bridge === '[Audio] Backpressure on smartsdr-audio-frame (wc#3): 12 frames dropped, backlog=120 (renderer not keeping up)',
    'other channels keep the old wording: ' + bridge);
  check(!/decoder/.test(bridge), 'no decoder claim on channels that are not a display copy');
}

// 2026-12-31: a phone heard about 11% of the audio for the life of the hidden
// audio window. Its listener attached near the end of the burst that followed a
// forgiveness, which left 5 frames of room; those were acked on the preload's
// 250 ms timer, and the acks kept putting the next forgiveness off.
//
// This models the window as well as the books: frames sent before the listener
// attaches are lost, the rest wait in a real queue, read at `readPerSec`, and
// are acked by the preload's rule (8 frames, or any on a 250 ms timer).
function simulate({ seconds, attachMs = 0, readPerSec = Infinity, never = false, reloads = [] }) {
  const info = bp.createConsumer(0, OPTS);
  const FRAME = 1000 / 187.5;
  let t = 0, queue = 0, unacked = 0, credit = 0, maxQueue = 0, nextFlush = attachMs + 250, wasDown = true;
  const down = (ms) => never || ms < attachMs || reloads.some(([a, b]) => ms >= a && ms < b);
  const perSec = [];
  for (let i = 0; t < seconds * 1000; i++) {
    t = i * FRAME;
    const isDown = down(t);
    if (isDown && !never && !wasDown) { queue = 0; unacked = 0; } // reload: all waiting is lost
    wasDown = isDown;
    if (!isDown) {
      credit = Math.min(credit + readPerSec * FRAME / 1000, Math.max(1, queue));
      for (; queue > 0 && credit >= 1; credit--) {
        queue--;
        if (++unacked >= 8) { bp.noteAck(info, unacked, t, OPTS); unacked = 0; }
      }
      if (t >= nextFlush) {
        if (unacked) { bp.noteAck(info, unacked, t, OPTS); unacked = 0; }
        nextFlush = t + 250;
      }
    }
    const s = Math.floor(t / 1000);
    perSec[s] = perSec[s] || { sent: 0, dropped: 0 };
    if (bp.offerFrame(info, t, OPTS).send) {
      perSec[s].sent++;
      if (!isDown || never) queue++; // never: it is there, and never read
    } else perSec[s].dropped++;
    if (queue > maxQueue) maxQueue = queue;
  }
  const lastDrop = perSec.reduce((a, p, s) => (p.dropped ? s : a), -1);
  const sum = (from, to, k) => perSec.slice(from, to).reduce((a, p) => a + p[k], 0);
  return { info, maxQueue, queue, lastDrop, sum };
}

console.log('\na listener that attaches just after a forgiveness:');
{
  const r = simulate({ seconds: 60, attachMs: 2610 });
  const sent = r.sum(20, 30, 'sent'), dropped = r.sum(20, 30, 'dropped');
  check(sent === 1875 && dropped === 0, `full flow from 20 s to 30 s (${sent} sent, ${dropped} dropped)`);
  check(r.lastDrop <= 4, `nothing dropped after ${r.lastDrop + 1} s`);
}

console.log('\nany listener start from 0 to 12 s reaches full flow:');
{
  let worst = -1, worstAt = 0;
  for (let a = 0; a <= 12000; a += 10) {
    const late = simulate({ seconds: 40, attachMs: a }).lastDrop + 1 - a / 1000;
    if (late > worst) { worst = late; worstAt = a; }
  }
  // Until its first forgiveness a loaded window gets nothing: at most the 8 s wait.
  check(worst <= 9, `all 1201 starts; the longest wait is ${worst.toFixed(1)} s (start ${worstAt} ms)`);
}

console.log('\na window that acked before and then lost a burst (page reload):');
{
  let worst = -1, worstAt = 0;
  for (let len = 0; len <= 12000; len += 10) {
    const r = simulate({ seconds: 60, reloads: [[10000, 10000 + len]] });
    const late = r.lastDrop + 1 - (10000 + len) / 1000;
    if (late > worst) { worst = late; worstAt = len; }
  }
  check(worst <= 9, `all 1201 lengths; the longest wait is ${worst.toFixed(1)} s (reload of ${worstAt} ms)`);
}

console.log('\nover an hour, a window that cannot keep up stays bounded:');
{
  let most = 0, at = 0;
  for (const readPerSec of [1, 5, 10, 25, 50, 100, 150, 180, 185, 187]) {
    const r = simulate({ seconds: 3600, readPerSec });
    if (readPerSec === 50) check(r.maxQueue <= 360, `50 frames/s: at most ${r.maxQueue} frames waiting, ${r.info.resyncs} resyncs`);
    if (r.maxQueue > most) { most = r.maxQueue; at = readPerSec; }
  }
  check(most <= 600, `1 to 187 frames/s: at most ${most} frames waiting (at ${at}/s)`);
  const dead = simulate({ seconds: 3600, never: true });
  check(dead.maxQueue <= 64 * OPTS.maxBacklog + OPTS.maxBacklog, `never acks: ${dead.maxQueue} frames in an hour, as before`);
}

console.log('\nresync log line gives the right reason:');
{
  const info = bp.createConsumer(0, OPTS);
  info.resyncs = 1;
  check(bp.describeResync(info, 'c', 3, 2000) === '[Audio] Resyncing c (wc#3): 2s with no ack — resuming flow (resync #1).', 'no ack');
  info.onTrial = 115;
  check(/acks but stayed full/.test(bp.describeResync(info, 'c', 3, 2000)), 'acking but full');
}

console.log(`\n${passed} passed, ${failed} failed`);
assert.strictEqual(failed, 0, 'audio backpressure tests failed');
