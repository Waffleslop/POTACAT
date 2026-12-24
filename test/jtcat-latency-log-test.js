'use strict';
// #1232: every JTCAT audio latency change, and the value a new engine starts
// with, goes to the session log. Logging only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Ft8Engine } = require('../lib/ft8-engine');
const L = require('../lib/jtcat-latency-log');

function decodeCycle(e, dt) {
  e._onWorkerMessage({ type: 'decode-result', results: [0, 1, 2, 3].map((i) => ({ dt, snr: -10, freq: 1000 + i * 50, text: 'CQ K1ABC FN42' })) });
}

test('the engine says what the latency was before an automatic change', () => {
  const e = new Ft8Engine();
  e._audioLatencyAuto = true;
  e._audioLatencyMs = 200;
  const evts = [];
  e.on('audio-latency-changed', (d) => evts.push(d));
  e.on('decode', () => {});
  for (let i = 0; i < 3; i++) decodeCycle(e, 0.88);
  assert.strictEqual(evts.length, 1);
  assert.deepStrictEqual(evts[0], { ms: 880, auto: true, from: 200, reason: 'decodes' });
});

test('a clock-step reset says so, with the old value', () => {
  const e = new Ft8Engine();
  e._running = true;
  e._audioLatencyAuto = true;
  e._audioLatencyMs = 1880;
  let evt = null;
  e.on('audio-latency-changed', (d) => { evt = d; });
  e.on('status', () => {});
  e.reBaseline();
  assert.deepStrictEqual(evt, { ms: 0, auto: true, from: 1880, reason: 'rebaseline' });
});

test('the log lines read plainly', () => {
  assert.strictEqual(L.latencyChangeLine({ from: 200, ms: 1880, reason: 'decodes' }),
    'JTCAT audio latency (auto): +200 ms -> +1880 ms, measured from decodes');
  assert.strictEqual(L.latencyChangeLine({ from: 1880, ms: 0, reason: 'rebaseline' }),
    'JTCAT audio latency (auto): +1880 ms -> 0 ms, reset after a clock step');
  assert.strictEqual(L.latencyChangeLine({ ms: -150 }),
    'JTCAT audio latency (auto): unknown -> -150 ms, measured from decodes');
  assert.strictEqual(L.latencyStartLine({ manual: true, ms: 300 }), 'JTCAT audio latency: pinned at +300 ms (manual)');
  assert.strictEqual(L.latencyStartLine({ manual: false, ms: 880 }), 'JTCAT audio latency (auto): starting at +880 ms (saved)');
  assert.strictEqual(L.latencyStartLine({ manual: false, ms: 1880 }),
    'JTCAT audio latency (auto): starting at 0 ms; the saved +1880 ms is past the 1000 ms limit');
  assert.strictEqual(L.latencyStartLine({ manual: false }), 'JTCAT audio latency (auto): starting at 0 ms');
});

test('main.js writes the change and the start value to the session log', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /if \(auto\) sendCatLog\(JtcatLatencyLog\.latencyChangeLine\(evt\)\)/);
  assert.match(src, /sendCatLog\(JtcatLatencyLog\.latencyStartLine\(\{ manual: true/);
  assert.match(src, /sendCatLog\(JtcatLatencyLog\.latencyStartLine\(\{ manual: false/);
});
