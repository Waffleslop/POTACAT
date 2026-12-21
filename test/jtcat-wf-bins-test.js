// #165: finer JTCAT waterfall. lib/jtcat-wf-bins.js picks the AnalyserNode
// size per mode from the sample rate, and draws the loudest bin under each
// pixel. The two-tone check shows two FT8 signals 18.75 Hz apart (three tone
// steps) come apart at the new FT8 size and do not at the old fixed 2048.
// The analyser's Blackman window needs about 2.5 bins between two signals,
// so the new size resolves about 15 Hz; the old one needed over 50 Hz.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const W = require('../lib/jtcat-wf-bins');

// Sizes.
assert.strictEqual(W.fftSizeFor('FT8', 48000), 8192);
assert.strictEqual(W.fftSizeFor('FT8', 44100), 8192);
assert.strictEqual(W.fftSizeFor('FT8', 96000), 16384);
assert.strictEqual(W.fftSizeFor('ft8', 48000), 8192);
assert.strictEqual(W.fftSizeFor('FT4', 48000), 4096);
assert.strictEqual(W.fftSizeFor('FT2', 48000), 4096);
assert.strictEqual(W.fftSizeFor('FT4', 44100), 4096);
for (const m of ['MSK144', 'JTTY', 'PSK31', '', null]) assert.strictEqual(W.fftSizeFor(m, 48000), 2048, String(m));
assert.strictEqual(W.fftSizeFor('FT8', 0), 2048);
assert.strictEqual(W.fftSizeFor('FT8', 12000), 2048);
for (const r of [8000, 22050, 44100, 48000, 96000, 192000]) {
  const n = W.fftSizeFor('FT8', r);
  assert.ok(n >= 32 && n <= 32768 && (n & (n - 1)) === 0, `power of two at ${r}`);
  assert.ok(Math.abs(r / n - 48000 / 8192) / (48000 / 8192) < 0.5, `FT8 bin near 5.86 Hz at ${r}`);
}

// Two tones, AnalyserNode style (Blackman window, magnitude in dB).
function spectrumDb(rate, size, tones) {
  const x = new Float64Array(size);
  for (let i = 0; i < size; i++) {
    let v = 0;
    for (const f of tones) v += Math.sin(2 * Math.PI * f * i / rate);
    const a = 0.16, w = (1 - a) / 2 - 0.5 * Math.cos(2 * Math.PI * i / size) + (a / 2) * Math.cos(4 * Math.PI * i / size);
    x[i] = v * w;
  }
  const binHz = rate / size;
  const lo = Math.floor(1400 / binHz), hi = Math.ceil(1600 / binHz);
  const out = [];
  for (let k = lo; k <= hi; k++) {
    let re = 0, im = 0;
    for (let i = 0; i < size; i++) { const p = -2 * Math.PI * k * i / size; re += x[i] * Math.cos(p); im += x[i] * Math.sin(p); }
    out.push({ hz: k * binHz, db: 10 * Math.log10(re * re + im * im + 1e-20) });
  }
  return out;
}
function resolved(spec, f1, f2) {
  const near = (f) => spec.reduce((b, s) => (Math.abs(s.hz - f) < Math.abs(b.hz - f) ? s : b));
  const a = near(f1), b = near(f2);
  if (a === b) return false;
  const between = spec.filter((s) => s.hz > a.hz && s.hz < b.hz);
  if (!between.length) return false;
  const dip = Math.min(...between.map((s) => s.db));
  return Math.min(a.db, b.db) - dip >= 3; // a visible gap
}
const rate = 48000, f1 = 1500, f2 = 1518.75;
assert.ok(!resolved(spectrumDb(rate, 2048, [f1, f2]), f1, f2), 'the old 2048 shows one smear');
assert.ok(resolved(spectrumDb(rate, W.fftSizeFor('FT8', rate), [f1, f2]), f1, f2), 'FT8 at the new size shows two signals');

// Per pixel: a one-bin carrier survives when bins outnumber pixels.
const bins = new Uint8Array(512);
bins[301] = 200;
const px = W.perPixel(bins, 512, 300);
assert.strictEqual(px.length, 300);
assert.strictEqual(Math.max(...px), 200, 'the carrier is drawn');
let oldMax = 0;
for (let x = 0; x < 300; x++) oldMax = Math.max(oldMax, bins[Math.floor(x * 512 / 300)]);
assert.strictEqual(oldMax, 0, 'first-bin sampling lost it');
// Fewer bins than pixels: the old lookup.
const few = Uint8Array.from([10, 20, 30]);
assert.deepStrictEqual(Array.from(W.perPixel(few, 3, 6)), [10, 10, 20, 20, 30, 30]);
// useBins limits the range; a reused out array is filled.
const out = new Array(4);
assert.strictEqual(W.perPixel(Uint8Array.from([1, 2, 3, 4, 250, 250, 250, 250]), 4, 4, out), out);
assert.deepStrictEqual(out, [1, 2, 3, 4]);
assert.deepStrictEqual(Array.from(W.perPixel(null, 10, 3)), [0, 0, 0]);

// Wiring in the JTCAT window.
const root = path.join(__dirname, '..');
const js = fs.readFileSync(path.join(root, 'renderer', 'jtcat-popout.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'renderer', 'jtcat-popout.html'), 'utf8');
assert.ok(html.includes('<script src="../lib/jtcat-wf-bins.js"></script>'));
assert.strictEqual((js.match(/fftSize = window\.JtcatWfBins\.fftSizeFor\(modeSelect\.value, /g) || []).length, 3, 'main and both multi-slice analysers');
assert.ok(!/analyser\.fftSize = (1024|2048);/i.test(js) && !/popoutAnalyser\.fftSize = 2048;/.test(js), 'no fixed waterfall sizes left');
assert.strictEqual((js.match(/window\.JtcatWfBins\.perPixel\(/g) || []).length, 3, 'main line, multi-slice panes, ECHOCAT spectrum');
assert.ok(/modeSelect\.addEventListener\('change', applyWfFftSize\)/.test(js), 'a mode change resizes');

console.log('jtcat-wf-bins-test: ok');
