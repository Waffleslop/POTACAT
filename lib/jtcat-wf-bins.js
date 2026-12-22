// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// The JTCAT audio waterfall's resolution (#165): how big an FFT the window's
// AnalyserNode takes for each mode, and how its bins become pixels.
//
// - FT8 tones are 6.25 Hz apart, and two stations a few Hz apart were one
//   smear at the old fixed 2048 points (23.4 Hz per bin at 48 kHz). FT8 now
//   takes the power-of-two size that puts a bin nearest 5.86 Hz (8192 at
//   48 kHz, 512 bins over 0-3000 Hz); FT4 and FT2, whose tones are wider and
//   shorter, nearest 11.7 Hz (4096 at 48 kHz). Chosen from the context's own
//   sample rate, so a 44.1 or 96 kHz device gets the same bin width.
// - Every other mode (MSK144, JTTY, PSK31, ...) keeps the old 2048.
// - Drawing: with more bins than pixels, a pixel shows the LOUDEST bin it
//   covers, never just the first one (a one-bin carrier between two sampled
//   bins used to vanish). With fewer bins than pixels it is the old lookup.
//
// Dual-mode: require() in Node/tests, window.JtcatWfBins in the JTCAT window.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.JtcatWfBins = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULT_SIZE = 2048;
  // Target bin width per mode, in Hz: 48000/8192 and 48000/4096.
  const TARGET_HZ = { FT8: 48000 / 8192, FT4: 48000 / 4096, FT2: 48000 / 4096 };
  const MIN_SIZE = 32, MAX_SIZE = 32768; // AnalyserNode's allowed range

  /**
   * The AnalyserNode fftSize for a mode at a sample rate.
   * @param {string} mode  'FT8' | 'FT4' | 'FT2' | anything else
   * @param {number} sampleRate  the AudioContext's rate (Hz)
   * @returns {number} a power of two in 32..32768
   */
  function fftSizeFor(mode, sampleRate) {
    const target = TARGET_HZ[String(mode || '').toUpperCase()];
    const rate = Number(sampleRate);
    if (!target || !(rate > 0)) return DEFAULT_SIZE;
    const exp = Math.round(Math.log2(rate / target));
    return Math.min(MAX_SIZE, Math.max(MIN_SIZE, Math.pow(2, exp)));
  }

  /**
   * One value per pixel from the first `useBins` bins of `src`.
   * More bins than pixels: the largest bin in each pixel's span.
   * Otherwise: the bin under the pixel (the old behaviour).
   * @param {ArrayLike<number>} src
   * @param {number} useBins  bins that cover the drawn range (0-3000 Hz)
   * @param {number} width  pixels
   * @param {Array|TypedArray} [out]  reused when given (length >= width)
   * @returns {Array|TypedArray} out
   */
  function perPixel(src, useBins, width, out) {
    const w = Math.max(0, width | 0);
    const n = Math.max(1, Math.min(useBins | 0, src ? src.length : 0));
    const dst = out || new Float32Array(w);
    if (!src || !src.length) { for (let x = 0; x < w; x++) dst[x] = 0; return dst; }
    if (n <= w) {
      for (let x = 0; x < w; x++) dst[x] = src[Math.floor(x * n / w)];
      return dst;
    }
    for (let x = 0; x < w; x++) {
      const lo = Math.floor(x * n / w);
      const hi = Math.max(lo + 1, Math.floor((x + 1) * n / w));
      let m = src[lo];
      for (let k = lo + 1; k < hi; k++) if (src[k] > m) m = src[k];
      dst[x] = m;
    }
    return dst;
  }

  return { fftSizeFor, perPixel, DEFAULT_SIZE };
});
