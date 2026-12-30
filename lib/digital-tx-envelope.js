'use strict';
// Facts about one digital transmission's audio (length against the mode, peak,
// RMS, silences), for the CAT log line. Reads the samples, never changes them.

function analyzeDigitalTxEnvelope(samples, sampleRate = 12000, mode = 'FT8') {
  const src = samples || [];
  const rate = Math.max(1, Math.min(192000, Number(sampleRate) || 12000));
  let peak = 0;
  let sumSq = 0;
  let maxDelta = 0;
  let zeroRun = 0;
  let maxZeroRun = 0;
  let prev = 0;
  for (let i = 0; i < src.length; i++) {
    const v = Number.isFinite(Number(src[i])) ? Number(src[i]) : 0;
    const a = Math.abs(v);
    if (a > peak) peak = a;
    sumSq += v * v;
    if (i > 0) {
      const d = Math.abs(v - prev);
      if (d > maxDelta) maxDelta = d;
    }
    if (a < 1e-6) {
      zeroRun++;
      if (zeroRun > maxZeroRun) maxZeroRun = zeroRun;
    } else {
      zeroRun = 0;
    }
    prev = v;
  }
  const expected = mode === 'FT4' ? 60480 : mode === 'FT2' ? 30240 : 151680;
  const len = src.length || 1;
  return {
    mode,
    sampleRate: rate,
    samples: src.length,
    durationSec: src.length / rate,
    expectedSamples: expected,
    sampleDelta: src.length - expected,
    peak,
    rms: Math.sqrt(sumSq / len),
    maxDelta,
    maxZeroRunMs: maxZeroRun / rate * 1000,
  };
}

function formatDigitalTxEnvelopeStats(stats) {
  return `${stats.mode} envelope=${stats.samples}/${stats.expectedSamples} samples (${stats.durationSec.toFixed(3)}s, delta=${stats.sampleDelta}) peak=${stats.peak.toFixed(3)} rms=${stats.rms.toFixed(3)} maxDelta=${stats.maxDelta.toFixed(3)} zeroRunMax=${stats.maxZeroRunMs.toFixed(1)}ms`;
}

function formatDirectTxAudioStats(shaped) {
  return `gain=${shaped.gain.toFixed(3)} peak ${shaped.inputPeak.toFixed(3)}->${shaped.outputPeak.toFixed(3)} rms ${shaped.inputRms.toFixed(3)}->${shaped.outputRms.toFixed(3)} limited=${shaped.limited}`;
}

module.exports = { analyzeDigitalTxEnvelope, formatDigitalTxEnvelopeStats, formatDirectTxAudioStats };
