#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// #1177: phone voice over the Icom network reached the radio stream at about
// 63% of real time; the voice pump filled the rest with silence. #1184 counts
// that in main. This test covers the next step and the TX Level slider:
//   - the bridge's TX worklet is gated to transmit and answers a count
//     ('mark') so each over logs what the worklet rendered and what reached
//     the bridge window, with a verdict (lib/voice-tap-stats.js);
//   - the ECHOCAT Web "TX Level" slider changes the audio sent, not only the
//     meter, with one level rule shared with the shack TX Drive
//     (lib/tx-level.js), never louder than the operator set it.
// Run: node test/voice-tx-tap-1177-test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const read = (p) => readSrc(path.join(ROOT, p)).replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}

// ---------------------------------------------------------------- TX level
const TxLevel = require('../lib/tx-level');

test('TX level: percent to gain, 0-200 %, linear', () => {
  assert.strictEqual(TxLevel.gain(100), 1);
  assert.strictEqual(TxLevel.gain(50), 0.5);
  assert.strictEqual(TxLevel.gain(0), 0);
  assert.strictEqual(TxLevel.gain(200), 2);
  assert.strictEqual(TxLevel.gain('75'), 0.75);
});

test('TX level: never louder than the operator set (clamped; junk is unity)', () => {
  assert.strictEqual(TxLevel.gain(250), 2);
  assert.strictEqual(TxLevel.gain(-10), 0);
  for (const junk of [undefined, null, NaN, 'abc', '', Infinity, {}]) {
    assert.strictEqual(TxLevel.gain(junk), 1, String(junk));
  }
});

test('TX level: the raw mic at 100 %, the leveled track otherwise, raw when there is no graph', () => {
  const raw = { id: 'raw' }, lev = { id: 'leveled' };
  assert.strictEqual(TxLevel.micSendTrack(100, raw, lev), raw);
  assert.strictEqual(TxLevel.micSendTrack(50, raw, lev), lev);
  assert.strictEqual(TxLevel.micSendTrack(150, raw, lev), lev);
  assert.strictEqual(TxLevel.micSendTrack(0, raw, lev), lev);
  assert.strictEqual(TxLevel.micSendTrack(50, raw, null), raw);
  assert.strictEqual(TxLevel.micSendTrack('junk', raw, lev), raw);
  assert.strictEqual(TxLevel.canLevel(null), false);
  assert.strictEqual(TxLevel.canLevel(lev), true);
});

test('ECHOCAT Web: the TX Level slider sets the gain of the track that is SENT', () => {
  const js = read('renderer/remote.js');
  // The gain node feeds a MediaStreamDestination whose track is the leveled mic.
  assert.ok(/txGainNode\.connect\(txLevelDest\)/.test(js), 'txGainNode must feed the sent track');
  assert.ok(/txLevelTrack = txLevelDest\.stream\.getAudioTracks\(\)\[0\]/.test(js));
  // The sender gets the track micSendTrack() picks, not always the raw mic.
  assert.ok(/pc\.addTrack\(track\.kind === 'audio' \? \(micSendTrack\(\) \|\| track\) : track, localAudioStream\)/.test(js),
    'pc.addTrack must use micSendTrack()');
  assert.ok(/return TxLevel\.micSendTrack\(txLevelPct\(\), raw, txLevelTrack\)/.test(js));
  // Moving the slider changes the gain AND swaps the sender's track when needed.
  const handler = js.slice(js.indexOf("rcTxGain.addEventListener('input'"), js.indexOf("rcTxGain.addEventListener('input'") + 300);
  assert.ok(/txGainNode\.gain\.value = TxLevel\.gain\(pct\)/.test(handler), handler);
  assert.ok(/applyTxLevelRoute\(\)/.test(handler), handler);
  // A macro or the speaker mic keeps its own track, and gives the mic back through the same route.
  assert.ok(/if \(t !== raw && t !== txLevelTrack\) return;/.test(js));
  assert.ok(/replaceTrack\(ssbOrigTrack\)\.then\(applyTxLevelRoute\)/.test(js));
  assert.ok(/replaceTrack\(smOriginalTrack\)\.then\(applyTxLevelRoute\)/.test(js));
  // The old comment that called the chain meter-only is gone.
  assert.ok(!/metering only, audio sent via WebRTC track/.test(js));
});

test('ECHOCAT Web: tx-level.js is inlined into the page', () => {
  assert.ok(read('renderer/remote.html').includes('<!-- tx-level-js -->'));
  assert.ok(read('lib/remote-server.js').includes("['tx-level-js', 'tx-level.js']"));
});

test('the shack TX Drive uses the same level rule', () => {
  const html = read('renderer/remote-audio.html');
  assert.ok(html.includes('<script src="../lib/tx-level.js"></script>'));
  assert.ok(/const g = TxLevel\.gain\(_txDrivePct\);/.test(html));
});

// ---------------------------------------------------------------- the worklet
function loadWorklet() {
  let Cls = null;
  const ctx = {
    AudioWorkletProcessor: class { constructor() { this.port = { onmessage: null, posted: [], postMessage(m) { this.posted.push(m); } }; } },
    registerProcessor: (_n, c) => { Cls = c; },
    ArrayBuffer, Float32Array,
  };
  vm.createContext(ctx);
  vm.runInContext(read('renderer/dax-tx-worklet.js'), ctx);
  return Cls;
}
const quantum = () => [[new Float32Array(128).fill(0.1)]];

test('worklet: ungated (the VFO window) posts every quantum, as before', () => {
  const W = loadWorklet();
  const w = new W({});
  for (let i = 0; i < 10; i++) w.process(quantum());
  assert.strictEqual(w.port.posted.length, 10);
  assert.ok(w.port.posted.every((m) => m instanceof Float32Array || ArrayBuffer.isView(m)));
});

test('worklet: gated (the ECHOCAT bridge) posts only while open', () => {
  const W = loadWorklet();
  const w = new W({ processorOptions: { gated: true, open: false } });
  for (let i = 0; i < 5; i++) w.process(quantum());
  assert.strictEqual(w.port.posted.length, 0, 'nothing while receiving');
  w.port.onmessage({ data: { type: 'gate', open: true } });
  for (let i = 0; i < 7; i++) w.process(quantum());
  w.port.onmessage({ data: { type: 'gate', open: false } });
  for (let i = 0; i < 5; i++) w.process(quantum());
  assert.strictEqual(w.port.posted.length, 7);
  const opened = new W({ processorOptions: { gated: true, open: true } });
  opened.process(quantum());
  assert.strictEqual(opened.port.posted.length, 1, 'built during TX: open from the start');
});

test('worklet: a mark is answered with quanta rendered and posted', () => {
  const W = loadWorklet();
  const w = new W({ processorOptions: { gated: true, open: false } });
  for (let i = 0; i < 4; i++) w.process(quantum());
  w.port.onmessage({ data: { type: 'gate', open: true } });
  for (let i = 0; i < 6; i++) w.process(quantum());
  w.process([[]]); // a quantum with no input: rendered, not posted
  w.port.onmessage({ data: { type: 'mark', id: '1:end' } });
  const m = w.port.posted[w.port.posted.length - 1];
  assert.deepStrictEqual({ ...m }, { type: 'mark', id: '1:end', quanta: 11, posted: 6 });
});

// ---------------------------------------------------------------- the bridge count
// Run the bridge's tap block and its worklet message handler against the real
// worklet, with a fake clock, and check the one status it sends per over.
function bridgeHarness() {
  const html = read('renderer/remote-audio.html');
  const a = html.indexOf('// --- Per-over count of the TX tap (#1177)');
  const b = html.indexOf('// Live update', a);
  assert.ok(a > 0 && b > a, 'tap block not found');
  const h0 = html.indexOf('_daxTxNode.port.onmessage = (ev) => {');
  const h1 = html.indexOf('\n  };\n', h0);
  assert.ok(h0 > 0 && h1 > h0, 'worklet message handler not found');
  const handlerSrc = html.slice(h0 + '_daxTxNode.port.onmessage = '.length, h1 + 4);
  const W = loadWorklet();
  const sent = [], chunks = [], fromWorklet = [];
  const clock = { t: 0 };
  const ctx = {
    performance: { now: () => clock.t },
    window: { api: { sendAudioStatus: (s) => sent.push(s), daxTxChunk: (c) => chunks.push(c) } },
    Map, Number, String, Math,
  };
  vm.createContext(ctx);
  vm.runInContext('let kiwiTxMuted = false; let _daxTxNode = null; let _daxTxCtx = { sampleRate: 24000 };\n'
    + html.slice(a, b) + '\nvar __handler = ' + handlerSrc + ';', ctx);
  const worklet = new W({ processorOptions: { gated: true, open: false } });
  // bridge -> worklet is immediate; worklet -> bridge is queued (delivered by deliver()).
  worklet.port.postMessage = (m) => fromWorklet.push(m);
  vm.runInContext('_daxTxNode = { port: { postMessage: (m) => __toWorklet(m) } };', Object.assign(ctx, { __toWorklet: (m) => worklet.port.onmessage({ data: m }) }));
  const api = {
    sent, chunks,
    tx(on) { vm.runInContext(`{ const was = kiwiTxMuted; kiwiTxMuted = ${on}; if (was !== kiwiTxMuted) _tapTxEdge(kiwiTxMuted); }`, ctx); },
    render(n) { for (let i = 0; i < n; i++) { worklet.process(quantum()); clock.t += 128 / 24; } },
    deliver(n) { for (let i = 0; i < n && fromWorklet.length; i++) ctx.__handler({ data: fromWorklet.shift() }); },
    deliverAll() { api.deliver(Infinity); },
    advance(ms) { clock.t += ms; },
  };
  return api;
}

test('bridge: a full-rate over is reported as full rate', () => {
  const h = bridgeHarness();
  h.tx(true); h.deliverAll();
  for (let i = 0; i < 20; i++) { h.render(94); h.deliverAll(); } // ~10 s
  h.tx(false); h.deliverAll();
  assert.strictEqual(h.sent.length, 1);
  const t = h.sent[0].txTap;
  assert.strictEqual(t.rendered, 1880);
  assert.strictEqual(t.posted, 1880);
  assert.strictEqual(t.delivered, 1880);
  assert.strictEqual(h.chunks.length, 1880);
  const { voiceTapOverSummary } = require('../lib/voice-tap-stats');
  assert.strictEqual(voiceTapOverSummary(t).verdict, 'full');
});

test('bridge: a message backlog shows as audio arriving after release', () => {
  const h = bridgeHarness();
  h.tx(true); h.deliverAll();
  for (let i = 0; i < 20; i++) { h.render(94); h.deliver(59); } // the window keeps up with ~63%
  h.tx(false);
  h.deliverAll(); // the backlog, then the end count
  const t = h.sent[0].txTap;
  assert.strictEqual(t.rendered, 1880);
  assert.strictEqual(t.delivered, 20 * 59);
  assert.strictEqual(t.late, 1880 - 20 * 59);
  assert.strictEqual(h.chunks.length, 20 * 59, 'late audio is never forwarded after release');
  const { voiceTapOverSummary } = require('../lib/voice-tap-stats');
  assert.strictEqual(voiceTapOverSummary(t).verdict, 'backlog');
});

test('bridge: an audio engine that renders short is told apart from a backlog', () => {
  const h = bridgeHarness();
  h.tx(true); h.deliverAll();
  for (let i = 0; i < 20; i++) { h.render(59); h.advance(35 * 128 / 24); h.deliverAll(); } // 63% of quanta rendered in real time
  h.tx(false); h.deliverAll();
  const t = h.sent[0].txTap;
  assert.strictEqual(t.rendered, 20 * 59);
  assert.strictEqual(t.late, 0);
  const { voiceTapOverSummary } = require('../lib/voice-tap-stats');
  const s = voiceTapOverSummary(t);
  assert.strictEqual(s.verdict, 'render');
  assert.ok(s.renderedPct >= 60 && s.renderedPct <= 66, String(s.renderedPct));
});

test('bridge: the worklet posts nothing while receiving', () => {
  const h = bridgeHarness();
  h.render(500); h.deliverAll();
  assert.strictEqual(h.chunks.length, 0);
  assert.strictEqual(h.sent.length, 0);
});

test('bridge wiring: gated worklet, edges from onTxState, main logs the line', () => {
  const html = read('renderer/remote-audio.html');
  assert.ok(/new AudioWorkletNode\(_daxTxCtx, 'dax-tx-processor', \{ processorOptions: \{ gated: true, open: !!kiwiTxMuted \} \}\)/.test(html));
  assert.ok(/if \(wasMuted !== kiwiTxMuted\) _tapTxEdge\(kiwiTxMuted\);/.test(html));
  const main = read('main.js');
  assert.ok(/require\('\.\.?\/lib\/voice-tap-stats'\)/.test(main));
  assert.ok(/if \(status\.txTap && typeof status\.txTap === 'object'\) \{\n\s+sendCatLog\(`\[Echo CAT Audio\] \$\{voiceTapOverSummary\(status\.txTap\)\.line\}`\);/.test(main));
});

// ---------------------------------------------------------------- the line
const { voiceTapOverSummary } = require('../lib/voice-tap-stats');

test('summary line: the numbers of an over like the report (63% rendered)', () => {
  const s = voiceTapOverSummary({ wallMs: 12500, sampleRate: 24000, quantum: 128, rendered: 1480, posted: 1480, delivered: 1478, late: 2, endLagMs: 4 });
  assert.strictEqual(s.verdict, 'render');
  assert.ok(s.line.startsWith('TX tap (#1177): 12.50 s held; worklet rendered 1480 quanta (63% of real time at 24000 Hz), 1480 with input;'), s.line);
  assert.ok(/bridge forwarded 1478 \(63%\), 2 arrived after release; message lag at release 4 ms\./.test(s.line), s.line);
});

test('summary line: no input, and short overs', () => {
  assert.strictEqual(voiceTapOverSummary({ wallMs: 10000, rendered: 1875, posted: 900, delivered: 900 }).verdict, 'input');
  assert.strictEqual(voiceTapOverSummary({ wallMs: 200, rendered: 10, posted: 10, delivered: 10 }).verdict, 'short');
});

test('summary line: never NaN or Infinity', () => {
  for (const s of [{}, null, { wallMs: 0 }, { wallMs: 'x', rendered: -3 }]) {
    const out = voiceTapOverSummary(s);
    assert.ok(!/NaN|Infinity/.test(out.line), out.line);
  }
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
