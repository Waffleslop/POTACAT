'use strict';
/**
 * Synthetic MSK144 test recordings for the oracle (#685): our encoder's tones,
 * rendered phase-continuous at an audio offset, cut into meteor-like pings or
 * sent continuously, in seeded Gaussian noise. 15 s, 12 kHz, 16-bit mono.
 * Deterministic: the same files on every run.
 *
 *   node scripts/msk144-oracle/make-wavs.js <out-dir>   (writes them and a cases.json)
 */
const fs = require('fs');
const path = require('path');

const SR = 12000;
const LEN = 15 * SR;
const NOISE_SIGMA = 1000;          // int16 units
const TX_START = 0.5, TX_END = 14.5; // seconds: audio as an FT8-style TX slot

// SNR in WSJT-X's 2500 Hz reference bandwidth -> sine amplitude.
const ampForSnr = (db) => Math.sqrt(2 * NOISE_SIGMA * NOISE_SIGMA * (2500 / SR) * Math.pow(10, db / 10));

// Each case: message, receiver calls, Sh on/off, audio offset, and either
// continuous (snr) or pings ([start s, length s, snr]).
const CASES = [
  { name: 'cont-cq-m6', msg: 'CQ K3SBP FM19', df: 0, cont: -6 },
  { name: 'cont-grid-m3', msg: 'K1ABC W9XYZ EN37', df: 37, cont: -3 },
  { name: 'cont-report-0', msg: 'W9XYZ K1ABC +02', df: -80, cont: 0 },
  { name: 'cont-cq-m9', msg: 'CQ K1ABC FN42', df: 15, cont: -9 },
  { name: 'pings-rgrid', msg: 'K1ABC W9XYZ R FN42', df: 0, pings: [[2.1, 0.15, 4], [6.3, 0.3, 8], [11.0, 0.08, 14]] },
  { name: 'pings-portable', msg: 'PA3XYZ/P GM4ABC/P R JO22', df: 120, pings: [[1.4, 0.25, 0], [8.8, 0.2, 6]] },
  { name: 'pings-rr73', msg: 'W9XYZ K1ABC RR73', df: -45, pings: [[3.3, 0.2, 5], [9.9, 0.4, 10]] },
  { name: 'pings-weak', msg: 'K1ABC W9XYZ 73', df: 60, pings: [[2.0, 0.1, -2], [5.0, 0.1, 1], [8.0, 0.1, 3], [12.0, 0.1, 6]] },
  { name: 'pings-text', msg: 'TNX BOB 73 GL', df: 0, pings: [[4.4, 0.3, 7]] },
  { name: 'sh-rpt', msg: '<K1ABC W9XYZ> R+03', my: 'K1ABC', his: 'W9XYZ', sh: true, df: 0, pings: [[2.2, 0.1, 0], [6.1, 0.15, 6], [10.4, 0.2, 12]] },
  { name: 'sh-73-cont', msg: '<K1ABC W9XYZ> 73', my: 'K1ABC', his: 'W9XYZ', sh: true, df: 25, cont: -3 },
  { name: 'sh-rrr', msg: '<W9XYZ K1ABC> RRR', my: 'W9XYZ', his: 'K1ABC', sh: true, df: -30, pings: [[3.0, 0.12, 3], [7.7, 0.25, 9]] },
  { name: 'sh-and-std', msg: '<K1ABC W9XYZ> R-03', my: 'K1ABC', his: 'W9XYZ', sh: true, df: 0, pings: [[1.8, 0.15, 8]],
    also: { msg: 'K1ABC W9XYZ R-03', df: 0, pings: [[9.2, 0.2, 8]] } },
  { name: 'noise-only', msg: null, df: 0 },
];

function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Tones 0/1 -> 1000/2000 Hz + df, 6 samples per tone, one running phase.
function render(tones, df, out, envelope) {
  let phase = 0;
  const f0 = 1000 + df, f1 = 2000 + df;
  const i0 = Math.round(TX_START * SR), i1 = Math.round(TX_END * SR);
  for (let i = i0; i < i1; i++) {
    const n = i - i0;
    const f = tones[Math.floor(n / 6) % tones.length] ? f1 : f0;
    out[i] += envelope(i / SR) * Math.sin(phase);
    phase += (2 * Math.PI * f) / SR;
    if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
  }
}

function envelopeFor(c) {
  if (c.cont != null) {
    const a = ampForSnr(c.cont);
    return (t) => a * Math.min(1, (t - TX_START) / 0.005, (TX_END - t) / 0.005);
  }
  const pings = (c.pings || []).map(([t0, len, snr]) => ({ t0, len, a: ampForSnr(snr) }));
  return (t) => {
    let g = 0;
    for (const p of pings) {
      const dt = t - p.t0;
      if (dt < 0 || dt > p.len) continue;
      // 5 ms rise, then an exponential decay to about 1/e^2 at the end of the ping.
      g += p.a * Math.min(1, dt / 0.005) * Math.exp((-2 * dt) / p.len);
    }
    return g;
  };
}

function wavBytes(int16) {
  const b = Buffer.alloc(44 + int16.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + int16.length * 2, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(SR, 24); b.writeUInt32LE(SR * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(int16.length * 2, 40);
  for (let i = 0; i < int16.length; i++) b.writeInt16LE(int16[i], 44 + i * 2);
  return b;
}

/** Write every case to dir; returns [{ name, file, msg, sh, my, his }]. msk: a loaded lib/msk144/msk144.js. */
function makeWavs(dir, msk) {
  fs.mkdirSync(dir, { recursive: true });
  const out = [];
  CASES.forEach((c, idx) => {
    const x = new Float64Array(LEN);
    const rnd = mulberry32(0x685 + idx * 7919);
    for (let i = 0; i < LEN; i += 2) { // Box-Muller, two samples at a time
      const u = Math.max(rnd(), 1e-12), v = rnd();
      const r = NOISE_SIGMA * Math.sqrt(-2 * Math.log(u));
      x[i] = r * Math.cos(2 * Math.PI * v);
      if (i + 1 < LEN) x[i + 1] = r * Math.sin(2 * Math.PI * v);
    }
    for (const part of [c, c.also].filter((p) => p && p.msg)) {
      const enc = msk.encode(null, part.msg);
      if (!enc) throw new Error('our encoder refused ' + part.msg);
      render(enc.tones, part.df, x, envelopeFor(part));
    }
    const s = new Int16Array(LEN);
    for (let i = 0; i < LEN; i++) s[i] = Math.max(-32768, Math.min(32767, Math.round(x[i])));
    const file = path.join(dir, c.name + '.wav');
    fs.writeFileSync(file, wavBytes(s));
    out.push({ name: c.name, file, msg: c.msg, sh: !!c.sh, my: c.my || 'K1ABC', his: c.his || 'W9XYZ' });
  });
  fs.writeFileSync(path.join(dir, 'cases.json'), JSON.stringify(out, null, 1));
  return out;
}

module.exports = { makeWavs, CASES, ampForSnr };

if (require.main === module) {
  (async () => {
    const msk = await require('../../lib/msk144/msk144').load();
    const list = makeWavs(path.resolve(process.argv[2] || 'msk144-synth'), msk);
    console.log(`wrote ${list.length} files with the ${msk.kind} encoder`);
  })().catch((e) => { console.error(e); process.exit(1); });
}
