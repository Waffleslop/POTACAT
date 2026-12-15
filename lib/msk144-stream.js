'use strict';
/**
 * MSK144 streaming receive and transmit audio (#685). Pure: no timers, no
 * worker, no Electron.
 *
 * Receive: WSJT-X decodes MSK144 while the cycle is still running. Its
 * hspec() hands mskrtd() the last 7168 samples (0.597 s) every half block,
 * counting samples from the start of the T/R cycle, so a block never spans
 * two cycles and `tsec` (seconds into the cycle at the block's first sample)
 * is exact (WSJT-X lib/hspec.f90:91-99). Msk144Stream does the same with the
 * audio the engine is fed: it anchors each cycle on the (latency-corrected)
 * clock, then counts samples.
 *
 * Transmit: the 72 ms frame (or 20 ms Sh frame) repeats without a gap for
 * the whole transmission (WSJT-X protocols.adoc:379-381). msk144Waveform()
 * renders it with one running phase accumulator, so the phase is continuous
 * across frame joins (MSK is constant envelope; a phase jump would splatter).
 */

const SAMPLE_RATE = 12000;
const NZ = 7168;
const HALF = 3584;
const SAMPLES_PER_TONE = 6;        // 2000 baud at 12 kHz: 0.5 ms per tone
const TONE0_HZ = 1000;             // tone 0
const TONE1_HZ = 2000;             // tone 1 (WSJT-X mainwindow.cpp:12760-12767)
const GAP_REANCHOR_SAMPLES = 3000; // 0.25 s: a capture gap or stall, re-place on the clock

class Msk144Stream {
  constructor(opts = {}) {
    this.setCycleSec(opts.cycleSec || 15);
  }

  setCycleSec(sec) {
    const s = Number(sec) === 30 ? 30 : 15;
    if (s === this.cycleSec) return;
    this.cycleSec = s;
    this._buf = new Float32Array(s * SAMPLE_RATE + NZ);
    this.reset();
  }

  /** Forget the cycle in progress (mode or period change, transmit start). */
  reset() {
    this.periodStartMs = null;
    this.k = 0;
    this._nextEnd = NZ;
    if (this._buf) this._buf.fill(0);
  }

  _startPeriod(periodStartMs) {
    this.periodStartMs = periodStartMs;
    this.k = 0;
    this._nextEnd = NZ;
    this._buf.fill(0);
  }

  /**
   * Append audio. `endMs` is the clock time of the sample just after the last
   * one in `samples` (now, less the audio pipeline latency). Returns the
   * blocks now complete: [{ samples: Int16Array(7168), tsec, periodStartMs }].
   */
  push(samples, endMs) {
    const out = [];
    if (!samples || !samples.length || !Number.isFinite(endMs)) return out;
    const cycleMs = this.cycleSec * 1000;
    const n = samples.length;
    const startMs = endMs - (n * 1000) / SAMPLE_RATE;
    let i = 0;
    while (i < n) {
      const tMs = startMs + (i * 1000) / SAMPLE_RATE;
      const period = Math.floor(tMs / cycleMs) * cycleMs;
      if (this.periodStartMs !== period) {
        if (this.periodStartMs === null || period > this.periodStartMs) {
          this._startPeriod(period);
          this.k = Math.max(0, Math.round(((tMs - period) * SAMPLE_RATE) / 1000));
          // Joining mid-cycle: the first block starts on the 3584 grid at or
          // after the first sample we have, so it is never half empty.
          this._nextEnd = Math.ceil(this.k / HALF) * HALF + NZ;
        } else {
          // The clock stepped backwards: start over on the new period.
          this._startPeriod(period);
        }
      } else {
        const expect = Math.round(((tMs - period) * SAMPLE_RATE) / 1000);
        if (Math.abs(expect - this.k) > GAP_REANCHOR_SAMPLES) {
          if (expect > this.k) this._buf.fill(0, this.k, Math.min(expect, this._buf.length));
          this.k = Math.max(0, expect);
          while (this._nextEnd <= this.k - HALF) this._nextEnd += HALF;
        }
      }
      // Copy up to the end of this period.
      const periodEndSample = this.cycleSec * SAMPLE_RATE;
      const room = Math.max(0, periodEndSample - this.k);
      const take = Math.min(n - i, room);
      if (take <= 0) {
        // Past the nominal period end but the clock still says this period:
        // drop the excess (it belongs to no complete block).
        const nextT = this.periodStartMs + cycleMs;
        const skip = Math.max(1, Math.ceil(((nextT - tMs) * SAMPLE_RATE) / 1000));
        i += skip;
        continue;
      }
      this._buf.set(samples.subarray(i, i + take), this.k);
      this.k += take;
      i += take;
      while (this.k >= this._nextEnd) {
        const b = this._block(this._nextEnd);
        if (b) out.push(b);
        this._nextEnd += HALF;
      }
    }
    return out;
  }

  _block(end) {
    const start = end - NZ;
    const s16 = new Int16Array(NZ);
    let a1 = 0, a2 = 0;
    for (let j = 0; j < NZ; j++) {
      let v = Math.round(this._buf[start + j] * 32767);
      if (v > 32767) v = 32767; else if (v < -32768) v = -32768;
      s16[j] = v;
      if (j < HALF) a1 += Math.abs(v); else a2 += Math.abs(v);
    }
    // hspec.f90: a block with a silent half is not analysed.
    if (a1 === 0 || a2 === 0) return null;
    return { samples: s16, tsec: start / SAMPLE_RATE, periodStartMs: this.periodStartMs };
  }
}

/**
 * Transmit audio for one MSK144 transmission at 12 kHz.
 * tones: 144 (or 40 for Sh) values 0/1. durationSec: how long to send.
 * The frame repeats from the first sample; the phase runs on across joins.
 * A 2 ms raised-cosine ramp at each end keeps the key clicks off.
 */
function msk144Waveform(tones, durationSec, opts = {}) {
  const sr = opts.sampleRate || SAMPLE_RATE;
  const amp = opts.amplitude != null ? opts.amplitude : 1.0;
  if (!Array.isArray(tones) && !(tones && tones.length)) return new Float32Array(0);
  const nt = tones.length;
  const n = Math.max(0, Math.round(durationSec * sr));
  const out = new Float32Array(n);
  const spt = (SAMPLES_PER_TONE * sr) / SAMPLE_RATE; // samples per tone at this rate
  const twoPi = 2 * Math.PI;
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = tones[Math.floor(i / spt) % nt] ? TONE1_HZ : TONE0_HZ;
    out[i] = amp * Math.sin(phase);
    phase += (twoPi * t) / sr;
    if (phase > twoPi) phase -= twoPi;
  }
  const ramp = Math.min(Math.round(0.002 * sr), Math.floor(n / 2));
  for (let i = 0; i < ramp; i++) {
    const g = 0.5 * (1 - Math.cos((Math.PI * i) / ramp));
    out[i] *= g;
    out[n - 1 - i] *= g;
  }
  return out;
}

/**
 * How long one transmission lasts. Audio lands 0.5 s into the cycle (every
 * TX path pads to slot + 500 ms, as for FT8) and stops TX_TAIL_SEC before the
 * cycle ends, leaving room for the audio pipeline (up to about 0.6 s) and the
 * T/R changeover before the other station's cycle. WSJT-X stops 0.5 s before
 * the end (Modulator.cpp:278-281).
 */
const TX_LEAD_SEC = 0.5;
const TX_TAIL_SEC = 0.7;
function txDurationSec(cycleSec) {
  return Math.max(1, cycleSec - TX_LEAD_SEC - TX_TAIL_SEC);
}

module.exports = {
  Msk144Stream, msk144Waveform, txDurationSec,
  SAMPLE_RATE, NZ, HALF, TONE0_HZ, TONE1_HZ, SAMPLES_PER_TONE, TX_LEAD_SEC, TX_TAIL_SEC,
};
