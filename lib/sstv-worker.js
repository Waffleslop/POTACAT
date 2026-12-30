'use strict';

// ---------------------------------------------------------------------------
// SSTV Worker — runs in a Worker thread, handles encode + decode
// ---------------------------------------------------------------------------
// Message protocol:
//   IN:  { type: 'encode', imageData, width, height, mode, askedAt }
//   IN:  { type: 'rx-audio', samples }
//   IN:  { type: 'stop' }
//   OUT: { type: 'encode-result', samples, askedAt }
//   OUT: { type: 'rx-vis', mode, modeName, width, height, visCode?, auto?, midLock? }
//   OUT: { type: 'rx-lock-lost', mode, modeName, reason, detail }
//   OUT: { type: 'rx-line', line, totalLines, rgba }
//   OUT: { type: 'rx-image', imageData, width, height, mode }
//   OUT: { type: 'error', message }
// ---------------------------------------------------------------------------

const {
  MODES, VIS_TO_MODE,
  SYNC_FREQ, BLACK_FREQ, WHITE_FREQ, FREQ_RANGE,
  VIS_LEADER_MS, VIS_BREAK_MS, VIS_BIT_MS, VIS_STOP_MS,
  VIS_LEADER_FREQ, VIS_BIT1_FREQ, VIS_BIT0_FREQ,
} = require('./sstv-modes');

const { BiquadBPF, BiquadLPF, ToneEnvelope, SlantRegressor } = require('./sstv-dsp');

let SAMPLE_RATE = 48000;
const TWO_PI = 2 * Math.PI;

// ===== ENCODER =============================================================

let encodePhase = 0;

function appendTone(out, freq, durationMs) {
  const numSamples = Math.round(SAMPLE_RATE * durationMs / 1000);
  const phaseInc = TWO_PI * freq / SAMPLE_RATE;
  for (let i = 0; i < numSamples; i++) {
    out.push(Math.sin(encodePhase));
    encodePhase += phaseInc;
  }
  // Prevent float overflow
  if (encodePhase > TWO_PI * 1000) encodePhase -= TWO_PI * Math.floor(encodePhase / TWO_PI);
}

// A whole scan of `values` lasting exactly scanMs: pixel x gets
// round((x+1)S/n) - round(xS/n) samples, so rounding never accumulates
// (per-pixel rounding made Robot 36's 88 ms Y scan 86.7 ms at 48 kHz).
function appendExactScan(out, values, scanMs) {
  const n = values.length;
  const S = SAMPLE_RATE * scanMs / 1000;
  let prev = 0;
  for (let x = 0; x < n; x++) {
    const end = Math.round((x + 1) * S / n);
    const freq = BLACK_FREQ + (values[x] / 255) * FREQ_RANGE;
    const phaseInc = TWO_PI * freq / SAMPLE_RATE;
    for (let i = prev; i < end; i++) { out.push(Math.sin(encodePhase)); encodePhase += phaseInc; }
    prev = end;
  }
}

// Exact scans (mode.exactScan, or Robot 36/72's chromPorchBefore) vs the old
// per-pixel rounding, kept for Martin and Robot 24.
function isExactScan(mode) { return !!(mode.exactScan || mode.chromPorchBefore); }
function appendScan(out, values, mode, scanMs, pixelMs) {
  if (isExactScan(mode)) { appendExactScan(out, values, scanMs); return; }
  for (const v of values) appendPixelTone(out, v, pixelMs);
}

function appendPixelTone(out, value, pixelMs) {
  // value: 0-255, maps to BLACK_FREQ (1500) - WHITE_FREQ (2300)
  const freq = BLACK_FREQ + (value / 255) * FREQ_RANGE;
  appendTone(out, freq, pixelMs);
}

function encodeVIS(out, visCode) {
  // Leader: 300ms of 1900 Hz
  appendTone(out, VIS_LEADER_FREQ, VIS_LEADER_MS);
  // Break: 10ms of 1200 Hz
  appendTone(out, SYNC_FREQ, VIS_BREAK_MS);
  // Leader again: 300ms of 1900 Hz
  appendTone(out, VIS_LEADER_FREQ, VIS_LEADER_MS);

  // Start bit: 30ms of 1200 Hz
  appendTone(out, SYNC_FREQ, VIS_BIT_MS);

  // 7 data bits, LSB first
  let parity = 0;
  for (let bit = 0; bit < 7; bit++) {
    const b = (visCode >> bit) & 1;
    parity ^= b;
    appendTone(out, b ? VIS_BIT1_FREQ : VIS_BIT0_FREQ, VIS_BIT_MS);
  }
  // Even parity bit
  appendTone(out, parity ? VIS_BIT1_FREQ : VIS_BIT0_FREQ, VIS_BIT_MS);

  // Stop bit: 30ms of 1200 Hz
  appendTone(out, SYNC_FREQ, VIS_STOP_MS);
}

// Mean absolute horizontal pixel-to-pixel difference, summed over
// R/G/B channels. Used as a "sharpness" metric to gate YCbCr two-
// pass replay: a resample that smears edges reduces this score; a
// crisp decode preserves it. Skip the alpha channel.
function _horizSharpness(rgba, w, h) {
  if (!rgba || w < 2 || h < 1) return 0;
  let sum = 0;
  let n = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w - 1; x++) {
      const i = (y * w + x) * 4;
      sum += Math.abs(rgba[i] - rgba[i + 4]);
      sum += Math.abs(rgba[i + 1] - rgba[i + 5]);
      sum += Math.abs(rgba[i + 2] - rgba[i + 6]);
      n += 3;
    }
  }
  return n === 0 ? 0 : sum / n;
}

// RGB to YCbCr (ITU-R BT.601)
function rgbToYCbCr(r, g, b) {
  const y  = 0.299 * r + 0.587 * g + 0.114 * b;
  const cb = 128 - 0.169 * r - 0.331 * g + 0.500 * b;
  const cr = 128 + 0.500 * r - 0.419 * g - 0.081 * b;
  return [
    Math.max(0, Math.min(255, Math.round(y))),
    Math.max(0, Math.min(255, Math.round(cb))),
    Math.max(0, Math.min(255, Math.round(cr))),
  ];
}

function scaleImageToMode(imageData, srcW, srcH, dstW, dstH) {
  // Simple bilinear-ish nearest-neighbor scale to mode resolution
  const dst = new Uint8ClampedArray(dstW * dstH * 4);
  const xRatio = srcW / dstW;
  const yRatio = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(Math.floor(y * yRatio), srcH - 1);
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(Math.floor(x * xRatio), srcW - 1);
      const si = (sy * srcW + sx) * 4;
      const di = (y * dstW + x) * 4;
      dst[di]     = imageData[si];
      dst[di + 1] = imageData[si + 1];
      dst[di + 2] = imageData[si + 2];
      dst[di + 3] = 255;
    }
  }
  return dst;
}

function encodeMartinLine(out, pixels, mode, y) {
  const w = mode.width;
  // Sync pulse
  appendTone(out, SYNC_FREQ, mode.syncMs);
  // Porch
  appendTone(out, BLACK_FREQ, mode.porchMs);
  // Three color channels in GBR order
  for (const ch of mode.channelOrder) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      appendPixelTone(out, pixels[idx + ch], mode.pixelMs);
    }
    // Separator after each channel
    appendTone(out, BLACK_FREQ, mode.separatorMs);
  }
}

function encodeScottieLine(out, pixels, mode, y) {
  const w = mode.width;
  const ch = (c) => { const row = new Array(w); for (let x = 0; x < w; x++) row[x] = pixels[(y * w + x) * 4 + c]; return row; };
  // Scottie: sep -> G -> sep -> B -> sync -> porch -> R
  appendTone(out, BLACK_FREQ, mode.separatorMs);
  appendScan(out, ch(1), mode, mode.scanMs, mode.pixelMs); // G
  appendTone(out, BLACK_FREQ, mode.separatorMs);
  appendScan(out, ch(2), mode, mode.scanMs, mode.pixelMs); // B
  // Sync pulse (between B and R in Scottie)
  appendTone(out, SYNC_FREQ, mode.syncMs);
  appendTone(out, BLACK_FREQ, mode.porchMs);
  appendScan(out, ch(0), mode, mode.scanMs, mode.pixelMs); // R
}

function encodeRobot36Line(out, pixels, mode, y) {
  const w = mode.width;
  // Sync
  appendTone(out, SYNC_FREQ, mode.syncMs);
  // Porch
  appendTone(out, BLACK_FREQ, mode.porchMs);

  const exact = !!mode.chromPorchBefore;
  // Y luminance scan (full width)
  const yRow = [];
  for (let x = 0; x < w; x++) {
    const idx = (y * w + x) * 4;
    const [yy] = rgbToYCbCr(pixels[idx], pixels[idx + 1], pixels[idx + 2]);
    if (exact) yRow.push(yy); else appendPixelTone(out, yy, mode.yPixelMs);
  }
  if (exact) appendExactScan(out, yRow, mode.yScanMs);

  // Chrominance separator
  // Even lines: 1500 Hz sep -> Cr (R-Y)
  // Odd lines:  2300 Hz sep -> Cb (B-Y)
  const isEven = (y % 2) === 0;
  appendTone(out, isEven ? BLACK_FREQ : WHITE_FREQ, mode.chromSepMs);
  if (exact) appendTone(out, 1900, mode.chromPorchMs); // porch before the chroma (spec)

  // Chrominance scan (half horizontal resolution)
  const chromW = mode.chromWidth;
  const cRow = [];
  for (let x = 0; x < chromW; x++) {
    // Sample at double the pixel step for half-res
    const sx = Math.min(Math.floor(x * w / chromW), w - 1);
    const idx = (y * w + sx) * 4;
    const [, cb, cr] = rgbToYCbCr(pixels[idx], pixels[idx + 1], pixels[idx + 2]);
    const chromVal = isEven ? cr : cb;
    if (exact) cRow.push(chromVal); else appendPixelTone(out, chromVal, mode.chromPixelMs);
  }
  if (exact) appendExactScan(out, cRow, mode.chromScanMs);
  else appendTone(out, BLACK_FREQ, mode.chromPorchMs); // trailing porch
}

function encodeRobot72Line(out, pixels, mode, y) {
  const w = mode.width;
  const yRow = new Array(w), crRow = new Array(w), cbRow = new Array(w);
  for (let x = 0; x < w; x++) {
    const idx = (y * w + x) * 4;
    const [yy, cb, cr] = rgbToYCbCr(pixels[idx], pixels[idx + 1], pixels[idx + 2]);
    yRow[x] = yy; crRow[x] = cr; cbRow[x] = cb;
  }
  const before = !!mode.chromPorchBefore;
  appendTone(out, SYNC_FREQ, mode.syncMs);
  appendTone(out, BLACK_FREQ, mode.porchMs);
  appendScan(out, yRow, mode, mode.yScanMs, mode.yPixelMs);
  // R-Y: 1500 Hz separator, then (spec) a 1900 Hz porch
  appendTone(out, BLACK_FREQ, mode.chromSepMs);
  if (before) appendTone(out, 1900, mode.chromPorchMs);
  appendScan(out, crRow, mode, mode.chromScanMs, mode.chromPixelMs);
  // B-Y: 2300 Hz separator (spec; it was 1500), then the porch
  appendTone(out, before ? WHITE_FREQ : BLACK_FREQ, mode.chromSepMs);
  if (before) appendTone(out, 1900, mode.chromPorchMs);
  appendScan(out, cbRow, mode, mode.chromScanMs, mode.chromPixelMs);
  if (!before) appendTone(out, BLACK_FREQ, mode.chromPorchMs); // the old trailing porch
}

// PD modes encode pairs of lines together. Each pair sends:
//   sync(1200, 20ms) → porch(1500, 2.08ms) → Y(line N) → R-Y(avg N,N+1)
//                   → B-Y(avg N,N+1) → Y(line N+1)
// Chrominance is averaged across the two-line pair, giving the receiver
// vertical chroma interpolation. If height is odd, the final pair
// duplicates the last line for the chroma average.
function encodePdLinePair(out, pixels, mode, yTop) {
  const w = mode.width;
  const yBot = Math.min(yTop + 1, mode.height - 1);

  // Long sync + porch
  appendTone(out, SYNC_FREQ, mode.syncMs);
  appendTone(out, BLACK_FREQ, mode.porchMs);

  const yT = new Array(w), yB = new Array(w), cr = new Array(w), cb = new Array(w);
  for (let x = 0; x < w; x++) {
    const iT = (yTop * w + x) * 4, iB = (yBot * w + x) * 4;
    const [yyT, cbT, crT] = rgbToYCbCr(pixels[iT], pixels[iT + 1], pixels[iT + 2]);
    const [yyB, cbB, crB] = rgbToYCbCr(pixels[iB], pixels[iB + 1], pixels[iB + 2]);
    yT[x] = yyT; yB[x] = yyB;
    cr[x] = (crT + crB) * 0.5;  // R-Y averaged across the line pair
    cb[x] = (cbT + cbB) * 0.5;  // B-Y averaged across the line pair
  }
  appendScan(out, yT, mode, mode.scanMs, mode.pixelMs);
  appendScan(out, cr, mode, mode.scanMs, mode.pixelMs);
  appendScan(out, cb, mode, mode.scanMs, mode.pixelMs);
  appendScan(out, yB, mode, mode.scanMs, mode.pixelMs);
}

function encodeImage(imageData, srcWidth, srcHeight, modeKey) {
  // Accept any case ('PD90', 'pd90', 'Pd90' all work). Mobile sends
  // uppercase mode names; the desktop UI uses lowercase keys.
  const mode = MODES[modeKey] || MODES[String(modeKey || '').toLowerCase()];
  if (!mode) throw new Error('Unknown SSTV mode: ' + modeKey);

  // Scale image to mode resolution
  const pixels = scaleImageToMode(imageData, srcWidth, srcHeight, mode.width, mode.height);

  const out = [];
  encodePhase = 0;

  // VIS header
  encodeVIS(out, mode.visCode);

  // Encode each line (or line-pair, for PD modes)
  if (mode.colorSpace === 'pd') {
    for (let y = 0; y < mode.height; y += 2) {
      encodePdLinePair(out, pixels, mode, y);
    }
  } else {
    for (let y = 0; y < mode.height; y++) {
      if (mode.colorSpace === 'ycbcr') {
        if (mode.halfChrom) {
          encodeRobot36Line(out, pixels, mode, y);
        } else {
          encodeRobot72Line(out, pixels, mode, y);
        }
      } else if (mode.scottieLineOrder) {
        encodeScottieLine(out, pixels, mode, y);
      } else {
        encodeMartinLine(out, pixels, mode, y);
      }
    }
  }

  return new Float32Array(out);
}

// ===== DECODER =============================================================
// Inspired by MMSSTV's DSP pipeline:
//   * Dual tone-envelope gate (1200/1900 Hz) for sync detection — immune to
//     bright-white pixels and noise spikes that fool a simple freq threshold.
//   * VIS bit decision via 1100/1300 Hz tone envelopes with 1900 Hz reference
//     gate — far more robust than inst-freq averaging.
//   * Least-squares slant regression across per-line sync peaks (k0 slope)
//     derives a sample-rate correction for the remote encoder's clock drift.
//   * Median pixel sampling for impulse-noise rejection.
//   * Butterworth LPF on the demodulated frequency replaces a 2ms boxcar
//     that was smearing sharp pixel edges.
// ---------------------------------------------------------------------------

// Band-limited Hilbert + matching band-pass FIR pair.
// Both filters are linear-phase (symmetric coefficients), so they share a
// constant group delay = (numTaps - 1) / 2 with no smearing of pixel edges
// beyond that fixed lag. Restricting the analytic signal to the SSTV tone
// band [1100, 2400] Hz rejects out-of-band noise BEFORE the atan2 phase
// estimator — a critical step for low-SNR decoding, since broadband noise
// otherwise dominates the variance of the freq estimate.
function buildBplHilbertCoeffs(numTaps, fL, fH, fs) {
  const coeffs = new Float32Array(numTaps);
  const mid = (numTaps - 1) / 2;
  const wL = TWO_PI * fL / fs;
  const wH = TWO_PI * fH / fs;
  for (let i = 0; i < numTaps; i++) {
    const n = i - mid;
    if (n === 0) {
      coeffs[i] = 0;
    } else {
      // Inverse DTFT of -j*sgn(f) restricted to [fL, fH] passband:
      //   h[n] = (cos(wL*n) - cos(wH*n)) / (π*n)
      coeffs[i] = (Math.cos(wL * n) - Math.cos(wH * n)) / (Math.PI * n);
    }
    coeffs[i] *= 0.54 - 0.46 * Math.cos(TWO_PI * i / (numTaps - 1));
  }
  return coeffs;
}

function buildBplPassCoeffs(numTaps, fL, fH, fs) {
  const coeffs = new Float32Array(numTaps);
  const mid = (numTaps - 1) / 2;
  const wL = TWO_PI * fL / fs;
  const wH = TWO_PI * fH / fs;
  for (let i = 0; i < numTaps; i++) {
    const n = i - mid;
    if (n === 0) {
      // DC term — passband width / fs
      coeffs[i] = (wH - wL) / Math.PI;
    } else {
      coeffs[i] = (Math.sin(wH * n) - Math.sin(wL * n)) / (Math.PI * n);
    }
    coeffs[i] *= 0.54 - 0.46 * Math.cos(TWO_PI * i / (numTaps - 1));
  }
  return coeffs;
}

const HILBERT_TAPS = 65;
// SSTV tone band: sync 1200, VIS bits 1100/1300, leader 1900, pixel band
// 1500–2300. Padded substantially (700–3000) to keep filter group-delay
// step response sharp at pixel transitions — narrower passbands reduce
// noise more but also stretch the transient response, smearing edges by
// ~1 pixel per 200 Hz of bandwidth removed.
const BPL_FL = 500;
const BPL_FH = 3500;
const hilbertCoeffs = buildBplHilbertCoeffs(HILBERT_TAPS, BPL_FL, BPL_FH, 48000);
const realBpCoeffs  = buildBplPassCoeffs(HILBERT_TAPS, BPL_FL, BPL_FH, 48000);
const HILBERT_DELAY = Math.floor(HILBERT_TAPS / 2);

// Input-level block estimator: the MEDIAN of the analytic magnitude over a
// 20 ms block, sampled every INPUT_BLOCK_DECIM samples. A median because
// (a) a static crash shorter than half a block cannot move it, (b) noise
// can only RAISE it — |signal + noise| is larger than |signal| more often
// than not — so with the gain clamped at ≥ 1 a noisy full-scale signal
// still runs at exactly 1.0, and (c) a run-minimum (the first attempt)
// never qualifies once noise dips a sample below the peak, so the gain
// crept up through every noisy image and the matrix lost the weak tiers.
const INPUT_BLOCK_DECIM = 8;
const INPUT_BLOCK_LEN = Math.round(48000 * 0.020 / INPUT_BLOCK_DECIM); // 120 values = 20 ms
function blockMedian(block) {
  block.sort();
  return block[block.length >> 1];
}

// The analytic magnitude a FULL-SCALE 1900 Hz tone produces in _runDsp,
// measured through the very same convolution and taken the way the input
// tracker takes it (a block median) — the MINIMUM over 16 consecutive
// blocks, so that however a real tone's ripple falls against the block
// grid its median is never below this. This is the normaliser's reference:
// a full-scale leader therefore measures at or above it, its gain clamps
// to exactly 1.0, and every gate below keeps the calibration it has always
// had. Computed once at load; the pair's closed-form |H(1900)| is 0.3% off
// what the two arms actually deliver, and the PSNR matrix moves on far
// less than that.
function measureFullScaleMag(f, fs) {
  const buf = new Float32Array(HILBERT_TAPS);
  const block = new Float32Array(INPUT_BLOCK_LEN);
  let idx = 0, bn = 0, min = Infinity;
  const settle = HILBERT_TAPS * 4;
  for (let n = 0; n < settle + INPUT_BLOCK_LEN * INPUT_BLOCK_DECIM * 16; n++) {
    buf[idx] = Math.sin(TWO_PI * f * n / fs);
    idx = (idx + 1) % HILBERT_TAPS;
    let re = 0, im = 0, k = idx;
    for (let t = 0; t < HILBERT_TAPS; t++) { const s = buf[k]; im += s * hilbertCoeffs[t]; re += s * realBpCoeffs[t]; k = (k + 1) % HILBERT_TAPS; }
    if (n >= settle && (n - settle) % INPUT_BLOCK_DECIM === 0) {
      block[bn++] = Math.sqrt(re * re + im * im);
      if (bn === INPUT_BLOCK_LEN) { const m = blockMedian(block); if (m < min) min = m; bn = 0; }
    }
  }
  return min;
}

// Decoder state machine
const STATE_IDLE     = 0;  // waiting for leader tone
const STATE_LEADER   = 1;  // tracking 1900 Hz leader
const STATE_VIS_START = 2; // waiting for 1200 Hz start bit after break+leader
const STATE_VIS_BITS = 3;  // reading VIS data bits
const STATE_DECODING = 4;  // decoding image lines
const STATE_NAMES = ['IDLE', 'LEADER', 'VIS_START', 'VIS_BITS', 'DECODING'];

// Envelope threshold — on NORMALISED audio (see the input normaliser below):
// a full-scale tone gives an envelope near 0.64, so 0.02 is a -30 dB gate
// between "a tone" and residue. It was an ABSOLUTE gate on raw audio until
// 2026-09-18: WB8IMY's card delivered a strong image at roughly -40 dBFS,
// the auto-ranging waterfall painted it as bright as any other, and the
// decoder sat in IDLE with e19=0.00x for the whole transmission (MMSSTV and
// WSJT-X normalise their input, so the same audio worked there).
const ENV_THRESHOLD_MIN = 0.02;

// Input normaliser (2026-09-18). The frequency demodulator is amplitude-
// blind, but every amplitude gate in this file (ENV_THRESHOLD_MIN,
// AFC_MAG_MIN, the sync-peak minimums) is written against a signal near
// full scale. Instead of making each gate relative, the tone envelopes and
// the analytic magnitude are fed audio scaled by a gain derived from the
// tracked in-band level (block-median estimator above, slow decay). Only
// the AMPLITUDE consumers see the gain — the Hilbert/phase path runs on the
// raw sample, so pixel frequencies are bit-identical at every input level.
// INPUT_REF_MIN caps the boost (+40 dB): below that the input is in "no RX
// audio" territory and the pop-out's level badge says so; without a cap,
// digital silence between images would be amplified into a noise floor the
// leader gate has to keep rejecting.
// Three rules keep the normaliser out of the picture itself.
// (1) It only ever BOOSTS, and only up to INPUT_TARGET (-6 dBFS). Anything
// already above that runs at gain 1.000 exactly, so the PSNR matrix
// (full-scale test signals) is byte-identical to the pre-normaliser
// decoder. The target is deliberately NOT full scale: the 1200 Hz envelope
// must fall BELOW ENV_THRESHOLD_MIN between syncs (_envSawLow), and at full
// scale a pixel at 2300 Hz leaks 0.018 into that detector, so WHICH lines
// arm — and feed the slant regressor — turns on a fraction of a percent of
// level there (a 0.3% gain change moved the +2000 ppm martin1 cell 10 dB;
// 10% more gain lost every Robot 36 line sync). Real stations run -25 to
// -3 dBFS, where that margin is 3–10×; -6 dBFS is the middle of it.
// INPUT_REF_MAG is what a full-scale tone measures through the Hilbert pair
// (~0.87, not 1.0) and is the unit the target and the 'in=' dBFS use.
// (2) The tracker moves only at block boundaries: every 20 ms the peak
// becomes that block's MEDIAN magnitude if higher, else decays one block's
// worth of INPUT_PEAK_TAU_S (see INPUT_BLOCK_LEN). A static crash shorter
// than half a block never touches the gain (too much gain is harmless in
// float, too little is deafness); a real level step is adopted at its
// exact steady value within two blocks, so nothing is left settling when
// the gain is frozen; and between blocks NOTHING moves — a per-sample decay
// left the frozen gain anywhere in 1.000–1.010 depending on where in the
// block the VIS start bit fell, and that alone cost the noisy tiers of the
// matrix 19 dB.
// (3) The gain FOLLOWS the tracker only through IDLE and LEADER (ratio
// detectors, and ~300 ms of pure 1900 Hz to measure) and is FROZEN from
// the VIS start bit to the end of the image. The line-sync position is the
// argmax of the 1200 Hz envelope, and a gain step inside a 9 ms sync pulse
// moves that argmax: free-running through the image the PSNR matrix lost
// 14 dB on Martin 1 at 30 dB SNR. A mid-image join (sync-interval start)
// freezes what the tracker measured over the preceding lines.
const INPUT_PEAK_TAU_S = 2.0;    // peak decay time constant (silence → full boost in ~10 s)
const INPUT_TARGET = 0.5;        // lift quiet inputs to this fraction of full scale (-6 dBFS)
const INPUT_REF_MIN = 0.005;     // floor as a fraction of full scale → maximum gain 100 (+40 dB)
const INPUT_REF_MAG = measureFullScaleMag(1900, 48000); // full-scale analytic magnitude

// Leader-lock noise gate (K3SBP 2026-05-28). The envelope-only leader test
// (`e19 > e12*1.4`) false-locks on loud SmartSDR-Direct band noise: noise
// energy in the 1900 Hz detector sustains long enough to trip an 80 ms
// "leader", then the decoder grinds through a bogus mode for 1–3 minutes,
// never idle to catch a real header. A REAL leader is a pure, stable
// 1900 Hz tone; measured over the lock window its frequency mean sits at
// ~1900 Hz with low std. Band noise's measured frequency wanders (mean
// off-center, std huge). Measured on K3SBP's 8600: real leaders (even
// 8 dB SNR) → mean≈1900, std≤391 Hz; band noise → mean≈1747, std≈537 Hz.
// Gate the IDLE→LEADER transition on both.
const LEADER_MEAN_TOL_HZ = 250;  // |meanFreq - 1900| must be within this
const LEADER_STD_MAX_HZ  = 450;  // freq std across the lock window must be under this
// Leader re-calibration (A/B impairment harness, 2026-09-28). The IDLE lock
// above fires after 80 ms of leader-qualified samples, but its accumulator
// also holds every band-noise sample that passed the leader test since the
// counter last reached zero, and since the input normaliser lifts band noise
// to -6 dBFS, band noise passes that test often. Measured: pixel offsets of
// -36..-188 Hz on in-band 12-20 dB signals (dark/garbled images), and the VIS
// bit filters left 50-100 Hz off a mistuned station because the idle AFC
// cannot capture through noise, so every 0 bit failed VIS_BIT_CONTRAST. The
// rest of the leader (~220 ms, then 300 ms after the break) is pure 1900 Hz:
// re-measure there (median: noise excursions are one-sided inside the
// 600-2800 Hz clamp) and, if the station is LEADER_RETUNE_MIN_HZ or more off,
// retune the tone detectors to it before the VIS start bit, as the AFC would.
const LEADER_RECAL_MIN_S = 0.1;   // pure-leader samples needed to trust the re-measure
const LEADER_RETUNE_MIN_HZ = 20;  // retune detectors when the station is this far off

// VIS bit qualification (WB8IMY 2026-09-26: "picks up the wrong mode, such
// as PD-160, and stays locked"). Image content passes the leader/break/leader
// front door all the time — a mid-grey scan IS a 1900 Hz tone and every line
// sync is a 1200 Hz "break" — and until this date the bits that followed were
// decided by `E11 > E13` alone, with no check that either tone was present,
// then "corrected" by flipping whichever single data bit landed on a known
// code. Image content leaks more into the 1300 Hz filter than the 1100 Hz
// one, so it reads as all zeros: code 0 with a parity bit of 1 was
// "corrected" to 4, Robot 24 — the second mode in his log. A bit now has to
// be a real 1100 or 1300 Hz tone: the two bit filters together must beat the
// 1900 Hz reference (measured: genuine headers ≥6.7× even at -6 dB wideband
// SNR, image content ≤0.12×), and one of them must clearly win (genuine ≥4.7×,
// content 1.3–1.5×). Parity is corrected only by flipping the ONE bit that
// failed those tests — a guess about which bit is wrong is a guess about the
// mode, and a wrong mode costs the whole next transmission.
const VIS_BIT_DOMINANCE = 1.5;  // (E1100 + E1300) must exceed E1900 by this
const VIS_BIT_CONTRAST = 2.0;   // max(E1100, E1300) / min(...) must reach this

// Decide a VIS code from the per-bit tone evidence of the 7 data bits and the
// parity bit. Pure — shared by the idle VIS reader and the mid-image watcher.
//   ev: [{ e11, e13, e19 }] × 8 (energy summed over each bit's centre window)
//   → { ok, code, modeKey?, bits, corrected?, reason? }
function decideVisBits(ev) {
  const bits = [];
  const weak = [];
  for (let i = 0; i < 8; i++) {
    const { e11, e13, e19 } = ev[i] || { e11: 0, e13: 0, e19: 0 };
    const hi = Math.max(e11, e13);
    const lo = Math.min(e11, e13);
    bits.push(e11 > e13 ? 1 : 0);
    if (!(e11 + e13 > e19 * VIS_BIT_DOMINANCE && hi >= lo * VIS_BIT_CONTRAST)) weak.push(i);
  }
  let code = 0;
  for (let i = 0; i < 7; i++) code |= (bits[i] << i);
  if (weak.length > 1) {
    return { ok: false, code, bits, reason: weak.length + ' of 8 bits are not VIS tones' };
  }
  let parity = 0;
  for (let i = 0; i < 7; i++) parity ^= bits[i];
  let corrected = false;
  if (parity !== bits[7]) {
    if (weak.length === 0) return { ok: false, code, bits, reason: 'parity error' };
    // Exactly one doubtful bit and the parity disagrees: that bit is the
    // error. (If it is the parity bit itself, the data stands.)
    if (weak[0] < 7) code ^= (1 << weak[0]);
    corrected = true;
  }
  const modeKey = VIS_TO_MODE[code];
  if (!modeKey) return { ok: false, code, bits, reason: 'unknown code ' + code };
  return { ok: true, code, modeKey, bits, corrected };
}

// Lock supervision (WB8IMY 2026-09-26). A VIS says what mode the image is;
// the line syncs prove it. Once locked, the decoder watches 1200 Hz sync
// onsets (the same level-relative rising edge the no-VIS auto-start uses, so
// it works on hot, quiet and mid-grey audio alike) and counts onsets that sit
// exactly one locked line period after an earlier onset. A wrong mode's
// period never matches the real one (the closest distinct pair, Robot 24 vs
// Robot 36 and PD-160 vs PD-180, is 2.7% apart; multiples are ≥1.0% off), so:
//   - an unconfirmed lock needs LOCK_CONFIRM_MATCHES such onsets within
//     max(LOCK_CHECK_LINES line periods, LOCK_CHECK_MIN_S), or it is
//     abandoned — measured: genuine ≥4 in that window over every mode, clean
//     / 3 dB / ±2000 ppm / QSB / three input levels; wrong-mode ≤1;
//   - a confirmed lock that hears no matching onset for
//     max(LOCK_LOST_LINES, LOCK_LOST_MIN_S) has lost its signal — the
//     transmission ended or another station took over — and is closed
//     (emitted through the quality gate if at least half the image is in).
// Before this a lock ran for the full nominal image whatever the audio did:
// a wrong PD-160 lock swallowed 158 s, including the next image's VIS.
const LOCK_PERIOD_TOL = 0.008;     // ±0.8% of the line period
const LOCK_CONFIRM_MATCHES = 2;
const LOCK_CHECK_LINES = 6;
const LOCK_CHECK_MIN_S = 3;
const LOCK_LOST_LINES = 8;
const LOCK_LOST_MIN_S = 6;
// Mid-image VIS watcher: a new header must show a leader this long before
// its break and after it (the spec is 300 ms each; the idle reader accepts
// 80 / 30 ms because nothing else is competing for the front door there).
const WATCH_LEADER_MS = 100;
const WATCH_LEADER2_MS = 100;

// Idle-state AFC (automatic frequency capture) tuning constants.
// Capture range ±AFC_MAX_OFFSET_HZ around the nominal 1900 Hz leader;
// a candidate must be a magnitude-qualified, low-variance tone sustained
// for AFC_SUSTAIN_MS before the detectors retune. MMSSTV notably has NO
// AFC — this is a deliberate step past parity (its users tune manually
// against spectrum markers; ours shouldn't have to).
const AFC_MAX_OFFSET_HZ = 300;   // beyond this, treat as not-SSTV
const AFC_MIN_DELTA_HZ = 40;     // don't fight the normal path inside capture BW
const AFC_MAG_MIN = 0.02;        // analytic magnitude floor (same scale as ENV_THRESHOLD_MIN)
const AFC_STD_MAX_HZ = 60;       // EMA std ceiling — a leader is a stable tone
const AFC_SUSTAIN_MS = 60;       // must hold before retuning

// Nominal per-line sample count for a mode object (static twin of the
// instance method — also drives the sync-interval auto-start mode match).
function nominalLineSamplesFor(mode) {
  if (!mode) return 0;
  const r = (ms) => Math.round(SAMPLE_RATE * ms / 1000);
  if (mode.colorSpace === 'pd') {
    // PD: sync + porch + 4 scans of width w (Y-top, Cr, Cb, Y-bot)
    const pixelSamples = isExactScan(mode) ? r(mode.scanMs) : r(mode.pixelMs) * mode.width;
    return r(mode.syncMs) + r(mode.porchMs) + 4 * pixelSamples;
  }
  if (mode.colorSpace === 'ycbcr') {
    const yPixelSamples = r(mode.yPixelMs) * mode.width;
    const chromPixelSamples = r(mode.chromPixelMs) * (mode.halfChrom ? mode.chromWidth : mode.width);
    if (mode.halfChrom && mode.chromPorchBefore) {
      return r(mode.syncMs) + r(mode.porchMs) + r(mode.yScanMs) + r(mode.chromSepMs) + r(mode.chromPorchMs) + r(mode.chromScanMs);
    }
    if (mode.halfChrom) {
      return r(mode.syncMs) + r(mode.porchMs) + yPixelSamples + r(mode.chromSepMs) + chromPixelSamples + r(mode.chromPorchMs);
    }
    if (mode.chromPorchBefore) {
      // Robot 72: sync, porch, Y, then (sep + porch + chroma) twice
      return r(mode.syncMs) + r(mode.porchMs) + r(mode.yScanMs) + 2 * (r(mode.chromSepMs) + r(mode.chromPorchMs) + r(mode.chromScanMs));
    }
    return r(mode.syncMs) + r(mode.porchMs) + yPixelSamples + r(mode.chromSepMs) + chromPixelSamples + r(mode.chromSepMs) + chromPixelSamples + r(mode.chromPorchMs);
  }
  const pixelSamples = isExactScan(mode) ? r(mode.scanMs) : r(mode.pixelMs) * mode.width;
  if (mode.scottieLineOrder) {
    return r(mode.separatorMs) + pixelSamples + r(mode.separatorMs) + pixelSamples + r(mode.syncMs) + r(mode.porchMs) + pixelSamples;
  }
  return r(mode.syncMs) + r(mode.porchMs) + (pixelSamples + r(mode.separatorMs)) * 3;
}

// Sync-interval auto-start (MMSSTV's no-VIS fallback, 2026-07-07): when the
// VIS header was missed (joined late, QSB over the header), identify the
// mode from the spacing of 1200 Hz sync pulses and start mid-image.
// Ambiguous periods (M1/M3 and M2/M4 are timing-identical) resolve by
// on-air commonality.
const SYNC_START_PRIORITY = [
  'martin1', 'scottie1', 'robot36', 'martin2', 'scottie2', 'robot72',
  'pd90', 'pd120', 'robot24', 'pd160', 'pd180', 'pd240', 'scottieDx',
  'martin3', 'martin4',
];
const SYNC_START_TOL = 0.015;      // ±1.5% period match
const SYNC_START_MIN_INTERVALS = 5; // consistent intervals required
let _syncStartTable = null;
function syncStartTable() {
  if (_syncStartTable) return _syncStartTable;
  _syncStartTable = SYNC_START_PRIORITY
    .filter((key) => MODES[key])
    .map((key) => {
      const mode = MODES[key];
      const r = (ms) => Math.round(SAMPLE_RATE * ms / 1000);
      const pixelSamples = !mode.pixelMs ? 0 : isExactScan(mode) ? r(mode.scanMs) : r(mode.pixelMs) * mode.width;
      // Where the sync pulse sits inside the line: at the start for
      // Martin/Robot/PD, after the G+B scans for Scottie line order.
      const syncInLineOffset = mode.scottieLineOrder
        ? r(mode.separatorMs) + pixelSamples + r(mode.separatorMs) + pixelSamples
        : 0;
      return { key, lineSamples: nominalLineSamplesFor(mode), syncInLineOffset };
    });
  return _syncStartTable;
}

class SstvDecoder {
  constructor() {
    this.toneOffset = 0; // AFC coarse detector offset (Hz) — survives reset()
    // Input-level tracker — survives reset() like toneOffset, so image #2
    // from the same station is normalised from its first sample.
    this._inPeak = 0;
    this._inGain = 1;
    this._inPeakDiag = 0;
    this._initFilters();
    this._initState();
  }

  // Retune the four tone detectors to nominal+offset. The state machine is
  // untouched — leader lock, VIS bits, and sync detection all read the
  // retuned envelopes, and the leader-mean calibration (which sets
  // freqOffset for pixel mapping) validates against the retuned center.
  _setToneOffset(offset) {
    this.toneOffset = offset;
    const sr = SAMPLE_RATE;
    this.env1200.bpf.setFreq(1200 + offset, 25, sr);
    this.env1900.bpf.setFreq(1900 + offset, 25, sr);
    this.env1100.bpf.setFreq(1100 + offset, 30, sr);
    this.env1300.bpf.setFreq(1300 + offset, 30, sr);
    // Restart leader accumulation — samples gathered with the old centers
    // mix two calibrations.
    this.leaderSamples = 0;
    this.leaderFreqAccum = 0;
    this.leaderFreqSqAccum = 0;
    this.leaderFreqCount = 0;
  }

  _initFilters() {
    const sr = SAMPLE_RATE;
    // Narrow tone-envelope detectors on raw audio.
    // Q=25 at 1200 Hz -> BW ~48 Hz -> rise time ~20 ms (enough for 5+ ms sync).
    // AFC (2026-07-07): all four centers shift together by toneOffset when the
    // idle-state tracker finds a stable off-tune carrier — the narrow Q made
    // the front door deaf beyond ~±75 Hz of tuning error while MMSSTV users
    // routinely work stations 100–300 Hz off. toneOffset persists across
    // reset() so image #2 from the same station locks instantly.
    const off = this.toneOffset || 0;
    this.env1200 = new ToneEnvelope(1200 + off, 25, sr, 3);
    this.env1900 = new ToneEnvelope(1900 + off, 25, sr, 3);
    this.env1100 = new ToneEnvelope(1100 + off, 30, sr, 3);
    this.env1300 = new ToneEnvelope(1300 + off, 30, sr, 3);
    // Butterworth LPF on demodulated frequency — cutoff tuned to pass the
    // fastest pixel modulation sharply (~3.6 kHz for Robot-36 Y, 2.3 kHz for
    // Martin/Scottie) while attenuating 2x-carrier ripple around 3800 Hz and
    // HF noise. Raising from 2400 to 3000 sharpens bar-edge transitions at
    // the cost of a little extra noise passthrough.
    this.freqLpf = new BiquadLPF(3000, sr);
    // Hilbert ring buffer
    this.hilbertBuf = new Float32Array(HILBERT_TAPS);
    this.hilbertIdx = 0;
    this.prevPhase = 0;
    this._lastValidFreq = 1900;
    this._inDecayBlock = Math.exp(-(INPUT_BLOCK_LEN * INPUT_BLOCK_DECIM / sr) / INPUT_PEAK_TAU_S);
    this._inBlock = new Float32Array(INPUT_BLOCK_LEN);
    this._inBlockN = 0;    // values collected in the current block
    this._inBlockPos = 0;  // sample counter for decimation
  }

  // Raw input peak (in-band analytic magnitude) since the last diagnostic
  // line, in dBFS, and the gain currently applied ahead of the tone gates.
  inputLevel() {
    const peak = this._inPeakDiag / INPUT_REF_MAG; // relative to a full-scale tone
    return {
      db: peak > 0 ? Math.max(-120, 20 * Math.log10(peak)) : -120,
      gainDb: 20 * Math.log10(this._inGain || 1),
    };
  }

  _initState() {
    this.state = STATE_IDLE;
    // Leader / VIS
    this.leaderSamples = 0;
    this.leaderMinSamples = Math.round(SAMPLE_RATE * 0.08); // 80 ms sustained leader
    this.breakSeen = false;
    this.secondLeaderSamples = 0;
    this._transitionGrace = 0;
    this.visBitSamples = 0;
    this.visBitE11 = 0;
    this.visBitE13 = 0;
    this.visBitE19 = 0;
    this.visBitCount = 0;
    this.visBits = [];
    this._visEvidence = [];
    this.visExpectedSamples = Math.round(SAMPLE_RATE * VIS_BIT_MS / 1000);
    this.visStartSamples = 0;
    // Frequency offset calibration — auto-detected from leader tone
    this.freqOffset = 0;
    this.leaderFreqAccum = 0;
    this.leaderFreqSqAccum = 0;
    this.leaderFreqCount = 0;
    // Idle-state AFC tracker (EMA of magnitude-qualified rawFreq)
    this._afcAlpha = 1 - Math.exp(-1 / (SAMPLE_RATE * 0.010)); // 10 ms EMA
    this._afcMean = 1900;
    this._afcVar = 0;
    this._afcQualified = 0; // consecutive qualified samples
    // Sync-interval auto-start tracker (no-VIS fallback)
    this._idleSampleCounter = 0;
    this._idleSyncOnsets = [];
    this._idleSyncActive = false;
    this._idleSyncBase = 0; // slow EMA baseline of e12 (content leakage floor)
    this._idleSyncBaseAlpha = 1 - Math.exp(-1 / (SAMPLE_RATE * 0.2)); // τ=200 ms
    // Per-mode decoding
    this.modeKey = null;
    this.mode = null;
    this.lineNum = 0;
    this.imageData = null;
    this.sampleCounter = 0;
    // Per-line buffers: frequency for pixel extraction, sync envelope for peak
    this.lineFreqs = [];
    this._prevLineFreqs = null;
    this.lineSyncEnv = [];
    // Slant regression + correction
    this.slantRegressor = new SlantRegressor();
    this.slantFactor = 1.0; // multiplies nominal line-sample count
    this.slantIter = 0;
    this._slantDriftDetected = false; // set when first trigger corrects >300 ppm
    this.lineLenNominal = 0; // cached nominal line length (unmodified by slant)
    this.prevCr = null;
    this.prevCb = null;
    // Diagnostics
    this._diagCount = 0;
    this._partialStall = 0;
    this._syncLockFound = false;
    this._syncDipStart = null;
    this._lineSyncPeak = 0;
    this._lineSyncPeakIdx = -1;
    this._resetRawPeak();
    this._envSawLow = false;
    // Decode-quality gate — per-line sync presence + sync-column scatter.
    this._linesWithSync = 0;
    this._syncPeakCols = [];
    // Two-pass receive: per-line (freqs, syncPeakIdx) snapshots so we
    // can re-decode with the final slantFactor at end-of-image. See
    // _finishLine + _emitImage.
    this._lineHistory = [];
  }

  reset() {
    this._initFilters();
    this._initState();
  }

  // Run DSP pipeline for one raw audio sample; returns derived values.
  _runDsp(sample) {
    // --- Hilbert-based instantaneous frequency ---
    this.hilbertBuf[this.hilbertIdx] = sample;
    this.hilbertIdx = (this.hilbertIdx + 1) % HILBERT_TAPS;
    // Convolve the same delay line with two linear-phase FIRs:
    //   imag = band-limited Hilbert  → 90° phase shift, in-band only
    //   real = matching band-pass    → 0° phase shift, in-band only
    // Both filters share the same group delay (HILBERT_DELAY samples), so
    // real and imag here are aligned in time.
    let imag = 0, real = 0;
    let idx = this.hilbertIdx;
    for (let t = 0; t < HILBERT_TAPS; t++) {
      const s = this.hilbertBuf[idx];
      imag += s * hilbertCoeffs[t];
      real += s * realBpCoeffs[t];
      idx = (idx + 1) % HILBERT_TAPS;
    }
    const phase = Math.atan2(imag, real);
    let dPhase = phase - this.prevPhase;
    if (dPhase > Math.PI) dPhase -= TWO_PI;
    else if (dPhase < -Math.PI) dPhase += TWO_PI;
    this.prevPhase = phase;
    let rawFreq = -dPhase * SAMPLE_RATE / TWO_PI;
    // Reject wildly out-of-band readings (noise dominates at start of capture).
    // We deliberately keep this loose — narrowing to the SSTV tone band [1100,
    // 2400] regressed 25 dB SNR sharply because legitimate noisy excursions
    // got replaced with stale freqs. Pixel-level in-band gating in
    // `extractChannel` already filters smearing residue.
    if (rawFreq < 600 || rawFreq > 2800) {
      rawFreq = this._lastValidFreq;
    } else {
      this._lastValidFreq = rawFreq;
    }
    // Butterworth LPF for pixel-value smoothing. Offset calibrated from leader.
    const freq = this.freqLpf.process(rawFreq) - this.freqOffset;

    // --- Input normaliser (see INPUT_PEAK_TAU_S) ---
    // Analytic magnitude — in-band (500–3500 Hz) signal amplitude. The RAW
    // value drives the level tracker; the normalised value is what the
    // idle-state AFC uses to qualify rawFreq readings as "a real tone".
    const rawMag = Math.sqrt(real * real + imag * imag);
    if ((this._inBlockPos++ % INPUT_BLOCK_DECIM) === 0) {
      this._inBlock[this._inBlockN++] = rawMag;
      if (this._inBlockN >= INPUT_BLOCK_LEN) {
        // Block step: the 20 ms median if higher, else one block of decay
        // (see INPUT_BLOCK_LEN). Nothing moves between blocks.
        const med = blockMedian(this._inBlock);
        this._inBlockN = 0;
        const decayed = this._inPeak * this._inDecayBlock;
        this._inPeak = med > decayed ? med : decayed;
      }
    }
    if (rawMag > this._inPeakDiag) this._inPeakDiag = rawMag;
    // The tracker always runs; the APPLIED gain follows it through IDLE and
    // LEADER and is frozen from the VIS start bit to the end of the image
    // (see rule 3 at INPUT_BLOCK_LEN).
    if (this.state <= STATE_LEADER) {
      const floor = INPUT_REF_MAG * INPUT_REF_MIN;
      this._inGain = Math.max(1, INPUT_TARGET * INPUT_REF_MAG / (this._inPeak > floor ? this._inPeak : floor));
    }
    const gain = this._inGain;
    const x = sample * gain;

    // --- Parallel tone envelopes on normalised audio ---
    const e12 = this.env1200.process(x);
    const e19 = this.env1900.process(x);
    const e11 = this.env1100.process(x);
    const e13 = this.env1300.process(x);
    const mag = rawMag * gain;

    return { freq, rawFreq, e12, e19, e11, e13, mag };
  }

  // Sync present: dominant 1200 Hz energy above 1900 Hz reference.
  _isSyncTone(e12, e19) {
    return e12 > ENV_THRESHOLD_MIN && e12 > e19 * 1.4;
  }
  _isLeaderTone(e19, e12) {
    return e19 > ENV_THRESHOLD_MIN && e19 > e12 * 1.4;
  }

  processSamples(samples) {
    const results = [];
    const prevLine = this.lineNum;
    let freqSum = 0;
    // Two-pass: capture raw audio from the moment we leave IDLE (leader
    // detected) so the replay decoder sees the full signal from leader
    // onwards. Without leader+VIS in the buffer, a fresh replay decoder
    // would start cold-state and miss line 0's sync detection.
    // Replay-mode skips capture so we don't infinitely recurse.
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i];
      if (this.state !== STATE_IDLE && !this._replayMode) {
        if (!this._rawBuffer) {
          // Lazy-init buffer when we first leave IDLE — sized for ~150s of audio
          this._rawBuffer = new Float32Array(SAMPLE_RATE * 150);
          this._rawBufferLen = 0;
        }
        if (!this._rawCaptureArmed) {
          // Fresh capture per transmission (2026-07-07): restart at 0 on each
          // IDLE-exit so two-pass replay AND manual redecode see exactly THIS
          // transmission. Previously the length was never reset, so decode
          // #2 onward appended after decode #1 (+4 s growth per overflow,
          // all session) and a replay would re-find the FIRST image.
          this._rawCaptureArmed = true;
          this._rawBufferLen = 0;
        }
        this._captureRaw(sample);
      } else if (this.state === STATE_IDLE && this._rawCaptureArmed) {
        // Back in IDLE: disarm, but KEEP the buffer + length — it holds the
        // just-finished transmission for the manual "Redecode" feature.
        this._rawCaptureArmed = false;
      }
      const dsp = this._runDsp(sample);
      freqSum += dsp.freq;
      const result = this._step(dsp);
      if (Array.isArray(result)) {
        for (const r of result) if (r) results.push(r);
      } else if (result) {
        results.push(result);
      }
    }

    // Track samples since last line progress — used for partial-image timeout
    if (this.lineNum !== prevLine) {
      this._samplesSinceProgress = 0;
    } else {
      this._samplesSinceProgress = (this._samplesSinceProgress || 0) + samples.length;
      const partial = this.checkPartialImage();
      if (partial) results.push(partial);
    }

    // Periodic diagnostics
    this._diagCount++;
    if (this._diagCount % 10 === 0) {
      const avgFreq = samples.length > 0 ? Math.round(freqSum / samples.length) : 0;
      let detail = '';
      const level = this.inputLevel();
      this._inPeakDiag = 0;
      if (this.state === STATE_IDLE) {
        // 'in=' is the RAW input peak: the number that says whether the
        // sound card is delivering anything worth decoding (WB8IMY).
        detail = 'leader=' + this.leaderSamples + '/' + this.leaderMinSamples
          + ' e19=' + this.env1900.value.toFixed(3)
          + ' in=' + Math.round(level.db) + 'dBFS gain=+' + Math.round(level.gainDb) + 'dB';
      } else if (this.state === STATE_LEADER) {
        detail = 'break=' + this.breakSeen + ' leader2=' + this.secondLeaderSamples;
      } else if (this.state === STATE_VIS_BITS) {
        detail = 'bit=' + this.visBitCount + '/9 bits=[' + this.visBits.join('') + ']';
      } else if (this.state === STATE_DECODING) {
        detail = 'line=' + this.lineNum + '/' + (this.mode ? this.mode.height : '?')
          + ' slant=' + ((this.slantFactor - 1) * 1e6).toFixed(0) + 'ppm';
      }
      results.push({
        type: 'rx-debug',
        state: STATE_NAMES[this.state] || '?',
        avgFreq,
        detail,
        inputDb: Math.round(level.db),
      });
    }
    return results;
  }

  _step(dsp) {
    switch (this.state) {
      case STATE_IDLE:      return this._stateIdle(dsp);
      case STATE_LEADER:    return this._stateLeader(dsp);
      case STATE_VIS_START: return this._stateVisStart(dsp);
      case STATE_VIS_BITS:  return this._stateVisBits(dsp);
      case STATE_DECODING:  return this._stateDecoding(dsp);
    }
    return null;
  }

  // Idle-state AFC: track magnitude-qualified instantaneous frequency; when
  // a stable tone sits ≥AFC_MIN_DELTA_HZ away from the current detector
  // centers (in either direction — including back toward 0 when an
  // on-frequency station follows an off-tune one), retune the detectors.
  // A false retune can't cause a false decode (leader gate + VIS parity
  // still stand); the risk it manages is DEAFNESS, so it re-aims freely.
  _afcTrack(rawFreq, mag) {
    if (mag < AFC_MAG_MIN || rawFreq < 1900 - AFC_MAX_OFFSET_HZ - 100 || rawFreq > 1900 + AFC_MAX_OFFSET_HZ + 100) {
      this._afcQualified = 0;
      return;
    }
    const a = this._afcAlpha;
    const d = rawFreq - this._afcMean;
    this._afcMean += a * d;
    this._afcVar += a * (d * d - this._afcVar);
    this._afcQualified++;
    if (this._afcQualified < Math.round(SAMPLE_RATE * AFC_SUSTAIN_MS / 1000)) return;
    if (Math.sqrt(this._afcVar) > AFC_STD_MAX_HZ) return;
    const offset = Math.max(-AFC_MAX_OFFSET_HZ, Math.min(AFC_MAX_OFFSET_HZ, this._afcMean - 1900));
    if (Math.abs(offset - this.toneOffset) < AFC_MIN_DELTA_HZ) return;
    this._setToneOffset(offset);
    this._afcQualified = 0;
  }

  // Sync-interval auto-start: in IDLE, watch for 1200 Hz sync pulses at a
  // stable repetition interval matching a known mode's line period —
  // MMSSTV's no-VIS fallback for joining a transmission already in
  // progress. Needs SYNC_START_MIN_INTERVALS consistent intervals, so
  // noise (random onsets) and speech never qualify; the false-emit
  // fixtures in test/sstv-quality-test.js guard that property.
  _trySyncIntervalStart() {
    const onsets = this._idleSyncOnsets;
    if (onsets.length < SYNC_START_MIN_INTERVALS + 1) return null;
    const intervals = [];
    for (let i = 1; i < onsets.length; i++) {
      const d = onsets[i] - onsets[i - 1];
      // Plausible line periods: ~57 ms (Robot 24) to ~900 ms (Scottie DX)
      if (d >= SAMPLE_RATE * 0.05 && d <= SAMPLE_RATE * 0.95) intervals.push(d);
    }
    if (intervals.length < SYNC_START_MIN_INTERVALS) return null;
    const sorted = intervals.slice().sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const consistent = intervals.filter((d) => Math.abs(d - median) / median < 0.02);
    if (consistent.length < SYNC_START_MIN_INTERVALS) return null;
    const match = syncStartTable().find((m) =>
      Math.abs(median - m.lineSamples) / m.lineSamples <= SYNC_START_TOL);
    if (!match) return null;

    this._enterDecodingMode(match.key);
    this._syncIntervalStarted = true;
    // No leader was heard, so the leader-derived pixel calibration never
    // ran — seed it from the AFC coarse offset (0 when on-frequency); the
    // per-line continuous AFC refines from the sync plateaus.
    this.freqOffset = this.toneOffset;
    // Alignment: the onset that completed the pattern IS a sync pulse.
    // Sync sits syncInLineOffset into the line (0 except Scottie), so we
    // are that many samples past the line start right now. Backfill the
    // already-elapsed portion with black so line 0 renders partially
    // instead of shifting every subsequent line.
    // The onset fires part-way up the sync's envelope, not at the pulse's
    // start, so the line is also back-dated by one sync length + 2 ms: that
    // puts every later line boundary BEFORE its sync. Aligned on the onset
    // itself, each boundary fell inside the rising sync, the fresh-pulse
    // guard (which must see the envelope low first) never armed, and every
    // line lost its sync — the joined image came out sync=1% and was
    // discarded (found 2026-09-26 re-joining after an abandoned wrong lock).
    const lead = match.syncInLineOffset + Math.round(SAMPLE_RATE * (this.mode.syncMs + 2) / 1000);
    this.sampleCounter = lead;
    this.lineFreqs = new Array(lead).fill(BLACK_FREQ);
    this._prevLineFreqs = null;
    this.lineSyncEnv = new Array(lead).fill(0);
    // The lock supervisor checks this lock like a VIS lock: the ±1.5% period
    // match above cannot tell Robot 24 (143 ms) from Robot 36 (147 ms), the
    // supervisor's ±0.8% can, and a wrong pick is dropped within 3 s.
    return [{
      type: 'rx-debug',
      state: 'DECODING',
      avgFreq: 1200,
      detail: `Sync-interval auto-start: ${match.key} (period ${Math.round(median / SAMPLE_RATE * 1000)} ms, no VIS heard)`,
    }, {
      // Announce the mode like a VIS would (auto: true = identified from the
      // line rate). Without this the pop-out kept the PREVIOUS lock's canvas
      // size and painted the new image's rows into it — the "distorted image"
      // after a wrong lock (WB8IMY 2026-09-26).
      type: 'rx-vis', mode: match.key, modeName: this.mode.name, width: this.mode.width, height: this.mode.height, auto: true,
    }];
  }

  // Sync-onset tracking for the no-VIS auto-start. Runs in BOTH pre-decode
  // states (IDLE and LEADER): mid-image content can sustain enough 1900 Hz
  // energy to false-lock the leader detector, and while the machine hunts
  // for a break/VIS that never comes it would otherwise be blind to the
  // very sync pattern that identifies the transmission.
  _trackIdleSync(e12, e19) {
    this._idleSampleCounter++;
    // Onset = e12 rising well above its own slow baseline (τ=200 ms EMA of
    // content leakage into the sync band). The plain _isSyncTone boolean
    // (e12 > e19·1.4) can't fire mid-image: short Martin/Scottie syncs only
    // partially charge the 20 ms-rise envelope while the 1900 Hz detector
    // still carries content residue. A relative rising edge fires on every
    // line sync regardless; interval consistency does the noise rejection.
    this._idleSyncBase += this._idleSyncBaseAlpha * (e12 - this._idleSyncBase);
    const onsetThr = Math.max(ENV_THRESHOLD_MIN, this._idleSyncBase * 2);
    if (!this._idleSyncActive && e12 > onsetThr) {
      this._idleSyncActive = true;
      this._idleSyncOnsets.push(this._idleSampleCounter);
      if (this._idleSyncOnsets.length > 12) this._idleSyncOnsets.shift();
      return this._trySyncIntervalStart();
    }
    if (this._idleSyncActive
        && e12 < Math.max(ENV_THRESHOLD_MIN * 0.75, this._idleSyncBase * 1.3)) {
      this._idleSyncActive = false;
    }
    return null;
  }

  // STATE_IDLE: wait for sustained 1900 Hz leader energy.
  _stateIdle({ freq, rawFreq, e19, e12, mag }) {
    this._afcTrack(rawFreq, mag);
    const started = this._trackIdleSync(e12, e19);
    if (started) return started;
    if (this._isLeaderTone(e19, e12)) {
      this.leaderSamples++;
      // Use raw (pre-offset) frequency for calibration
      this.leaderFreqAccum += rawFreq;
      this.leaderFreqSqAccum += rawFreq * rawFreq;
      this.leaderFreqCount++;
      if (this.leaderSamples >= this.leaderMinSamples) {
        const measuredLeader = this.leaderFreqAccum / this.leaderFreqCount;
        const variance = Math.max(0, this.leaderFreqSqAccum / this.leaderFreqCount - measuredLeader * measuredLeader);
        const leaderStd = Math.sqrt(variance);
        // Noise gate: a real leader is a stable tone at the (AFC-retuned)
        // detector center. Reject band noise that merely sustained envelope
        // energy — its measured frequency is off-center and/or wildly
        // variant. Validate against 1900+toneOffset so an AFC capture at,
        // say, +200 Hz isn't rejected by the absolute-1900 test; freqOffset
        // below stays ABSOLUTE (measured − 1900) so pixel mapping is exact.
        if (Math.abs(measuredLeader - (1900 + this.toneOffset)) > LEADER_MEAN_TOL_HZ || leaderStd > LEADER_STD_MAX_HZ) {
          this.leaderSamples = 0;
          this.leaderFreqAccum = 0;
          this.leaderFreqSqAccum = 0;
          this.leaderFreqCount = 0;
          return {
            type: 'rx-debug',
            state: 'IDLE',
            avgFreq: Math.round(measuredLeader),
            detail: `Leader rejected as noise (mean=${Math.round(measuredLeader)}Hz std=${Math.round(leaderStd)}Hz)`,
          };
        }
        this.freqOffset = measuredLeader - 1900;
        this.leaderFreqAccum = 0;
        this.leaderFreqSqAccum = 0;
        this.leaderFreqCount = 0;
        this.state = STATE_LEADER;
        this.breakSeen = false;
        this.secondLeaderSamples = 0;
        this._transitionGrace = 0;
        this._leaderRecal = [];
        return {
          type: 'rx-debug',
          state: 'LEADER',
          avgFreq: Math.round(measuredLeader),
          detail: 'Leader detected, offset=' + Math.round(this.freqOffset) + ' Hz',
        };
      }
    } else {
      this.leaderSamples = Math.max(0, this.leaderSamples - 2);
      if (this.leaderSamples === 0) {
        this.leaderFreqAccum = 0;
        this.leaderFreqSqAccum = 0;
        this.leaderFreqCount = 0;
      }
    }
    return null;
  }

  // STATE_LEADER: after initial leader, expect 1200 Hz break -> second leader -> 1200 Hz start bit.
  _stateLeader({ e12, e19, rawFreq }) {
    const isLeader = this._isLeaderTone(e19, e12);
    const isBreak  = this._isSyncTone(e12, e19);
    if (isLeader && this._leaderRecal && this._leaderRecal.length < SAMPLE_RATE) this._leaderRecal.push(rawFreq);
    // Keep the no-VIS sync tracker alive: a false leader-lock on image
    // content must not blind the auto-start (see _trackIdleSync). A real
    // VIS break adds one onset here — harmless, it never forms 5
    // line-period-consistent intervals.
    const syncStarted = this._trackIdleSync(e12, e19);
    if (syncStarted) return syncStarted;

    if (!this.breakSeen) {
      if (isLeader) {
        this._transitionGrace = 0;
      } else if (isBreak) {
        this.breakSeen = true;
        this.secondLeaderSamples = 0;
        this._transitionGrace = 0;
        return { type: 'rx-debug', state: 'LEADER', avgFreq: 1200, detail: '1200 Hz break detected' };
      } else {
        this._transitionGrace++;
        // Generous grace — envelope detectors have ~20 ms rise time
        if (this._transitionGrace > Math.round(SAMPLE_RATE * 0.04)) {
          this.state = STATE_IDLE;
          this.leaderSamples = 0;
          return { type: 'rx-debug', state: 'IDLE', avgFreq: 0, detail: 'Leader lost before break' };
        }
      }
    } else {
      if (isLeader) {
        this.secondLeaderSamples++;
        this._transitionGrace = 0;
      } else if (this.secondLeaderSamples > Math.round(SAMPLE_RATE * 0.03) && isBreak) {
        // 30ms+ of second leader, now start bit (1200 Hz) — VIS begins
        this.state = STATE_VIS_START;
        this.visStartSamples = 0;
        const recal = this._recalibrateFromLeader();
        return { type: 'rx-debug', state: 'VIS_START', avgFreq: 1200, detail: 'VIS start bit detected' + recal };
      } else if (isBreak) {
        this._transitionGrace = 0;
      } else {
        this._transitionGrace++;
        if (this._transitionGrace > Math.round(SAMPLE_RATE * 0.04)) {
          this.state = STATE_IDLE;
          this.leaderSamples = 0;
          return { type: 'rx-debug', state: 'IDLE', avgFreq: 0, detail: 'Second leader lost' };
        }
      }
    }
    return null;
  }

  // Re-measure the station's leader from the pure-leader samples LEADER saw
  // (see LEADER_RECAL_MIN_S) and retune the detectors when it is off-tune.
  // Returns a note for the debug line ('' when nothing changed).
  _recalibrateFromLeader() {
    const f = this._leaderRecal;
    this._leaderRecal = null;
    if (!f || f.length < SAMPLE_RATE * LEADER_RECAL_MIN_S) return '';
    const sorted = Float32Array.from(f).sort();
    const med = sorted[sorted.length >> 1];
    if (Math.abs(med - (1900 + this.toneOffset)) > LEADER_MEAN_TOL_HZ) return '';
    const before = this.freqOffset;
    this.freqOffset = med - 1900;
    let note = ` (leader ${Math.round(med)} Hz, pixel offset ${Math.round(before)} -> ${Math.round(this.freqOffset)} Hz`;
    if (Math.abs(this.freqOffset - this.toneOffset) >= LEADER_RETUNE_MIN_HZ
        && Math.abs(this.freqOffset) <= AFC_MAX_OFFSET_HZ) {
      this._setToneOffset(Math.round(this.freqOffset));
      note += `, detectors retuned to ${Math.round(this.toneOffset)} Hz`;
    }
    return note + ')';
  }

  // STATE_VIS_START: consume the 1200 Hz start bit (30 ms).
  _stateVisStart() {
    this.visStartSamples++;
    // Allow small settle window past the nominal 30 ms for envelope fall time
    const settleExtra = Math.round(SAMPLE_RATE * 0.004);
    if (this.visStartSamples >= this.visExpectedSamples + settleExtra) {
      this.state = STATE_VIS_BITS;
      this.visBits = [];
      this._visEvidence = [];
      this.visBitSamples = 0;
      this.visBitE11 = 0;
      this.visBitE13 = 0;
      this.visBitE19 = 0;
      this.visBitCount = 0;
    }
    return null;
  }

  // STATE_VIS_BITS: 7 data bits + 1 parity + stop bit. 1100 Hz = 1, 1300 Hz = 0.
  // Accumulate narrowband tone envelopes in the center 60% of each bit window
  // to avoid transition ringing.
  _stateVisBits({ e11, e13, e19 }) {
    this.visBitSamples++;
    const margin = Math.round(this.visExpectedSamples * 0.2);
    if (this.visBitSamples > margin && this.visBitSamples < this.visExpectedSamples - margin) {
      this.visBitE11 += e11;
      this.visBitE13 += e13;
      this.visBitE19 += e19;
    }

    if (this.visBitSamples >= this.visExpectedSamples) {
      const E11 = this.visBitE11;
      const E13 = this.visBitE13;
      const E19 = this.visBitE19;
      this.visBitSamples = 0;
      this.visBitE11 = 0;
      this.visBitE13 = 0;
      this.visBitE19 = 0;

      if (this.visBitCount < 8) {
        // Per-bit tone evidence; decideVisBits() qualifies every bit (see
        // VIS_BIT_DOMINANCE) before any of them is believed.
        this.visBits.push(E11 > E13 ? 1 : 0);
        this._visEvidence[this.visBitCount] = { e11: E11, e13: E13, e19: E19 };
      }
      this.visBitCount++;

      if (this.visBitCount >= 9) {
        // 7 data + parity + stop consumed
        const verdict = decideVisBits(this._visEvidence);
        if (verdict.ok) {
          this._enterDecodingMode(verdict.modeKey);
          return { type: 'rx-vis', mode: verdict.modeKey, modeName: this.mode.name, width: this.mode.width, height: this.mode.height, visCode: verdict.code };
        } else {
          const detail = 'VIS rejected (' + verdict.reason + ') code=' + verdict.code + ' bits=[' + this.visBits.join('') + ']';
          this.state = STATE_IDLE;
          this.leaderSamples = 0;
          return { type: 'rx-debug', state: 'IDLE', avgFreq: 0, detail };
        }
      }
    }
    return null;
  }

  // Append one raw audio sample to the two-pass buffer, growing if needed.
  // Pre-sized in _enterDecodingMode for the typical mode; growth here is
  // a fallback for over-long captures (drifted + padded).
  _captureRaw(sample) {
    if (this._rawBufferLen >= this._rawBuffer.length) {
      const next = new Float32Array(this._rawBuffer.length + (48000 * 4)); // +4s
      next.set(this._rawBuffer);
      this._rawBuffer = next;
    }
    this._rawBuffer[this._rawBufferLen++] = sample;
  }

  // Manual re-decode of the retained raw-audio buffer — MMSSTV's "replay
  // from RX buffer" (2026-07-07). The buffer holds the last transmission
  // from leader/first-sync onward; slantPpm optionally resamples to undo a
  // user-observed slant before the replay. Human-initiated, so the quality
  // gate never fully rejects: worst case the result comes back weak-tier.
  redecodeBuffer({ slantPpm = 0 } = {}) {
    if (!this._rawBuffer || !this._rawBufferLen) return null;
    const src = slantPpm
      ? this._resampleRaw(this._rawBuffer, this._rawBufferLen, 1 / (1 + slantPpm * 1e-6))
      : this._rawBuffer.subarray(0, this._rawBufferLen);
    const replay = new SstvDecoder();
    replay._replayMode = true;
    replay._manualEmit = true;
    replay.toneOffset = this.toneOffset; // keep the AFC capture
    replay._initFilters();
    let image = null;
    const CHUNK = 4096;
    for (let i = 0; i < src.length; i += CHUNK) {
      const chunk = new Float32Array(src.subarray(i, Math.min(i + CHUNK, src.length)));
      for (const r of replay.processSamples(chunk)) {
        if (r.type === 'rx-image') image = r;
      }
    }
    if (!image && replay.mode && replay.lineNum > 4) {
      const forced = replay._emitImage();
      if (forced && forced.type === 'rx-image') image = forced;
    }
    if (image) {
      image.redecode = true;
      image.stats = image.stats || {};
      image.stats.redecode = true;
      if (slantPpm) image.stats.redecodePpm = slantPpm;
    }
    return image;
  }

  // Linear-interp resample of the raw audio buffer to undo encoder
  // clock drift. ratio > 1 inserts samples; < 1 drops them.
  //
  // Resampler experiments (2026-05-31, all gave same matrix-pass-count
  // of 12/15, none closed the remaining Robot drift cases):
  //   - Linear (here): 12s matrix runtime. Baseline.
  //   - Sinc Lanczos-3 (16-tap): +1.5 dB Martin/Robot36 but -0.5 dB
  //     Scottie1 (ringing on G→B channel transitions). 6× slower.
  //   - Catmull-Rom cubic (4-tap): also -0.5 dB Scottie1. 5× slower.
  //
  // Conclusion: Scottie's per-pixel median-of-trimmed-middle pixel
  // sampling is brittle to smoother (higher-order) interpolators —
  // they introduce sub-sample-level smearing the median can't reject.
  // Linear's "noisy at boundaries" interpolation actually helps
  // Scottie's median sampling reject the boundary samples cleanly.
  // Keep linear; the Robot drift cases need attack via a different
  // path (chroma re-sampling or skip-replay-for-YCbCr).
  _resampleRaw(buf, len, ratio) {
    const outLen = Math.round(len * ratio);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const src = i / ratio;
      const i0 = Math.floor(src);
      const i1 = Math.min(i0 + 1, len - 1);
      const frac = src - i0;
      out[i] = buf[i0] * (1 - frac) + buf[i1] * frac;
    }
    return out;
  }

  _enterDecodingMode(modeKey) {
    this.modeKey = modeKey;
    this.mode = MODES[modeKey];
    this.state = STATE_DECODING;
    this.lineNum = 0;
    this.sampleCounter = 0;
    this.lineFreqs = [];
    this._prevLineFreqs = null;
    this.lineSyncEnv = [];
    this.imageData = new Uint8ClampedArray(this.mode.width * this.mode.height * 4);
    for (let p = 3; p < this.imageData.length; p += 4) this.imageData[p] = 255;
    // Two-pass raw-audio buffer is initialized lazily in processSamples
    // the moment we leave IDLE — see comment there.
    this._twoPassDone = false;
    this.prevCr = null;
    this.prevCb = null;
    // Per-line chroma & luma history for Robot 36 bilateral interp.
    // chromaByLine[y] = { isCr, vals: Uint8Array(w) }; yByLine[y] = Uint8Array(w).
    // Bilateral re-render of line y-1 fires when y arrives, averaging the
    // missing chroma component from y-2 and y. Memory is bounded (height *
    // width * ~3 bytes ≈ 230KB for Robot 36).
    if (this.mode.colorSpace === 'ycbcr' && this.mode.halfChrom) {
      this.chromaByLine = new Array(this.mode.height);
      this.yByLine = new Array(this.mode.height);
    } else {
      this.chromaByLine = null;
      this.yByLine = null;
    }
    this.slantRegressor.reset();
    this.slantFactor = 1.0;
    this.slantIter = 0;
    this._slantDriftDetected = false;
    this.lineLenNominal = this._nominalLineSamples();
    this._lineSyncPeak = 0;
    this._lineSyncPeakIdx = -1;
    this._resetRawPeak();
    // Reset tone envelopes so VIS stop-bit energy doesn't bias line 0's
    // sync-peak tracking and confuse the per-line anchor.
    this.env1200.reset();
    this.env1900.reset();
    this.env1100.reset();
    this.env1300.reset();
    // Running estimate of line-start position in buffer — used as fallback
    // when sync can't be detected in the current line (e.g. final line).
    this._lastLineStart = null;
    this._lineStartHist = null;
    // Lock supervision + mid-image VIS watcher (see LOCK_PERIOD_TOL).
    this._lock = {
      t: 0,              // samples since the lock began
      base: 0,           // slow e12 baseline (same onset rule as _trackIdleSync)
      active: false,
      onsets: [],        // recent onset times (in t)
      matches: 0,
      lastMatchT: 0,
      confirmed: false,
    };
    this._resetVisWatch();
  }

  // A complete pulse falls back after its peak. One still rising at the end
  // of the buffer spans the cut, and half a pulse anchors worse than the
  // previous line's start (Martin M1 lost 1 dB on busy lines that way).
  _envFallsAfter(idx, level) {
    const env = this.lineSyncEnv;
    for (let i = idx + 1; i < env.length; i++) if (env[i] < level) return true;
    return false;
  }

  _resetRawPeak() {
    this._rawPeak = 0;
    this._rawPeakIdx = -1;
    this._rawRunMin = Infinity;
    this._rawMinAtPeak = Infinity;
  }

  _resetVisWatch() {
    this._watch = {
      phase: 0,          // 0 leader, 1 await break, 2 second leader, 3 start bit, 4 bits
      lead: 0,
      leadStartRaw: null,
      grace: 0,
      lead2: 0,
      fSum: 0, fSq: 0, fN: 0,
      cnt: 0,
      bitCount: 0,
      e11: 0, e13: 0, e19: 0,
      ev: [],
    };
  }

  // Per-sample lock supervision. Returns a result when the lock is abandoned
  // or closed, else null. Only ever ENDS a decode — while it returns null the
  // decode is untouched, so a genuine image is byte-identical with or without it.
  _superviseLock(e12) {
    const lk = this._lock;
    lk.t++;
    lk.base += this._idleSyncBaseAlpha * (e12 - lk.base);
    const period = this.getLineSamples();
    if (!lk.active && e12 > Math.max(ENV_THRESHOLD_MIN, lk.base * 2)) {
      lk.active = true;
      for (let i = lk.onsets.length - 1; i >= 0; i--) {
        const d = lk.t - lk.onsets[i];
        if (d > period * (1 + LOCK_PERIOD_TOL)) break;
        if (Math.abs(d - period) <= period * LOCK_PERIOD_TOL) {
          lk.matches++;
          lk.lastMatchT = lk.t;
          break;
        }
      }
      lk.onsets.push(lk.t);
      if (lk.onsets.length > 16) lk.onsets.shift();
      if (!lk.confirmed && lk.matches >= LOCK_CONFIRM_MATCHES) lk.confirmed = true;
    } else if (lk.active && e12 < Math.max(ENV_THRESHOLD_MIN * 0.75, lk.base * 1.3)) {
      lk.active = false;
    }
    if (!lk.confirmed) {
      if (lk.t >= Math.max(period * LOCK_CHECK_LINES, SAMPLE_RATE * LOCK_CHECK_MIN_S)) {
        return this._abandonLock('no-sync',
          `no line sync at ${this.mode.name}'s ${Math.round(period / SAMPLE_RATE * 1000)} ms line period in ${(lk.t / SAMPLE_RATE).toFixed(1)} s (${lk.matches} matched)`);
      }
    } else if (lk.t - lk.lastMatchT >= Math.max(period * LOCK_LOST_LINES, SAMPLE_RATE * LOCK_LOST_MIN_S)) {
      const secs = ((lk.t - lk.lastMatchT) / SAMPLE_RATE).toFixed(1);
      if (this.mode && this.lineNum >= this.mode.height * 0.5) {
        // Most of the picture is in: finish it (the quality gate decides).
        const mode = this.modeKey;
        const modeName = this.mode.name;
        const line = this.lineNum;
        const done = this._emitImage({ keepFilters: true });
        this._seedIdleSyncFrom(lk);
        if (done && done.type === 'rx-image') return done;
        // Discarded by the quality gate: still tell the host the lock ended.
        return [done, {
          type: 'rx-lock-lost', mode, modeName, reason: 'signal-lost',
          detail: `Lock on ${modeName} closed — line sync gone for ${secs} s at line ${line}/${MODES[mode].height}, picture failed the quality gate`,
        }];
      }
      return this._abandonLock('signal-lost', `line sync gone for ${secs} s at line ${this.lineNum}/${this.mode.height}`);
    }
    return null;
  }

  // Leave a lock without an image: back to IDLE, keeping the filters running
  // and handing the sync onsets just heard to the no-VIS auto-start, so the
  // REAL mode is recognised at its next sync instead of five syncs later.
  _abandonLock(reason, why) {
    const lk = this._lock;
    const mode = this.modeKey;
    const modeName = this.mode ? this.mode.name : mode;
    this._initState();
    this._seedIdleSyncFrom(lk);
    return {
      type: 'rx-lock-lost',
      mode,
      modeName,
      reason,
      detail: `Lock on ${modeName} abandoned — ${why}`,
    };
  }

  _seedIdleSyncFrom(lk) {
    if (this.state !== STATE_IDLE) return;
    this._idleSampleCounter = lk.t;
    this._idleSyncOnsets = lk.onsets.slice(-12);
    this._idleSyncBase = lk.base;
    this._idleSyncActive = lk.active;
  }

  // Mid-image VIS watcher: the leader–break–leader–start–bits sequence of a
  // NEW header, read with the same qualified bit decision as IDLE. Image
  // content walks through the first four phases constantly (grey scans are
  // 1900 Hz, line syncs are 1200 Hz) and is stopped by the bit test; a real
  // header restarts the decode on its mode. Returns a result array or null.
  _watchForVis({ e12, e19, e11, e13, rawFreq }) {
    const w = this._watch;
    const isLeader = this._isLeaderTone(e19, e12);
    const isBreak = this._isSyncTone(e12, e19);
    const graceMax = Math.round(SAMPLE_RATE * 0.04);
    switch (w.phase) {
      case 0:
        if (isLeader) {
          if (w.lead === 0) {
            // Where this header's audio starts in the raw capture (a little
            // before the envelope crossed), so the new image's two-pass
            // replay begins at its own leader.
            w.leadStartRaw = this._rawBuffer && !this._replayMode
              ? Math.max(0, this._rawBufferLen - 1 - Math.round(SAMPLE_RATE * 0.05)) : null;
          }
          w.lead++;
          if (w.lead >= Math.round(SAMPLE_RATE * WATCH_LEADER_MS / 1000)) { w.phase = 1; w.grace = 0; }
        } else {
          w.lead = Math.max(0, w.lead - 2);
        }
        return null;
      case 1:
        if (isLeader) w.grace = 0;
        else if (isBreak) { w.phase = 2; w.lead2 = 0; w.grace = 0; w.fSum = 0; w.fSq = 0; w.fN = 0; }
        else if (++w.grace > graceMax) { w.phase = 0; w.lead = 0; }
        return null;
      case 2:
        if (isLeader) {
          w.lead2++; w.grace = 0;
          w.fSum += rawFreq; w.fSq += rawFreq * rawFreq; w.fN++;
        } else if (isBreak && w.lead2 >= Math.round(SAMPLE_RATE * WATCH_LEADER2_MS / 1000)) {
          w.phase = 3; w.cnt = 0;
        } else if (isBreak) {
          w.grace = 0;
        } else if (++w.grace > graceMax) {
          w.phase = 0; w.lead = 0;
        }
        return null;
      case 3:
        if (++w.cnt >= this.visExpectedSamples + Math.round(SAMPLE_RATE * 0.004)) {
          w.phase = 4; w.cnt = 0; w.bitCount = 0; w.ev = [];
          w.e11 = 0; w.e13 = 0; w.e19 = 0;
        }
        return null;
      case 4: {
        w.cnt++;
        const margin = Math.round(this.visExpectedSamples * 0.2);
        if (w.cnt > margin && w.cnt < this.visExpectedSamples - margin) {
          w.e11 += e11; w.e13 += e13; w.e19 += e19;
        }
        if (w.cnt < this.visExpectedSamples) return null;
        if (w.bitCount < 8) w.ev.push({ e11: w.e11, e13: w.e13, e19: w.e19 });
        w.bitCount++;
        w.cnt = 0; w.e11 = 0; w.e13 = 0; w.e19 = 0;
        if (w.bitCount < 9) return null;
        const verdict = decideVisBits(w.ev);
        if (!verdict.ok) { this._resetVisWatch(); return null; }
        return this._restartOnVis(verdict, w);
      }
    }
    return null;
  }

  // A valid header arrived during a lock: close the current image (emitted
  // through the quality gate if at least half of it is in, else abandoned)
  // and start the new one — MMSSTV behaviour; before 2026-09-26 the header
  // was ignored until the old image's nominal length ran out.
  _restartOnVis(verdict, w) {
    const prevKey = this.modeKey;
    const prevName = this.mode.name;
    const prevLine = this.lineNum;
    const prevFreqOffset = this.freqOffset;
    // Move the new header's audio out of the old capture so the old image's
    // two-pass replay sees only itself and the new one's starts at its leader.
    let tail = null;
    if (this._rawBuffer && !this._replayMode && w.leadStartRaw != null && w.leadStartRaw < this._rawBufferLen) {
      tail = this._rawBuffer.slice(w.leadStartRaw, this._rawBufferLen);
      this._rawBufferLen = w.leadStartRaw;
    }
    let first;
    if (this.lineNum >= this.mode.height * 0.5) {
      first = this._emitImage({ keepFilters: true });
    } else {
      this._initState();
      first = {
        type: 'rx-lock-lost', mode: prevKey, modeName: prevName, reason: 'new-vis',
        detail: `Lock on ${prevName} abandoned — new VIS header (${MODES[verdict.modeKey].name}) at line ${prevLine}/${MODES[prevKey].height}`,
      };
    }
    // Same station, most likely: keep its calibration unless the new leader
    // measures cleanly (below).
    this.freqOffset = prevFreqOffset;
    if (tail) {
      this._rawBuffer.set(tail, 0);
      this._rawBufferLen = tail.length;
      this._rawCaptureArmed = true;
    }
    // Pixel calibration from the new leader, exactly as IDLE does it
    // (mean within LEADER_MEAN_TOL_HZ of the detector centre).
    if (w.fN > 0) {
      const mean = w.fSum / w.fN;
      const std = Math.sqrt(Math.max(0, w.fSq / w.fN - mean * mean));
      if (Math.abs(mean - (1900 + this.toneOffset)) <= LEADER_MEAN_TOL_HZ && std <= LEADER_STD_MAX_HZ) {
        this.freqOffset = mean - 1900;
      }
    }
    // The new station's level: what LEADER would have applied at its start bit.
    const floor = INPUT_REF_MAG * INPUT_REF_MIN;
    this._inGain = Math.max(1, INPUT_TARGET * INPUT_REF_MAG / (this._inPeak > floor ? this._inPeak : floor));
    this._enterDecodingMode(verdict.modeKey);
    return [first, { type: 'rx-vis', mode: verdict.modeKey, modeName: this.mode.name, width: this.mode.width, height: this.mode.height, visCode: verdict.code, midLock: true }];
  }

  // --- Decoding loop ---

  _stateDecoding(dsp) {
    const { freq, e12 } = dsp;
    // A new header outranks the current lock; a lock whose syncs are not at
    // its own line period is let go. Both only ever END a decode.
    const restarted = this._watchForVis(dsp);
    if (restarted) return restarted;
    const ended = this._superviseLock(e12);
    if (ended) return ended;
    this.lineFreqs.push(freq);
    this.lineSyncEnv.push(e12);
    this.sampleCounter++;
    // Peak tracking with "fresh pulse" guard: once a buffer begins, ignore
    // envelope peaks until it has dipped to near-zero. This rejects decaying
    // residue from the previous line's sync (which could otherwise latch the
    // peak at buffer start when a sync pulse spans a buffer boundary).
    //
    // AFC-retuned decodes get a TIME-BASED arm fallback (2026-07-07): with
    // the detectors shifted toward the image band, mid-line content leaks a
    // floor into the sync envelope that can sit a hair above the absolute
    // arm constant — e.g. +200 Hz off-tune gave a 0.0209 floor vs the 0.02
    // threshold, so the guard never re-armed and every line lost its sync
    // (sync=0%, decode discarded). 25% into the line the previous pulse's
    // decay (τ≈20 ms) is long gone in every mode, so arming there preserves
    // the fresh-pulse intent without a level heuristic. STRICTLY gated on
    // an active AFC retune: on-frequency decodes keep the byte-identical
    // absolute path — two level-based variants of this fallback shifted
    // which lines contributed slant-regressor points on clean signals and
    // cost the martin1 clean ratchet ~1 dB. Don't widen the gate.
    const lineSamples = this.getLineSamples();
    if (!this._envSawLow) {
      if (e12 < ENV_THRESHOLD_MIN) this._envSawLow = true;
      else if (Math.abs(this.toneOffset) >= AFC_MIN_DELTA_HZ
               && this.lineFreqs.length > lineSamples * 0.25) {
        this._envSawLow = true;
      }
    } else if (e12 > this._lineSyncPeak) {
      this._lineSyncPeak = e12;
      this._lineSyncPeakIdx = this.lineFreqs.length - 1;
    }
    // Unguarded twin of the tracker above, for _finishLine's missed-pulse
    // check: the strongest envelope sample in the buffer and the lowest the
    // envelope had been before it.
    if (e12 < this._rawRunMin) this._rawRunMin = e12;
    if (e12 > this._rawPeak) {
      this._rawPeak = e12;
      this._rawPeakIdx = this.lineFreqs.length - 1;
      this._rawMinAtPeak = this._rawRunMin;
    }

    if (this.sampleCounter >= lineSamples) {
      const lineResult = this._finishLine();
      // The last line is painted too (#660): returning only the image dropped
      // its rx-line, so the window stopped at "Line 255/256 (99%)" and, when
      // the quality gate then discarded the picture, stayed there.
      if (this.lineNum >= this.mode.height) return [lineResult, this._emitImage()];
      return lineResult;
    }
    return null;
  }

  _finishLine() {
    const mode = this.mode;
    // Record sync peak for slant regression
    if (this._lineSyncPeakIdx >= 0) {
      this.slantRegressor.add(this.lineNum, this._lineSyncPeakIdx);
    }
    // Decode-quality gate — a real SSTV line has a strong 1200 Hz sync pulse.
    if (this._lineSyncPeakIdx >= 0 && this._lineSyncPeak > ENV_THRESHOLD_MIN * 2) {
      this._linesWithSync++;
      this._syncPeakCols.push(this._lineSyncPeakIdx);
    }
    // Continuous AFC: take median of smoothed freq over the sync plateau and
    // slowly nudge freqOffset so sync reads as 1200 Hz. This tracks radio drift.
    if (this._lineSyncPeakIdx >= 0 && this._lineSyncPeak > ENV_THRESHOLD_MIN * 2) {
      const plateauThreshold = this._lineSyncPeak * 0.7;
      const syncFreqs = [];
      for (let i = 0; i < this.lineSyncEnv.length; i++) {
        if (this.lineSyncEnv[i] > plateauThreshold) syncFreqs.push(this.lineFreqs[i]);
      }
      if (syncFreqs.length >= 10) {
        syncFreqs.sort((a, b) => a - b);
        const med = syncFreqs[Math.floor(syncFreqs.length / 2)];
        const err = med - 1200;
        if (Math.abs(err) < 80) this.freqOffset += 0.05 * err;
      }
    }
    // Two-pass receive: snapshot the raw line data BEFORE decoding so we
    // can re-decode at end-of-image with the final slantFactor. Lines
    // captured before the first slant refinement (line 12) get painted
    // with slantFactor=1.0, which leaves measurable PSNR loss in the
    // top of the image at ≥1000 ppm drift. Final-pass re-decode using
    // the converged slantFactor recovers those lines. Memory cost:
    // ~21000 floats per line × 256 lines ≈ 22 MB worst-case for a
    // Martin M1 RX. Acceptable for the duration of a single image.
    // K3SBP 2026-05-31.
    // Missed sync pulse. The fresh-pulse guard arms only once the envelope
    // dips under ENV_THRESHOLD_MIN, and busy picture content can hold the
    // 1200 Hz envelope just above it (0.023+) for the whole scan before the
    // sync. The guard then armed only AFTER the real pulse had decayed and
    // latched a 0.04 ripple near the end of the buffer instead of the 0.4
    // pulse: on Scottie that put the line start a whole colour scan late, red
    // fell off the end of the buffer (black) and blue showed red's picture
    // (found by the first-columns test, 2026-09-29; in every release). When
    // the buffer holds a pulse far stronger than the guarded peak, and the
    // envelope rose into it from well below (so it is a pulse, not the
    // previous line's sync decaying from the buffer start), use it. On a line
    // where the guard armed in time both trackers agree and nothing changes.
    // Placed AFTER the slant regressor, the sync-quality gate and the AFC:
    // those keep the guarded peak (feeding them the recovered pulses cost
    // Martin M1 10 dB at +2000 ppm); the recovered pulse only places the line.
    if (this._rawPeakIdx >= 0
        && this._rawPeak > ENV_THRESHOLD_MIN * 4
        && this._rawPeak > 2.5 * this._lineSyncPeak
        && this._rawMinAtPeak < 0.5 * this._rawPeak
        && this._envFallsAfter(this._rawPeakIdx, 0.5 * this._rawPeak)) {
      this._lineSyncPeak = this._rawPeak;
      this._lineSyncPeakIdx = this._rawPeakIdx;
    }
    if (!this._lineHistory) this._lineHistory = [];
    this._lineHistory.push({
      freqs: this.lineFreqs.slice(),
      syncPeakIdx: this._lineSyncPeakIdx,
      lineNum: this.lineNum,
    });
    const lineResult = this.decodeLine(this.lineFreqs);
    // The next line may START in this buffer: buffers are cut at a fixed
    // sample count, so when a line's sync lands in the second half of its
    // buffer the line began in the previous one (_computeLineStart returns a
    // negative start). Keep this buffer so extractChannel can read back into
    // it; without it the first pixels of the first colour had no samples and
    // decoded as black — the purple stripe down the left of Martin pictures
    // (green is Martin's first colour), wider in faster modes (K3SBP and
    // another operator, 2026-09-29; present since at least 1.10.15).
    this._prevLineFreqs = this.lineFreqs;
    this.lineFreqs = [];
    this.lineSyncEnv = [];
    this.sampleCounter = 0;
    // Remember this line's sync peak + envelope floor — the fresh-pulse
    // guard's adaptive arm threshold derives from both (see _stateDecoding).
    if (this._lineSyncPeak > 0) this._prevLineSyncPeak = this._lineSyncPeak;
    if (this._lineEnvMin !== undefined && this._lineEnvMin !== Infinity) {
      this._prevLineEnvMin = this._lineEnvMin;
    }
    // A full line with the guard never arming = the absolute threshold sits
    // below the content floor (off-tune/AFC-retuned signals) — enable the
    // adaptive rescue for the rest of this decode.
    if (!this._envSawLow && this.lineNum > 0) this._armRescue = true;
    this._lineEnvMin = Infinity;
    this._lineSyncPeak = 0;
    this._lineSyncPeakIdx = -1;
    this._resetRawPeak();
    this._envSawLow = false;
    // PD modes encode TWO image rows per audio "line pair", so advance
    // lineNum by 2 to keep the existing termination check (lineNum >=
    // mode.height) and imageData row indexing correct.
    this.lineNum += (this.mode && this.mode.colorSpace === 'pd') ? 2 : 1;
    // Periodically refine slant correction (iterative with tightening windows)
    this._updateSlant();
    return lineResult;
  }

  _updateSlant() {
    // Refine the rate correction in up to 5 iterative passes. After each
    // successful correction, reset the regressor so subsequent passes fit
    // only the residual drift (not the already-corrected historical data).
    //
    // First trigger moved from line 24 to 12 (2026-05-31 K3SBP). Earlier
    // refinement helps high-drift captures: at 1000+ ppm we were doing
    // ~24 lines of badly-skewed decode before the first correction, and
    // the later passes never fully caught up because the slant regressor
    // got contaminated by mis-detected sync columns from those early
    // skewed lines. Trigger at line 12 gets us a coarse correction
    // before the slant has dragged sync columns out of the unwrap window.
    // Trigger schedule rationale: first refinement at line 12 catches
    // big initial drift before mis-detected sync columns contaminate the
    // regressor (key for ≥1000ppm captures). Mid-image triggers refine
    // progressively. Post-128 triggers catch residual drift that would
    // otherwise let the second half of the image skew — vital for
    // 256-line modes (Martin/Scottie). K3SBP 2026-05-31.
    //
    // IMPORTANT: line 12 is load-bearing for Martin clean. Moving the
    // first trigger to line 16 was tried — improved drift cases by
    // 4-14 dB but regressed Martin clean from 44 → 22 dB. The
    // mechanism isn't fully understood but is reproducible. Don't
    // delay the first trigger past 12.
    const triggers = [12, 24, 40, 64, 96, 128, 160, 192, 224];
    if (this.slantIter >= triggers.length) return;
    if (this.lineNum < triggers[this.slantIter]) return;
    // YCbCr modes (Robot 36 / Robot 72) freeze late-trigger slant
    // updates ONLY when the signal hasn't shown significant drift.
    //
    // Reason: lines 97+ in YCbCr modes have noisy per-line sync (half-
    // chrom alternates Cr/Cb), so the late-trigger regressor fits on
    // a small set and over-corrects on slope noise. Worst-observed:
    // robot36 @ 30dB SNR seed=1 (probe 2026-05-31) where line 128
    // applied +81 ppm of fake "slope" — ruined bottom half (15.4 dB
    // vs 25 dB if late triggers are skipped).
    //
    // BUT for actually-drifted captures (±500 ppm or worse), late
    // triggers ARE needed because residual drift accumulates through
    // the second half. So: use the FIRST trigger's correction magnitude
    // as a "drift detector" — if line 12 corrected >300 ppm, this is
    // a drifted signal and we keep all triggers. Otherwise (clean or
    // noise-only), freeze after line 96.
    //
    // 300 ppm threshold: empirically separates clean/noise (~50–100
    // ppm corrections from sync jitter) from real encoder drift
    // (500+ ppm). Channel modes (Martin/Scottie) keep the full
    // schedule regardless — their late fits have many sync points
    // and don't over-correct.
    if (
      this.mode && this.mode.colorSpace === 'ycbcr' &&
      triggers[this.slantIter] > 96 &&
      !this._slantDriftDetected
    ) return;

    const lineWidth = this._nominalLineSamples();
    // Tolerance shrinks as we refine — outliers from later passes are
    // less likely with a near-correct slantFactor in place. Post-128
    // triggers stay at the tightest tolerance.
    const tolerances = [0.15, 0.10, 0.06, 0.04, 0.03, 0.025, 0.025, 0.025, 0.025].map(f => f * lineWidth);
    const tol = tolerances[this.slantIter];
    const fit = this.slantRegressor.compute(lineWidth, tol);
    if (fit) {
      const residual = fit.k0 / lineWidth;
      // Sanity-reject wildly off corrections. Cap shrinks with trigger
      // index: early triggers admit a wide range (≥1000 ppm encoder
      // drift is real), later triggers reject anything more than a
      // physically-plausible RESIDUAL after the bulk slant is known.
      //
      // Without this, noise-pattern flukes (e.g. robot36 @ 30dB seed=1
      // probe 2026-05-31) generate large late-image swings that distort
      // the second half of the picture. Real clocks don't change rate
      // mid-image; if the late regressor disagrees with the early one
      // by more than a few hundred ppm, the late one is the one that's
      // wrong.
      //
      // Trigger schedule: [12, 24, 40, 64, 96, 128, 160, 192, 224]
      //   0–1  (lines 12, 24)  → 2.0%  (catch big initial drift)
      //   2    (line 40)       → 0.5%
      //   3    (line 64)       → 0.2%
      //   4+   (line 96+)      → 0.1% (1000 ppm — physically improbable
      //                                residual once converged)
      const residualCaps = [0.02, 0.02, 0.005, 0.002, 0.001, 0.001, 0.001, 0.001, 0.001];
      const cap = residualCaps[this.slantIter] ?? 0.001;
      if (Math.abs(residual) < cap) {
        // Compose with existing correction so the factor accumulates instead
        // of decaying back toward 1.0 each iteration.
        this.slantFactor *= (1 + residual);
        this.slantRegressor.reset();
        // Drift detector: if the FIRST trigger (line 12) corrected
        // more than 300 ppm, treat this as a drifted signal and
        // continue late-trigger updates even on YCbCr modes (see
        // YCbCr freeze gate above).
        if (this.slantIter === 0 && Math.abs(residual) > 0.0003) {
          this._slantDriftDetected = true;
        }
      }
    }
    this.slantIter++;
  }

  // Current effective line length accounting for slant correction.
  getLineSamples() {
    return Math.round(this._nominalLineSamples() * this.slantFactor);
  }

  _nominalLineSamples() {
    return nominalLineSamplesFor(this.mode);
  }

  // Emit decoded image (full or partial), or discard it if the decode is noise.
  // opts.keepFilters: end the image but keep the DSP running (a lock closed
  // mid-stream by the supervisor or a new VIS — the audio continues).
  _emitImage(opts) {
    const done = (opts && opts.keepFilters) ? () => this._initState() : () => this.reset();
    // Compute the same metrics the gate uses, then log them either way.
    // N4RDX 2026-05-23 reported Scottie 2 producing visibly bad ("red")
    // decodes — without seeing the metric on a passing-but-bad image we
    // couldn't tell whether the gate was too lenient, the bias was off,
    // or his signal was just weak. Now every decode-end surfaces the
    // numbers; bug reports come with data.
    const total = this.mode ? this.mode.height : 1;
    const syncPct = Math.round((this._linesWithSync / Math.max(1, total)) * 100);
    const spread = this._computeSyncSpread();
    const stats = { mode: this.modeKey, sync: syncPct, spread: +spread.toFixed(3), lockSync: Math.round(this._lockMatchRatio(total) * 100) };

    // Decode-quality gate, TWO-TIER (2026-07-07, MMSSTV-parity roadmap #1) —
    // a real SSTV image has a strong 1200 Hz sync pulse at a consistent
    // column on essentially every line; a noise "decode" has neither.
    //   good   → emit + auto-save (unchanged behavior).
    //   weak   → EMIT with weak:true so the operator sees the noisy image
    //            (MMSSTV always paints something); main skips auto-save.
    //            Reaching here at all required a VIS lock with valid parity
    //            plus ≥half an image of lines — noise dies at the leader
    //            gate long before this point, and the false-emit guard in
    //            test/sstv-quality-test.js enforces that weak emissions
    //            never fire on the real band-noise fixtures.
    //   reject → drop silently (scattered sync = no real transmission).
    let tier = this._decodeQualityTier();
    // Manual redecode always shows SOMETHING — the human asked for it.
    if (tier === 'reject' && this._manualEmit) tier = 'weak';
    if (tier === 'reject') {
      done();
      return {
        type: 'rx-debug',
        state: 'IDLE',
        avgFreq: 0,
        detail: `Decode discarded — mode=${stats.mode} sync=${stats.sync}% spread=${stats.spread} lock=${stats.lockSync}% (gate: sync≥50%, spread<0.15)`,
        stats,
      };
    }
    if (tier === 'weak') {
      // Skip two-pass replay: the drift estimate is unreliable at low sync
      // ratios, and replay's own quality gate compares sync percentages
      // that are already in the noise here.
      stats.weak = true;
      const weakResult = {
        type: 'rx-image',
        imageData: this.imageData,
        width: this.mode.width,
        height: this.mode.height,
        mode: this.modeKey,
        weak: true,
        stats,
      };
      done();
      return weakResult;
    }
    // Phase 1 two-pass receive: if the streaming pass detected
    // significant clock drift, resample the captured raw audio buffer
    // by 1/slantFactor (undoing the drift on the wire) and re-decode
    // through a fresh decoder instance. The fresh decoder sees a
    // non-drifted signal, so slantFactor stays at 1.0 throughout and
    // every line uses correct timing — no per-line slant-correction
    // composition mismatch.
    //
    // Memory: the captured buffer is ~24MB for a Martin M1 at +1000ppm.
    // The fresh decoder allocates its own filters + imageData. Combined
    // peak is bounded and only held during the final-pass decode.
    //
    // Gated on |slantFactor - 1| > 100 ppm — below that the gain is
    // negligible and not worth the extra decode cost.
    // YCbCr modes (Robot 36 / Robot 72) gain less from two-pass than
    // GBR channel modes do — the linear-interp resample on chroma
    // bands costs more than the timing correction recovers (verified
    // bench 2026-05-31: robot72 streaming 21.6 dB → replay 21.0 dB at
    // +1000ppm). Keep streaming for them by default; revisit when a
    // chroma-aware resampler or sinc-shorter-window variant lands.
    // YCbCr replay results are non-uniform across drift directions:
    // robot36 -500 / robot72 +500 gain +4 dB with replay, but
    // robot36 +500 regresses by 1.8 dB. The current sync-ratio
    // quality gate is mode-agnostic and misses these chroma-resample
    // artifacts. Until a chroma-aware quality metric (or a chroma-
    // safe resampler) lands, keep streaming for YCbCr modes — they
    // benefit less than channel-mode (Martin/Scottie) two-pass.
    //   Bench 2026-05-31 (MAD regressor + replay-on for YCbCr):
    //     robot36 -500: 19.3 → 23.8 dB (+4.5) — gain
    //     robot72 +500: 20.4 → 24.6 dB (+4.2) — gain
    //     robot36 +500: 18.9 → 17.1 dB (-1.8) — loss, fails floor
    //   Net: skip replay for YCbCr until quality gate is smarter.
    // YCbCr replay still gated off. Three quality-gate attempts
    // tried 2026-05-31:
    //   1. Sync ratio only: passes too easily for chroma-resample
    //      artifacts. robot36 +500 lost 1.8 dB.
    //   2. Sharpness gate (mean horiz |Δpixel|, ratio ≥ 0.95):
    //      partial — fixed robot36 +500 but admitted robot36 +1000
    //      replay (-4.9 dB; sharper image but wrong colors).
    //   3. Sharpness gate strict (≥ 1.0): same issue — robot36
    //      +1000 replay was sharper than streaming but PSNR-bad.
    // The underlying problem: any cheap quality gate that uses
    // STREAMING vs REPLAY image features can be fooled when the
    // resampler produces a sharp-but-wrong-colored output. A
    // proper SSIM-style metric or a chroma-similarity score
    // would solve this; both are significant DSP work. Keeping
    // skip-for-YCbCr until that work lands.
    const skipReplayForMode = this.mode && this.mode.colorSpace === 'ycbcr';
    if (
      !this._replayMode &&
      !skipReplayForMode &&
      this._rawBuffer && this._rawBufferLen > 0 &&
      Math.abs(this.slantFactor - 1) > 1e-4
    ) {
      try {
        const finalSlant = this.slantFactor;
        // Resample the captured leader+VIS+image buffer by 1/slantFactor
        // to undo the encoder drift. Output is non-drifted by construction.
        const resampled = this._resampleRaw(this._rawBuffer, this._rawBufferLen, 1 / finalSlant);
        // Fresh decoder, replay-mode (no recursive raw buffering).
        // Replay runs full state machine (IDLE → LEADER → VIS → DECODING)
        // on the non-drifted audio, so its tone envelopes warm up
        // through the leader and line 0 sync detection works correctly.
        const replay = new SstvDecoder();
        replay._replayMode = true;
        // Feed the resampled buffer in chunks
        const CHUNK = 4096;
        let replayImage = null;
        for (let i = 0; i < resampled.length; i += CHUNK) {
          const chunk = resampled.subarray(i, Math.min(i + CHUNK, resampled.length));
          const out = replay.processSamples(chunk);
          for (const r of out) {
            if (r.type === 'rx-image') replayImage = r;
          }
        }
        // If replay didn't naturally emit an image (e.g. ran out of
        // padding), force a partial emission.
        if (!replayImage && replay.lineNum >= this.mode.height * 0.75) {
          replayImage = replay._emitImage();
          if (replayImage && replayImage.type !== 'rx-image') replayImage = null;
        }
        if (replayImage && replayImage.imageData && replayImage.mode === this.modeKey) {
          // Quality gate: only override streaming if replay shows
          // at-least-as-good alignment. Replay's sync ratio should be
          // ≥ streaming's (the resample removes drift, so per-line sync
          // should land MORE consistently). When it doesn't, replay
          // is likely worse than streaming and we keep streaming.
          // Observed in testing 2026-05-31: robot72 streaming gave
          // 21.6 dB, replay gave 21.0 dB because linear-interp
          // aliasing on the chroma scans cost more than the timing
          // correction gained. Gate prevents the regression.
          const rSync = replayImage.stats && replayImage.stats.sync != null
            ? replayImage.stats.sync : 0;
          if (rSync >= syncPct) {
            stats.twoPass = true;
            stats.replaySync = rSync;
            stats.replaySlant = ((finalSlant - 1) * 1e6).toFixed(0) + 'ppm';
            this.imageData = replayImage.imageData;
          } else {
            stats.twoPass = false;
            stats.twoPassReason = `replay sync ${rSync}% < streaming ${syncPct}% — kept streaming result`;
          }
        } else {
          stats.twoPass = false;
          stats.twoPassReason = `replay produced ${replay.lineNum}/${this.mode.height} lines, mode=${replay.modeKey} — kept streaming result`;
        }
      } catch (err) {
        stats.twoPass = false;
        stats.twoPassReason = 'replay threw: ' + (err && err.message ? err.message : err);
      }
    }

    const result = {
      type: 'rx-image',
      imageData: this.imageData,
      width: this.mode.width,
      height: this.mode.height,
      mode: this.modeKey,
      stats, // sync% + spread + two-pass info
    };
    done();
    return result;
  }

  // Sync-column std-dev as a fraction of line width. Returns Infinity when
  // we don't have enough samples (under 8 lines with sync).
  _computeSyncSpread() {
    const cols = this._syncPeakCols;
    if (!cols || cols.length < 8) return Infinity;
    const lineWidth = this.getLineSamples() || 1;
    let mean = 0;
    for (const c of cols) mean += c;
    mean /= cols.length;
    let varSum = 0;
    for (const c of cols) { const d = c - mean; varSum += d * d; }
    return Math.sqrt(varSum / cols.length) / lineWidth;
  }

  // True when the just-finished decode shows real SSTV structure: a 1200 Hz
  // sync pulse present on at least half the lines, landing at a consistent
  // column. Noise produces sparse, randomly-scattered sync peaks. Real sync
  // sits at a near-constant column (gradual slant only); noise scatters
  // uniformly, std ~= 0.29 of the width. 0.15 cleanly separates them.
  // Decode-quality gate: noise-rejection threshold for line-sync rate and
  // sync-column spread. Per-mode threshold via mode.syncGateMin (default
  // 0.5). Robot 36's half-chroma layout legitimately produces a lower
  // per-line sync count even on clean signals — the Y scan registers
  // strong sync but the alternating Cr/Cb scans do not, so the apparent
  // ratio caps near 50%. K3SBP 2026-05-31: clean robot36 decodes were
  // being rejected at sync=47% (just under the 0.5 hard threshold) and
  // never emitting rx-image despite producing 239/240 lines with PSNR
  // well above the 25 dB pass bar.
  _decodeLooksReal() {
    return this._decodeQualityTier() === 'good';
  }

  // Three-way version of the gate: 'good' (auto-save quality), 'weak'
  // (real transmission a human may still want to see — shown with a badge,
  // not auto-saved), 'reject' (noise). The weak floor scales with the
  // per-mode gate (Robot's legit sync ratio caps near 50%, so its weak
  // floor is proportionally lower), and the spread ceiling loosens from
  // 0.15 to 0.25 — still far below the ~0.29 uniform-scatter signature of
  // noise (see comment above _decodeLooksReal's original gate).
  _decodeQualityTier() {
    const total = this.mode ? this.mode.height : 0;
    if (total <= 0) return 'reject';
    const gateMin = this.mode && typeof this.mode.syncGateMin === 'number'
      ? this.mode.syncGateMin
      : 0.5;
    const syncRatio = this._linesWithSync / total;
    const spread = this._computeSyncSpread();
    if (syncRatio >= gateMin && spread < 0.15) return 'good';
    // Second witness (#660): the lock supervisor's line-period matches. The
    // per-line tracker above only counts a pulse once the envelope has
    // dipped under its fixed arm level, and dark, grey or busy pictures hold
    // the 1200 Hz envelope above that level on every line: a clean Martin 1
    // or PD-90 picture of a dark scene scored sync=0% and was discarded
    // after it had been painted in full. The supervisor's onsets are level-
    // relative and each match sits exactly one line period after another
    // onset, so the column is consistent by construction (no spread test is
    // needed) and noise cannot keep matching for a whole picture.
    const lockRatio = this._lockMatchRatio(total);
    if (lockRatio >= gateMin) return 'good';
    if (syncRatio >= gateMin * 0.5 && spread < 0.25) return 'weak';
    if (lockRatio >= gateMin * 0.5) return 'weak';
    return 'reject';
  }

  // Line-period sync matches seen by the lock supervisor during this
  // picture, as a fraction of its rows (PD: one per row pair, like the
  // per-line count, so the per-mode gate applies unchanged).
  _lockMatchRatio(total) {
    const lk = this._lock;
    if (!lk || !lk.confirmed || !(total > 0)) return 0;
    return lk.matches / total;
  }

  // Emit partial image only after a genuine stall — 3 line-widths of audio with
  // no line progress, signaling the transmission has ended. The "near end"
  // gate prevents false partials during the normal between-line gap.
  checkPartialImage() {
    if (this.state !== STATE_DECODING || !this.mode) return null;
    if (this.lineNum < this.mode.height * 0.5) return null;
    const lineLen = this._nominalLineSamples();
    if ((this._samplesSinceProgress || 0) < lineLen * 3) return null;
    // We've gone >=3 line-widths without completing a line — transmission ended.
    if (this.lineFreqs.length > lineLen * 0.5) {
      this.decodeLine(this.lineFreqs);
      this.lineNum++;
    }
    return this._emitImage();
  }

  // --- Per-line pixel extraction ---

  // Locate the strongest 1200 Hz sync pulse in the current line buffer and
  // return the sample index of the pulse's physical start.
  //
  // The envelope crosses half-amplitude AFTER the pulse begins — the BPF
  // Q=25 rings up with τ ≈ 6.6 ms. Time from pulse start to half-peak is
  // τ · ln(2 / (1 + exp(-T/τ))), which depends on the mode's sync duration.
  // We subtract that offset to return the pulse's physical start index.
  _findSyncStart() {
    const env = this.lineSyncEnv;
    if (!env || env.length === 0) return null;
    if (this._lineSyncPeak < ENV_THRESHOLD_MIN * 2) return null;

    // Sync-pulse width validation. The simple-max peak detector tracks
    // a single envelope sample's height; a brief noise impulse near
    // 1200 Hz can spike the envelope and beat the genuine sync plateau.
    // A real sync pulse maintains elevated envelope for ~syncMs; an
    // impulse falls back to noise floor within a few samples.
    //
    // Check: do at least 50% of the samples in a ±syncMs/2 window
    // around _lineSyncPeakIdx exceed peak*0.5? If yes, the peak is
    // broad (real sync). If no, the peak is narrow (impulse) — fall
    // back to a boxcar matched-filter peak which sums energy over a
    // syncMs-wide window and naturally rejects single-sample spikes.
    //
    // Discovered 2026-05-31 chasing robot36 @ 30dB seed=1 anomaly:
    // narrow noise impulses were beating the broad sync plateau on
    // ~5% of lines, pushing the slant regressor into bad fits late
    // in the image.
    const syncWidthSamples = Math.round(SAMPLE_RATE * this.mode.syncMs / 1000);
    let chosenPeakIdx = this._lineSyncPeakIdx;
    if (syncWidthSamples >= 8 && env.length > syncWidthSamples * 2) {
      // Width check around simple-max
      const halfPeakThresh = this._lineSyncPeak * 0.5;
      const halfW = syncWidthSamples >> 1;
      const lo = Math.max(0, this._lineSyncPeakIdx - halfW);
      const hi = Math.min(env.length, this._lineSyncPeakIdx + halfW);
      let elevated = 0;
      for (let i = lo; i < hi; i++) if (env[i] >= halfPeakThresh) elevated++;
      const width = (hi - lo) || 1;
      const broadEnough = elevated >= width * 0.5;
      if (!broadEnough) {
        // Simple-max peak is impulse-like. Find boxcar peak instead.
        let running = 0;
        for (let i = 0; i < syncWidthSamples; i++) running += env[i];
        let bestSum = running;
        let bestStart = 0;
        for (let i = syncWidthSamples; i < env.length; i++) {
          running += env[i] - env[i - syncWidthSamples];
          if (running > bestSum) { bestSum = running; bestStart = i - syncWidthSamples + 1; }
        }
        // Existing edge-detect walks back from this position; use the
        // window's end so it walks through the sync plateau.
        chosenPeakIdx = Math.min(env.length - 1, bestStart + syncWidthSamples - 1);
      }
    }

    const peakIdx = chosenPeakIdx;
    const half = this._lineSyncPeak * 0.5;
    let riseIdx = 0;
    for (let i = peakIdx - 1; i >= 0; i--) {
      if (env[i] < half) { riseIdx = i + 1; break; }
    }
    // Fitted empirically against measured transition offsets in Martin M1
    // (T=4.862 ms needs 126 samples) and Robot (T=9 ms needs 202 samples).
    const TAU_MS = 14.0;
    const FIXED_LAG_MS = 0.41;
    const T = this.mode.syncMs;
    const riseOffsetMs = FIXED_LAG_MS + TAU_MS * Math.log(2 / (1 + Math.exp(-T / TAU_MS)));
    const riseOffsetSamples = Math.round(SAMPLE_RATE * riseOffsetMs / 1000);
    return Math.max(0, riseIdx - riseOffsetSamples);
  }

  // Compute the line-start sample position in the buffer, given the detected
  // sync position and the mode's sync placement within a line. Falls back to
  // the last known line-start when this buffer has no usable sync (e.g. the
  // final line of a transmission, which isn't followed by another sync).
  _computeLineStart(mode, lineLen) {
    const syncStart = this._findSyncStart();
    let measured = null;
    if (syncStart != null) {
      if (mode.scottieLineOrder) {
        // Pre-sync content: sep + G + sep + B. Use pixel-rounded durations so
        // this matches what the encoder actually emitted. Slant-corrected
        // so we infer the sync position correctly on drifted signals.
        const sepLen = this._msS(mode.separatorMs);
        const chanLen = this._scanS(mode, mode.scanMs, mode.pixelMs, mode.width);
        measured = syncStart - (2 * sepLen + 2 * chanLen);
      } else if (syncStart >= lineLen * 0.5) {
        measured = syncStart - lineLen;
      } else {
        measured = syncStart;
        // A sync found inside the first sync-width of the buffer is THIS
        // line's own, clipped by the cut: its start reads as 0 although the
        // line began before the buffer. When the last line start sits just
        // before it, keep that one. Without this a line start creeping
        // toward the cut jumped by most of a sync width and the rest of the
        // picture slid sideways (PD-120 slipped a whole colour bar).
        const syncW = this._ms(mode.syncMs);
        const last = this._lastLineStart;
        if (syncStart < syncW && last != null && last < 0 && syncStart - last <= syncW) {
          measured = last - (mode.syncBiasSamples || 0);
        }
      }
      if (mode.syncBiasSamples) measured += mode.syncBiasSamples;
    }
    // Smooth per-line jitter using a running median of the last few
    // measurements. Per-line sync peak detection has natural jitter from
    // pixel-content leaking through the 1200 Hz BPF; the median rejects
    // occasional outliers while keeping the window short enough that the
    // fit tracks real clock drift without lagging badly.
    if (measured != null) {
      if (!this._lineStartHist) this._lineStartHist = [];
      this._lineStartHist.push(measured);
      if (this._lineStartHist.length > 5) this._lineStartHist.shift();
      const sorted = this._lineStartHist.slice().sort((a, b) => a - b);
      const med = sorted[Math.floor(sorted.length / 2)];
      this._lastLineStart = med;
      return med;
    }
    return this._lastLineStart;
  }

  // Convert ms -> sample count using the shared sample-rate rounding helper.
  _ms(ms) { return Math.round(SAMPLE_RATE * ms / 1000); }

  // Slant-corrected ms -> sample count. Use for per-channel and per-pixel
  // offsets WITHIN a line so the actual symbol length of a drifted
  // encoder tracks pixel sampling positions. CAVEAT: rounding per
  // _msS call absorbs sub-sample slant correction (e.g. Martin pixelMs
  // = 0.4576ms = 21.97 samples; ×0.999 = 21.95 → still rounds to 22).
  // An "accumulate float then round" variant was tried but broke the
  // existing pipeline calibration that's compensating for per-pixel
  // rounding elsewhere — see commit history 2026-05-31. K3SBP.
  _msS(ms) { return Math.round(SAMPLE_RATE * ms / 1000 * this.slantFactor); }

  /** One scan's length in samples, the way the encoder sent it: the whole
   *  scan (exact) or n per-pixel-rounded pixels (Martin, Robot 24). */
  _scanS(mode, scanMs, pixelMs, n) {
    return isExactScan(mode) ? this._msS(scanMs) : this._msS(pixelMs) * n;
  }

  /** An exact scan's unrounded length (pixel boundaries), else undefined. */
  _scanSpan(mode, scanMs) {
    return isExactScan(mode) ? SAMPLE_RATE * scanMs / 1000 * this.slantFactor : undefined;
  }

  decodeLine(freqs) {
    const mode = this.mode;
    const y = this.lineNum;
    // Anchor pixel extraction on the detected sync peak rather than on buffer
    // start. Due to VIS envelope-detection latency and cumulative per-line
    // timing slip, buffer[0] is rarely exactly at a line boundary — the true
    // sync pulse lives somewhere inside the buffer (often near the end).
    const syncPeakIdx = this._lineSyncPeakIdx;
    if (mode.colorSpace === 'pd')    return this.decodePdLine(freqs, y, syncPeakIdx);
    if (mode.colorSpace === 'ycbcr') return this.decodeYCbCrLine(freqs, y, syncPeakIdx);
    if (mode.scottieLineOrder)       return this.decodeScottieLine(freqs, y, syncPeakIdx);
    return this.decodeMartinLine(freqs, y, syncPeakIdx);
  }

  // Per-pixel frequency extraction. Each pixel window covers ~13 raw samples
  // for Robot/Scottie at 48 kHz; the freq trace ringing at channel/sync
  // boundaries spills 2–3 samples into adjacent pixels. We:
  //   1. Reject samples outside the pixel-tone band [1450, 2350] Hz —
  //      sync/porch leak shows up here as 1200/1500 Hz tails.
  //   2. Trim middle 50% (instead of 60%) to drop more boundary samples.
  //   3. Take the median of the trimmed set rather than its mean — median
  //      is unbiased by the few residual boundary samples still inside the
  //      window, while the trimmed mean drags toward whichever side of the
  //      transition contributes more samples.
  // Returns Uint8Array[numPixels].
  extractChannel(freqs, startSample, totalSamples, numPixels, span) {
    const values = new Uint8Array(numPixels);
    const tmp = [];
    // span: an exact scan's unrounded length, so pixel boundaries fall where
    // the encoder put them (round((x+1)S/n)), not on a rounded total.
    const T = span || totalSamples;
    for (let x = 0; x < numPixels; x++) {
      const pixStart = startSample + Math.round(x * T / numPixels);
      const pixEnd = startSample + Math.round((x + 1) * T / numPixels);
      tmp.length = 0;
      for (let s = pixStart; s < pixEnd; s++) {
        // s < 0: this line started in the previous buffer (see _finishLine).
        const prev = s < 0 && freqs === this.lineFreqs ? this._prevLineFreqs : null;
        if ((s >= 0 && s < freqs.length) || (prev && prev.length + s >= 0)) {
          const f = s >= 0 ? freqs[s] : prev[prev.length + s];
          // Out-of-band samples are smearing residue from sync (1200 Hz)
          // or — for chrom indicator regions — from sep tones at 1500/2300
          // that didn't fully decay. Drop them so they don't bias the
          // pixel estimate. Allow a small margin (50 Hz) since BLACK_FREQ
          // and WHITE_FREQ are exactly at the band edges.
          if (f >= BLACK_FREQ - 50 && f <= WHITE_FREQ + 50) tmp.push(f);
        }
      }
      let avgFreq;
      if (tmp.length >= 3) {
        tmp.sort((a, b) => a - b);
        // Median of middle 50% trimmed window
        const lo = Math.floor(tmp.length * 0.25);
        const hi = Math.ceil(tmp.length * 0.75);
        const mid = (lo + hi) >> 1;
        avgFreq = tmp[Math.max(lo, Math.min(hi - 1, mid))];
      } else if (tmp.length > 0) {
        avgFreq = tmp[Math.floor(tmp.length / 2)];
      } else {
        avgFreq = BLACK_FREQ;
      }
      values[x] = Math.max(0, Math.min(255, Math.round((avgFreq - BLACK_FREQ) / FREQ_RANGE * 255)));
    }
    return values;
  }

  // PD modes encode TWO image rows per audio "line pair":
  //   sync + porch + Y(top, w pixels) + Cr(avg of top+bot, w) +
  //   Cb(avg of top+bot, w) + Y(bot, w pixels)
  // Vertical chrominance is reconstructed by applying the SAME averaged
  // Cr/Cb to both rows. (Bilateral upscaling between line pairs could
  // improve smoothness but is a polish item — current approach matches
  // the encoder exactly so PSNR ceiling is at the encode round-trip
  // limit.) K3SBP 2026-05-31.
  decodePdLine(freqs, yTop, _syncPeakIdx) {
    const mode = this.mode;
    const w = mode.width;
    const yBot = Math.min(yTop + 1, mode.height - 1);
    const lineLen = freqs.length;
    let lineStart = this._computeLineStart(mode, lineLen);
    if (lineStart == null) lineStart = 0;
    // chanLen MUST mirror the encoder's per-pixel rounding (appendTone
    // does `round(pixelMs * fs / 1000)` per pixel, NOT in aggregate).
    // A "more accurate" `round(pixelMs * w * fs / 1000)` formulation
    // was tried 2026-05-31 — it lost 3–6 dB across PD modes because
    // every PD channel boundary then sat tens of samples off the
    // encoder's actual emission. Keep the per-pixel-rounded form.
    const chanLen = this._scanS(mode, mode.scanMs, mode.pixelMs, w);
    let offset = lineStart + this._msS(mode.syncMs + mode.porchMs);

    const span = this._scanSpan(mode, mode.scanMs);
    const yTopVals = this.extractChannel(freqs, offset, chanLen, w, span);
    offset += chanLen;
    const crVals = this.extractChannel(freqs, offset, chanLen, w, span);
    offset += chanLen;
    const cbVals = this.extractChannel(freqs, offset, chanLen, w, span);
    offset += chanLen;
    const yBotVals = this.extractChannel(freqs, offset, chanLen, w, span);

    // Convert each YCbCr pair → RGB. The shared Cr/Cb is applied to both
    // Y values (vertical chrominance interp = nearest-neighbor between
    // line pairs; MMSSTV uses linear interp across the y axis for a
    // slightly smoother result — future polish).
    function ycbcrToRgb(yv, cb, cr, into, idx) {
      // Encoder writes Y, Cb=128-0.169R-0.331G+0.500B, Cr=128+0.500R-0.419G-0.081B.
      // Inverse:
      const yC = yv;
      const cbC = cb - 128;
      const crC = cr - 128;
      const r = yC + 1.402 * crC;
      const g = yC - 0.344 * cbC - 0.714 * crC;
      const b = yC + 1.772 * cbC;
      into[idx]     = Math.max(0, Math.min(255, Math.round(r)));
      into[idx + 1] = Math.max(0, Math.min(255, Math.round(g)));
      into[idx + 2] = Math.max(0, Math.min(255, Math.round(b)));
      into[idx + 3] = 255;
    }

    for (let x = 0; x < w; x++) {
      ycbcrToRgb(yTopVals[x], cbVals[x], crVals[x], this.imageData, (yTop * w + x) * 4);
      if (yBot !== yTop) {
        ycbcrToRgb(yBotVals[x], cbVals[x], crVals[x], this.imageData, (yBot * w + x) * 4);
      }
    }
    const rgba = this.imageData.slice(yTop * w * 4, (yBot + 1) * w * 4);
    return { type: 'rx-line', line: yTop, totalLines: mode.height, rgba };
  }

  decodeMartinLine(freqs, y, _syncPeakIdx) {
    const mode = this.mode;
    const w = mode.width;
    const lineLen = freqs.length;
    let lineStart = this._computeLineStart(mode, lineLen);
    if (lineStart == null) lineStart = 0;
    // Channel positions from line start (in samples). All offsets are
    // slant-corrected — at +1000 ppm drift the actual symbol length is
    // 0.999 × nominal, so nominal offsets land progressively off as we
    // step through G/B/R. Using _msS scales all offsets by slantFactor.
    const postSync = lineStart + this._msS(mode.syncMs + mode.porchMs);
    const chanLen = this._msS(mode.pixelMs) * w;
    const sepLen  = this._msS(mode.separatorMs);
    const gStart = postSync;
    const bStart = gStart + chanLen + sepLen;
    const rStart = bStart + chanLen + sepLen;

    const gVals = this.extractChannel(freqs, gStart, chanLen, w);
    const bVals = this.extractChannel(freqs, bStart, chanLen, w);
    const rVals = this.extractChannel(freqs, rStart, chanLen, w);

    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      this.imageData[idx]     = rVals[x];
      this.imageData[idx + 1] = gVals[x];
      this.imageData[idx + 2] = bVals[x];
      this.imageData[idx + 3] = 255;
    }
    const rgba = this.imageData.slice(y * w * 4, (y + 1) * w * 4);
    return { type: 'rx-line', line: y, totalLines: mode.height, rgba };
  }

  decodeScottieLine(freqs, y, _syncPeakIdx) {
    const mode = this.mode;
    const w = mode.width;
    const lineLen = freqs.length;
    let lineStart = this._computeLineStart(mode, lineLen);
    if (lineStart == null) lineStart = 0;
    // Scottie line: sep + G + sep + B + sync + porch + R. All offsets
    // slant-corrected — see _msS doc.
    const sepLen  = this._msS(mode.separatorMs);
    const chanLen = this._scanS(mode, mode.scanMs, mode.pixelMs, w);
    const syncLen = this._msS(mode.syncMs);
    const porchLen = this._msS(mode.porchMs);
    const gStart = lineStart + sepLen;
    const bStart = gStart + chanLen + sepLen;
    const rStart = bStart + chanLen + syncLen + porchLen;

    const span = this._scanSpan(mode, mode.scanMs);
    const gVals = this.extractChannel(freqs, gStart, chanLen, w, span);
    const bVals = this.extractChannel(freqs, bStart, chanLen, w, span);
    const rVals = this.extractChannel(freqs, rStart, chanLen, w, span);

    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      this.imageData[idx]     = rVals[x];
      this.imageData[idx + 1] = gVals[x];
      this.imageData[idx + 2] = bVals[x];
      this.imageData[idx + 3] = 255;
    }
    const rgba = this.imageData.slice(y * w * 4, (y + 1) * w * 4);
    return { type: 'rx-line', line: y, totalLines: mode.height, rgba };
  }

  decodeYCbCrLine(freqs, y, _syncPeakIdx) {
    const mode = this.mode;
    const w = mode.width;
    const lineLen = freqs.length;
    let lineStart = this._computeLineStart(mode, lineLen);
    if (lineStart == null) lineStart = 0;
    // Pixel-rounded channel lengths — match encoder exactly. All offsets
    // slant-corrected (see _msS) so drifted captures sample at the
    // actual pixel positions rather than nominal.
    // Robot 36 (chromPorchBefore): exact scan lengths and the 1.5 ms porch
    // between separator and chroma, as the spec and MMSSTV send it.
    const exact = !!mode.chromPorchBefore;
    const yChanLen = exact ? this._msS(mode.yScanMs) : this._msS(mode.yPixelMs) * w;
    const chromChanLen = exact ? this._msS(mode.chromScanMs) : this._msS(mode.chromPixelMs) * mode.chromWidth;
    const chromSepLen = this._msS(mode.chromSepMs);

    let offset = lineStart + this._msS(mode.syncMs + mode.porchMs);
    const yVals = this.extractChannel(freqs, offset, yChanLen, w, this._scanSpan(mode, mode.yScanMs));
    const sepStart = offset + yChanLen;
    offset += yChanLen + chromSepLen + (exact ? this._msS(mode.chromPorchMs) : 0);

    if (mode.halfChrom) {
      // Robot 36: each line carries either Cr (even) or Cb (odd). The
      // canonical signal is the separator tone immediately after the Y
      // scan: BLACK_FREQ (1500 Hz) = Cr line, WHITE_FREQ (2300 Hz) = Cb
      // line. The encoder writes that tone based on line parity, but
      // we MUST read it back from the audio rather than re-deriving
      // from y % 2 — if a line drops mid-image (weak signal, dropped
      // sync), parity flips and every line after gets Cr/Cb swapped,
      // producing the "colored lines, no recognizable image" symptom
      // that K3SBP reported on two received Robot 36 transmissions
      // 2026-04-28. Reading the separator tone is self-correcting.
      //
      // Decide Cr vs Cb from the separator tone. BLACK_FREQ (1500 Hz) → Cr,
      // WHITE_FREQ (2300 Hz) → Cb. Two refinements over the simple average:
      //   1. Take the median of the middle 60% window — robust to noise
      //      spikes at low SNR that would bias the mean across the 1900 Hz
      //      decision boundary.
      //   2. Prefer the parity-implied value when the median is in the
      //      "uncertain zone" (1700–2100 Hz). Adjacent-line tone detection
      //      has correctly-decoded neighbors as evidence: at the start of
      //      a strong noise burst, fall back to parity rather than coin-
      //      flip on noise.
      let isCrLine;
      const sepLen = chromSepLen | 0;
      const expectedIsCr = (y % 2) === 0;
      if (sepLen > 0) {
        const skip = Math.max(0, Math.floor(sepLen * 0.2));
        const start = sepStart + skip;
        const end = sepStart + sepLen - skip;
        const sepSamples = [];
        for (let i = start; i < end && i < freqs.length; i++) {
          if (freqs[i] > 0) sepSamples.push(freqs[i]);
        }
        if (sepSamples.length > 0) {
          sepSamples.sort((a, b) => a - b);
          const med = sepSamples[Math.floor(sepSamples.length / 2)];
          if (med < 1700) isCrLine = true;
          else if (med > 2100) isCrLine = false;
          else isCrLine = expectedIsCr;
        } else {
          isCrLine = expectedIsCr;
        }
      } else {
        isCrLine = expectedIsCr;
      }
      const chromVals = this.extractChannel(freqs, offset, chromChanLen, mode.chromWidth, this._scanSpan(mode, mode.chromScanMs));
      // Bilinear horizontal upscale from chromWidth to width
      const chromFull = new Uint8Array(w);
      const scale = (mode.chromWidth - 1) / (w - 1);
      for (let x = 0; x < w; x++) {
        const srcX = x * scale;
        const i0 = Math.floor(srcX);
        const i1 = Math.min(i0 + 1, mode.chromWidth - 1);
        const frac = srcX - i0;
        chromFull[x] = Math.round(chromVals[i0] * (1 - frac) + chromVals[i1] * frac);
      }

      // Persist this line's data so future bilateral passes can re-render
      // earlier lines with averaged neighbor chroma.
      this.chromaByLine[y] = { isCr: isCrLine, vals: chromFull };
      this.yByLine[y] = yVals.slice();
      if (isCrLine) this.prevCr = chromFull;
      else          this.prevCb = chromFull;

      // Initial render with the best single-sided estimate of the missing
      // chroma — the most-recently-seen opposite-type line. Even-line 0 has
      // no prior Cb, fall back to neutral gray (128).
      const crLine = isCrLine ? chromFull : (this.prevCr || new Uint8Array(w).fill(128));
      const cbLine = isCrLine ? (this.prevCb || new Uint8Array(w).fill(128)) : chromFull;
      this._renderRobotLine(y, yVals, crLine, cbLine);

      // Bilateral re-render: line y-1's missing chroma (opposite parity from
      // y-1's own type) now has neighbors at lines y-2 (same type as y-1's
      // missing) and y (current). Average them for sharper vertical edges
      // when both neighbors lie inside the same image region — but at hard
      // chroma transitions (e.g. the boundary between distinct colored
      // zones) bilateral averaging would smudge two unrelated colors, so we
      // pick the neighbor whose Y is closer to y-1's Y per-pixel.
      if (y > 0) {
        const prev = this.chromaByLine[y - 1];
        if (prev) {
          const wantCr = !prev.isCr;
          const backIdx = this._findChromaNeighborIdx(y - 1, wantCr, -1);
          const fwdIdx  = this._findChromaNeighborIdx(y - 1, wantCr, +1);
          const back = backIdx >= 0 ? this.chromaByLine[backIdx].vals : null;
          const fwd  = fwdIdx  >= 0 ? this.chromaByLine[fwdIdx].vals  : null;
          let missing;
          if (back && fwd) {
            const yLine = this.yByLine[y - 1];
            const yBack = this.yByLine[backIdx];
            const yFwd  = this.yByLine[fwdIdx];
            missing = new Uint8Array(w);
            for (let x = 0; x < w; x++) {
              const dB = Math.abs(yLine[x] - yBack[x]);
              const dF = Math.abs(yLine[x] - yFwd[x]);
              if (dB < 12 && dF < 12) {
                // Both sides similar in luma — true bilateral average.
                missing[x] = (back[x] + fwd[x] + 1) >> 1;
              } else if (dB <= dF) {
                missing[x] = back[x];
              } else {
                missing[x] = fwd[x];
              }
            }
          } else {
            missing = back || fwd;
          }
          if (missing) {
            const cr = prev.isCr ? prev.vals : missing;
            const cb = prev.isCr ? missing : prev.vals;
            this._renderRobotLine(y - 1, this.yByLine[y - 1], cr, cb);
          }
        }
      }
    } else {
      // Robot 72: offset already sits past the first separator and, with
      // chromPorchBefore, its porch; the second pair precedes B-Y.
      const cSpan = this._scanSpan(mode, mode.chromScanMs);
      const crVals = this.extractChannel(freqs, offset, chromChanLen, w, cSpan);
      offset += chromChanLen + chromSepLen + (exact ? this._msS(mode.chromPorchMs) : 0);
      const cbVals = this.extractChannel(freqs, offset, chromChanLen, w, cSpan);

      for (let x = 0; x < w; x++) {
        const yVal = yVals[x];
        const cb = cbVals[x] - 128;
        const cr = crVals[x] - 128;
        const idx = (y * w + x) * 4;
        this.imageData[idx]     = Math.max(0, Math.min(255, Math.round(yVal + 1.402 * cr)));
        this.imageData[idx + 1] = Math.max(0, Math.min(255, Math.round(yVal - 0.344 * cb - 0.714 * cr)));
        this.imageData[idx + 2] = Math.max(0, Math.min(255, Math.round(yVal + 1.772 * cb)));
        this.imageData[idx + 3] = 255;
      }
    }

    const rgba = this.imageData.slice(y * w * 4, (y + 1) * w * 4);
    return { type: 'rx-line', line: y, totalLines: mode.height, rgba };
  }

  // YCbCr -> RGB write into imageData for a given line. Used both for the
  // initial single-sided render and the bilateral re-render once neighbor
  // chroma arrives.
  _renderRobotLine(y, yVals, crLine, cbLine) {
    const w = this.mode.width;
    for (let x = 0; x < w; x++) {
      const yVal = yVals[x];
      const cb = cbLine[x] - 128;
      const cr = crLine[x] - 128;
      const idx = (y * w + x) * 4;
      this.imageData[idx]     = Math.max(0, Math.min(255, Math.round(yVal + 1.402 * cr)));
      this.imageData[idx + 1] = Math.max(0, Math.min(255, Math.round(yVal - 0.344 * cb - 0.714 * cr)));
      this.imageData[idx + 2] = Math.max(0, Math.min(255, Math.round(yVal + 1.772 * cb)));
      this.imageData[idx + 3] = 255;
    }
  }

  // Find line index of the nearest stored chroma line of the requested
  // type (Cr or Cb) searching in the given direction (+1 or -1). Searches at
  // most 3 lines — beyond that the temporal correlation is too weak to be
  // useful. Returns -1 if not found.
  _findChromaNeighborIdx(y, wantCr, dir) {
    if (!this.chromaByLine) return -1;
    for (let k = 1; k <= 3; k++) {
      const ny = y + dir * k;
      if (ny < 0 || ny >= this.mode.height) return -1;
      const c = this.chromaByLine[ny];
      if (c && c.isCr === wantCr) return ny;
    }
    return -1;
  }
}

// ===== WORKER MESSAGE HANDLER ==============================================

const { parentPort } = require('worker_threads');

// For testing/direct invocation
module.exports = { SstvDecoder, encodeImage, decideVisBits };

// When loaded outside a worker thread, parentPort is null — skip message setup
if (!parentPort) return;

const decoder = new SstvDecoder();

parentPort.on('message', (msg) => {
  try {
    switch (msg.type) {
      case 'encode': {
        const imageData = msg.imageData instanceof Uint8ClampedArray
          ? msg.imageData
          : new Uint8ClampedArray(msg.imageData);
        const samples = encodeImage(imageData, msg.width, msg.height, msg.mode);
        parentPort.postMessage(
          { type: 'encode-result', samples, askedAt: msg.askedAt },
          [samples.buffer]  // Transfer ownership for zero-copy
        );
        break;
      }

      case 'rx-audio': {
        const samples = msg.samples instanceof Float32Array
          ? msg.samples
          : new Float32Array(msg.samples);
        const results = decoder.processSamples(samples);
        for (const result of results) {
          if (result) {
            if (result.type === 'rx-image') {
              parentPort.postMessage(result, [result.imageData.buffer]);
            } else {
              parentPort.postMessage(result);
            }
          }
        }
        break;
      }

      case 'stop':
        decoder.reset();
        break;

      case 'redecode': {
        // Manual replay of the retained raw-audio buffer (MMSSTV "get it
        // back"). Emits an rx-image (never hard-rejected — human asked) or
        // an rx-debug explaining why there was nothing to replay.
        const out = decoder.redecodeBuffer({ slantPpm: msg.slantPpm || 0 });
        if (out) parentPort.postMessage(out, [out.imageData.buffer]);
        else {
          parentPort.postMessage({
            type: 'rx-debug', state: STATE_NAMES[decoder.state] || '?', avgFreq: 0,
            detail: 'Redecode: no buffered transmission to replay',
          });
        }
        break;
      }

      case 'set-sample-rate':
        if (msg.sampleRate && msg.sampleRate !== SAMPLE_RATE) {
          console.log('[SSTV Worker] Sample rate: ' + msg.sampleRate + ' Hz (was ' + SAMPLE_RATE + ')');
          SAMPLE_RATE = msg.sampleRate;
          decoder.reset();
          decoder.leaderMinSamples = Math.round(SAMPLE_RATE * 0.08);
          decoder.visExpectedSamples = Math.round(SAMPLE_RATE * VIS_BIT_MS / 1000);
        }
        break;

      default:
        break;
    }
  } catch (err) {
    // Include the stack so we can find the line throwing "Invalid array
    // length" without bisecting the file — K3SBP 2026-05-25 ("Engine error:
    // Invalid array length" firing per audio frame with no decode landing).
    parentPort.postMessage({
      type: 'error',
      message: err.message || String(err),
      stack: err && err.stack ? err.stack : null,
    });
  }
});

parentPort.postMessage({ type: 'ready' });
