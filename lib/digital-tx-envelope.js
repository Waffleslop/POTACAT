'use strict';
// The audio POTACAT sends to a radio directly: its level and peak limit
// (conditionDirectTxAudio), and facts about one digital transmission (length
// against the mode, peak, RMS, silences) for the CAT log line.

const DIRECT_TX_PEAK_LIMIT = 0.95;

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function coerceTxFloat32(samples) {
  if (samples instanceof Float32Array) return samples;
  const length = samples && typeof samples.length === 'number' ? samples.length : 0;
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const v = Number(samples[i]);
    out[i] = Number.isFinite(v) ? v : 0;
  }
  return out;
}

function conditionDirectTxAudio(samples, gainLevel, peakLimit = DIRECT_TX_PEAK_LIMIT) {
  const src = coerceTxFloat32(samples);
  const gain = clampNumber(gainLevel, 0, 1, 1);
  const limit = clampNumber(peakLimit, 0.01, 1, DIRECT_TX_PEAK_LIMIT);
  const out = new Float32Array(src.length);
  let inputPeak = 0;
  let outputPeak = 0;
  let inputSumSq = 0;
  let outputSumSq = 0;
  let limited = 0;

  for (let i = 0; i < src.length; i++) {
    const input = Number.isFinite(src[i]) ? src[i] : 0;
    const absIn = Math.abs(input);
    if (absIn > inputPeak) inputPeak = absIn;
    inputSumSq += input * input;

    let output = input * gain;
    if (output > limit) {
      output = limit;
      limited++;
    } else if (output < -limit) {
      output = -limit;
      limited++;
    }

    out[i] = output;
    const absOut = Math.abs(output);
    if (absOut > outputPeak) outputPeak = absOut;
    outputSumSq += output * output;
  }

  const len = src.length || 1;
  return {
    samples: out,
    gain,
    peakLimit: limit,
    inputPeak,
    outputPeak,
    inputRms: Math.sqrt(inputSumSq / len),
    outputRms: Math.sqrt(outputSumSq / len),
    limited,
  };
}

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

module.exports = { conditionDirectTxAudio, analyzeDigitalTxEnvelope, formatDigitalTxEnvelopeStats, formatDirectTxAudioStats };
