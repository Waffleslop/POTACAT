#!/usr/bin/env node
'use strict';
// A fresh transmit audio output for every JTCAT over (GitHub #1196).
//
// On Linux/PipeWire, when the system mixer moved or broke POTACAT's output
// stream, JTCAT kept playing every later over into that dead stream: the one
// AudioContext was built once and reused, and setSinkId with the same id does
// nothing. The radio keyed on time with no audio until POTACAT was restarted.
//
// Here the real JTCAT TX section of renderer/app.js (FT8 over, Halt, Tune) runs
// in a sandbox against a fake AudioContext, with lib/tx-audio-context.js:
//   - an over after an error event plays on a new context, with its sink set;
//   - an over after a normal over plays on a context built and given its sink
//     while idle, so the transmit start path does not pay for the rebuild;
//   - Tune and an over share the context and never close it under each other;
//   - a refused over or a Halt never leaves the context held.
// Run: node test/jtcat-tx-fresh-output-test.js
const assert = require('assert');
const path = require('path');
const vm = require('vm');
const { readSrc } = require('./_src');
const TxAudioContext = require('../lib/tx-audio-context');

let pass = 0, fail = 0;
const pending = [];
function test(name, fn) {
  pending.push(async () => {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const root = path.join(__dirname, '..');
const APP = readSrc(path.join(root, 'renderer', 'app.js'));
const INDEX = readSrc(path.join(root, 'renderer', 'index.html'));

function txSection() {
  const a = APP.indexOf('// --- JTCAT TX Audio Playback ---');
  const b = APP.indexOf('var jtcatIsTx = false;', a);
  assert.ok(a >= 0 && b > a, 'JTCAT TX section not found in renderer/app.js');
  return APP.slice(a, b);
}

// The output device: a setSinkId that changes the device takes time (Chromium
// opens a stream); the same id resolves at once (Web Audio spec: no-op).
const SINK_OPEN_MS = 300;
const RIG = 'rig-codec-id-123456';

function sandbox(opts) {
  opts = opts || {};
  const contexts = [];
  const handlers = {};
  const logs = [];
  const completes = [];
  const starts = []; // { ctx, at }
  const deviceListeners = [];
  class FakeCtx {
    constructor(o) {
      this.sampleRate = (o && o.sampleRate) || 48000;
      this.state = 'running';
      this.sinkId = '';
      this.sinkCalls = [];
      this.closed = false;
      this.currentTime = 0;
      this.destination = { kind: 'dest' };
      this._l = {};
      contexts.push(this);
    }
    addEventListener(type, fn) { (this._l[type] = this._l[type] || []).push(fn); }
    fire(type) { (this._l[type] || []).forEach((fn) => fn({ type })); }
    setState(s) { this.state = s; this.fire('statechange'); }
    async resume() { this.state = 'running'; }
    async close() { this.closed = true; this.state = 'closed'; this.fire('statechange'); }
    async setSinkId(id) {
      this.sinkCalls.push(id);
      if (opts.sinkFails) { const e = new Error('Requested device not found'); e.name = 'NotFoundError'; throw e; }
      if (id === this.sinkId) return;
      await sleep(SINK_OPEN_MS);
      this.sinkId = id;
    }
    createBuffer(ch, len, rate) {
      const data = new Float32Array(len);
      return { duration: len / rate, getChannelData: () => data };
    }
    createBufferSource() {
      const ctx = this;
      return {
        connect() {}, disconnect() {}, onended: null,
        start() { starts.push({ ctx, at: Date.now() }); },
        stop() {},
      };
    }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    createOscillator() {
      const ctx = this;
      return { type: '', frequency: {}, connect() {}, disconnect() {}, start() { ctx.toneOn = true; }, stop() { ctx.toneOn = false; } };
    }
  }
  const api = {
    getSettings: async () => ({ remoteAudioOutput: opts.output == null ? RIG : opts.output }),
    jtcatTxAudioFault: () => {},
    jtcatTxComplete: () => { completes.push(Date.now()); },
    jtcatLog: (l) => logs.push(l),
    jtcatTuneAudioFailed: () => { handlers.tuneFailed = (handlers.tuneFailed || 0) + 1; },
    onJtcatTxAudio: (cb) => { handlers.txAudio = cb; },
    onJtcatTxAbort: (cb) => { handlers.abort = cb; },
    onJtcatTuneAudioStart: (cb) => { handlers.tuneStart = cb; },
    onJtcatTuneAudioStop: (cb) => { handlers.tuneStop = cb; },
  };
  const ctx = {
    window: { api, TxAudioContext },
    navigator: {
      mediaDevices: {
        enumerateDevices: async () => [{ kind: 'audiooutput', deviceId: RIG, label: 'USB Audio CODEC' }],
        addEventListener: (t, fn) => { if (t === 'devicechange') deviceListeners.push(fn); },
      },
    },
    AudioContext: FakeCtx,
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, Date, Math, Float32Array, Promise, Object, String, isFinite,
    jtcatTxGainLevel: 0.5,
    JTCAT_TX_SILENT_PCT: 0,
    gainToTxPwr: (g) => Math.round(g * 100),
    clampTxPwrPct: (p) => p,
  };
  vm.createContext(ctx);
  vm.runInContext(txSection(), ctx);
  // One short over: 0.02 s of audio, offset already at the slot's audio start.
  async function over() {
    const t0 = Date.now();
    const before = starts.length;
    await ctx.playJtcatTxAudio({ samples: new Array(240).fill(0), offsetMs: 500 });
    const s = starts[before];
    return { ctx: s && s.ctx, startMs: s ? s.at - t0 : null };
  }
  async function waitOverEnd() { await sleep(250); }        // 0.02 s audio + 150 ms grace
  async function waitIdleRebuild() { await sleep(TxAudioContext.REFRESH_AFTER_OVER_MS + SINK_OPEN_MS + 120); }
  return { ctx, contexts, handlers, logs, completes, starts, deviceListeners, over, waitOverEnd, waitIdleRebuild };
}

// --- the decision, pure -------------------------------------------------------
test('needsBuildNow: build only when there is no usable context and nobody shares it', () => {
  const n = TxAudioContext.needsBuildNow;
  assert.strictEqual(n({ hasCtx: false }), true, 'first over builds');
  assert.strictEqual(n({ hasCtx: true, state: 'closed' }), true, 'a closed context is never played on');
  assert.strictEqual(n({ hasCtx: true, state: 'running', dirty: false, holders: 0 }), false, 'a clean ready context is used');
  assert.strictEqual(n({ hasCtx: true, state: 'running', dirty: true, holders: 0 }), true, 'a dirty idle context is replaced');
  assert.strictEqual(n({ hasCtx: true, state: 'running', dirty: true, holders: 1 }), false, 'a context a Tune is using is not pulled away');
  assert.strictEqual(TxAudioContext.isTroubleState('running'), false);
  ['interrupted', 'closed'].forEach((s) => assert.strictEqual(TxAudioContext.isTroubleState(s), true, s));
  // A new output can start suspended or report it after setSinkId; the start
  // path resumes it. Counting it rebuilt the output four times a second (G90, 1.14.10).
  assert.strictEqual(TxAudioContext.isTroubleState('suspended'), false, 'suspended is not trouble');
});

test('troubleDelayMs: three idle trouble rebuilds, each waiting longer, then none', () => {
  const d = TxAudioContext.troubleDelayMs;
  assert.strictEqual(TxAudioContext.MAX_TROUBLE_REBUILDS, 3);
  assert.strictEqual(d(0, 250), 250);
  assert.ok(d(1, 250) > d(0, 250) && d(2, 250) > d(1, 250), 'each later rebuild waits longer');
  assert.strictEqual(d(3, 250), -1);
  assert.strictEqual(d(99, 250), -1);
});

// The G90 report (2026-12-17): each new output said 'suspended' and was rebuilt
// 250 ms later, forever. Driven with a fake clock, no audio.
function loopRig(opts) {
  opts = opts || {};
  const timers = [];
  const made = [];
  const logs = [];
  class C {
    constructor() { this.state = 'running'; this._l = {}; this.closed = false; made.push(this); }
    addEventListener(t, fn) { (this._l[t] = this._l[t] || []).push(fn); }
    setState(s) { this.state = s; (this._l.statechange || []).forEach((fn) => fn()); }
    async setSinkId() { if (opts.reportOnSink) this.setState(opts.reportOnSink); }
    resume() { return Promise.resolve(); }
    close() { this.closed = true; this.state = 'closed'; return Promise.resolve(); }
  }
  const o = TxAudioContext.create({
    create: () => new C(),
    schedule: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    cancel: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    log: (l) => logs.push(l),
  });
  async function runTimers(max) {
    for (let i = 0; i < (max || 50) && timers.length; i++) {
      const t = timers.shift();
      t.fn();
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
    }
  }
  return { o, timers, made, logs, runTimers };
}

test('a new output that reports suspended is not rebuilt (no loop)', async () => {
  const r = loopRig({ reportOnSink: 'suspended' });
  await r.o.acquire('ft8', 'usb');
  r.o.release('ft8');
  await r.runTimers();
  // One prebuild after the over, and nothing more.
  assert.strictEqual(r.made.length, 2, 'outputs built: ' + r.made.length);
  assert.strictEqual(r.timers.length, 0, 'a rebuild is still scheduled');
  assert.ok(!r.logs.some((l) => /went suspended/.test(l)), 'suspended was logged as trouble');
});

test('trouble that never stops is rebuilt at most three times, then waits for the next over', async () => {
  const r = loopRig({ reportOnSink: 'interrupted' });
  await r.o.acquire('ft8', 'usb');
  r.o.release('ft8');
  await r.runTimers(100);
  // 1 for the over + 1 prebuild after it + 3 trouble rebuilds.
  assert.strictEqual(r.made.length, 5, 'outputs built: ' + r.made.length);
  assert.strictEqual(r.timers.length, 0);
  assert.strictEqual(r.logs.filter((l) => /rebuilds in a row while idle/.test(l)).length, 1, 'the cap is logged once');
  assert.ok(r.logs.length < 12, 'log lines: ' + r.logs.length);
  // The next over gets a fresh output, and the count starts again.
  const before = r.made.length;
  const ctx = await r.o.acquire('ft8', 'usb');
  assert.strictEqual(r.made.length, before + 1, 'the next over did not open a fresh output');
  assert.ok(!ctx.closed);
  r.o.release('ft8');
  await r.runTimers(100);
  assert.strictEqual(r.made.length, before + 1 + 1 + 3, 'the cap did not reset at the next over');
});

test('the main window loads lib/tx-audio-context.js before app.js', () => {
  const lib = INDEX.indexOf('<script src="../lib/tx-audio-context.js"></script>');
  const app = INDEX.indexOf('<script src="app.js"></script>');
  assert.ok(lib >= 0, 'index.html does not load lib/tx-audio-context.js');
  assert.ok(app < 0 || lib < app, 'lib/tx-audio-context.js must load before app.js');
});

// --- the renderer, run for real ----------------------------------------------
test('two overs with an error event between them play on two contexts, each given the rig sink', async () => {
  const sb = sandbox();
  const o1 = await sb.over();
  assert.ok(o1.ctx, 'over 1 never started');
  assert.deepStrictEqual(o1.ctx.sinkCalls, [RIG]);
  await sb.waitOverEnd();
  o1.ctx.fire('error'); // the output device failed (PipeWire moved or broke the stream)
  await sb.waitIdleRebuild();
  const o2 = await sb.over();
  assert.ok(o2.ctx, 'over 2 never started');
  assert.notStrictEqual(o2.ctx, o1.ctx, 'over 2 played into the same (broken) context');
  assert.ok(o1.ctx.closed, 'the broken context was left open');
  assert.ok(o2.ctx.sinkCalls.includes(RIG) && o2.ctx.sinkId === RIG, 'the new context was not given the rig output');
  assert.ok(sb.contexts.length >= 2, 'only ' + sb.contexts.length + ' context(s) created');
  await sb.waitOverEnd();
});

test('an over after a normal over uses a fresh context built while idle', async () => {
  const sb = sandbox();
  const o1 = await sb.over();
  await sb.waitOverEnd();
  await sb.waitIdleRebuild();
  // Built and given its sink BEFORE the next over arrives.
  assert.strictEqual(sb.contexts.length, 2, 'no context was prebuilt after the over');
  const pre = sb.contexts[1];
  assert.ok(o1.ctx.closed, 'the used context was not closed');
  assert.strictEqual(pre.sinkId, RIG, 'the prebuilt context has no sink yet');
  const o2 = await sb.over();
  assert.strictEqual(o2.ctx, pre, 'over 2 did not use the prebuilt context');
  assert.strictEqual(sb.contexts.length, 2, 'over 2 built another context on the start path');
  await sb.waitOverEnd();
  await sb.waitIdleRebuild();
  const o3 = await sb.over();
  assert.ok(o3.ctx !== o2.ctx && o3.ctx !== o1.ctx, 'over 3 reused an old context');
  await sb.waitOverEnd();
});

test('the prebuild is off the transmit start path: over 2 starts without waiting for a device open', async () => {
  const sb = sandbox();
  const o1 = await sb.over();
  // Over 1 builds on demand (as before #1196) and pays the device open.
  assert.ok(o1.startMs >= SINK_OPEN_MS - 10, 'over 1 start ' + o1.startMs + ' ms: the fake device open did not run');
  await sb.waitOverEnd();
  await sb.waitIdleRebuild();
  const o2 = await sb.over();
  assert.ok(o2.startMs < SINK_OPEN_MS / 2, 'over 2 waited ' + o2.startMs + ' ms on the start path (device open is ' + SINK_OPEN_MS + ' ms)');
  await sb.waitOverEnd();
});

test('nothing is opened before the first over, and a devicechange then does nothing', async () => {
  const sb = sandbox();
  assert.strictEqual(sb.contexts.length, 0, 'a context was opened at start-up');
  sb.deviceListeners.forEach((fn) => fn());
  await sleep(TxAudioContext.REFRESH_AFTER_TROUBLE_MS + 50);
  assert.strictEqual(sb.contexts.length, 0, 'a devicechange opened an output for an operator who never transmitted');
});

test('a devicechange while idle rebuilds the output before the next over', async () => {
  const sb = sandbox();
  await sb.over();
  await sb.waitOverEnd();
  await sb.waitIdleRebuild();
  const pre = sb.contexts[sb.contexts.length - 1];
  assert.ok(sb.deviceListeners.length > 0, 'no devicechange listener');
  sb.deviceListeners.forEach((fn) => fn());
  await sleep(TxAudioContext.REFRESH_AFTER_TROUBLE_MS + SINK_OPEN_MS + 80);
  assert.ok(pre.closed, 'the output was not reopened after a devicechange');
  const o = await sb.over();
  assert.notStrictEqual(o.ctx, pre);
  assert.strictEqual(o.ctx.sinkId, RIG);
  assert.ok(sb.logs.some((l) => /devicechange/.test(l)), 'no log line names the reason');
  await sb.waitOverEnd();
});

test('a statechange away from running during an over never cuts that over; the next over is fresh', async () => {
  const sb = sandbox();
  sb.ctx.window.api.jtcatTxComplete = () => {};
  const p = sb.ctx.playJtcatTxAudio({ samples: new Array(2400).fill(0), offsetMs: 500 }); // 0.2 s
  await p;
  const playing = sb.starts[0].ctx;
  playing.setState('interrupted');
  assert.ok(!playing.closed, 'the playing over was closed mid-message');
  await sleep(400);
  await sb.waitIdleRebuild();
  const o2 = await sb.over();
  assert.notStrictEqual(o2.ctx, playing);
  await sb.waitOverEnd();
});

test('Tune and an over share the context; neither closes it under the other', async () => {
  const sb = sandbox();
  await sb.ctx.startJtcatTuneAudio();
  const tuneCtx = sb.contexts[0];
  assert.ok(tuneCtx && tuneCtx.toneOn, 'Tune did not start its tone');
  const o = await sb.over();
  assert.strictEqual(o.ctx, tuneCtx, 'the over opened a second output while Tune holds one');
  await sb.waitOverEnd();
  await sb.waitIdleRebuild();
  assert.ok(!tuneCtx.closed, 'the over end closed the context the Tune tone is playing on');
  sb.handlers.tuneStop();
  await sb.waitIdleRebuild();
  assert.ok(tuneCtx.closed, 'the context was not renewed after Tune stopped');
  const o2 = await sb.over();
  assert.notStrictEqual(o2.ctx, tuneCtx);
  await sb.waitOverEnd();
});

test('a Tune stopped while it was starting does not hold the context', async () => {
  const sb = sandbox();
  const p = sb.ctx.startJtcatTuneAudio();
  sb.handlers.tuneStop();
  await p;
  assert.ok(!sb.contexts.some((c) => c.toneOn), 'a tone plays after its stop');
  await sb.over();
  await sb.waitOverEnd();
  await sb.waitIdleRebuild();
  assert.ok(sb.contexts[0].closed, 'the cancelled Tune left the context held');
});

test('a Halt mid-over releases the context and the next over is fresh', async () => {
  const sb = sandbox();
  await sb.ctx.playJtcatTxAudio({ samples: new Array(24000).fill(0), offsetMs: 500 }); // 2 s
  const playing = sb.starts[0].ctx;
  sb.handlers.abort('Halt TX');
  await sb.waitIdleRebuild();
  assert.ok(playing.closed, 'the halted over left its context open and held');
  const o2 = await sb.over();
  assert.notStrictEqual(o2.ctx, playing);
  await sb.waitOverEnd();
});

test('a refused over (configured output will not open) does not leave the context held', async () => {
  const sb = sandbox({ sinkFails: true });
  await sb.over();
  assert.strictEqual(sb.starts.length, 0, 'audio played after the refusal');
  assert.strictEqual(sb.completes.length, 1, 'PTT not dropped on the refusal');
  await sb.waitIdleRebuild();
  assert.ok(sb.contexts[0].closed, 'the refused over left the context held');
});

(async () => {
  for (const t of pending) await t();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
