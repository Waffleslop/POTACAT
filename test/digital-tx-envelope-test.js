'use strict';
// The level, peak limit and facts of audio sent straight to a radio
// (lib/digital-tx-envelope.js). Run: node --test test/digital-tx-envelope-test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const T = require('../lib/digital-tx-envelope');

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);

test('gain, then the peak limit; the caller\'s samples are left alone', () => {
  const src = Float32Array.from([0, 0.5, -0.5, 1, -1]);
  const r = T.conditionDirectTxAudio(src, 0.5, 0.4);
  [0, 0.25, -0.25, 0.4, -0.4].forEach((v, i) => near(r.samples[i], v));
  assert.equal(r.limited, 2);
  near(r.inputPeak, 1);
  near(r.outputPeak, 0.4);
  near(r.inputRms, Math.sqrt(2.5 / 5));
  assert.deepEqual([...src], [0, 0.5, -0.5, 1, -1]);
});

test('no limit given: 0.95; a bad gain is 1, a gain above 1 is 1; plain arrays, bad samples and no samples', () => {
  const r = T.conditionDirectTxAudio([1, NaN, 'x'], undefined);
  near(r.samples[0], 0.95);
  assert.deepEqual([r.samples[1], r.samples[2], r.gain, r.peakLimit], [0, 0, 1, 0.95]);
  assert.equal(T.conditionDirectTxAudio([1], 5, 1).gain, 1);
  assert.equal(T.conditionDirectTxAudio(null, 1).samples.length, 0);
  assert.match(T.formatDirectTxAudioStats(r), /^gain=1\.000 peak 1\.000->0\.950 .*limited=1$/);
});

test('one FT8 transmission: its length against the mode, and its silences', () => {
  const s = new Float32Array(151680).fill(0.5);
  s.fill(0, 1200, 2400);
  const e = T.analyzeDigitalTxEnvelope(s, 12000, 'FT8');
  assert.deepEqual([e.sampleDelta, e.peak, e.maxDelta, e.maxZeroRunMs], [0, 0.5, 0.5, 100]);
  assert.match(T.formatDigitalTxEnvelopeStats(e), /^FT8 envelope=151680\/151680 samples \(12\.640s, delta=0\)/);
  assert.equal(T.analyzeDigitalTxEnvelope([], 12000, 'FT4').expectedSamples, 60480);
});
