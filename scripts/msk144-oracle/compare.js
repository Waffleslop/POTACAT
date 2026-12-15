'use strict';
/**
 * MSK144 oracle (#685): POTACAT's C port (lib/msk144, native addon) against
 * WSJT-X 3.0.2's own Fortran (the harness built by build.sh).
 *
 *   node scripts/msk144-oracle/compare.js <path to msk144_oracle> [work dir]
 *
 * 1. Tones: genmsk_128_90 vs our encoder for every message in
 *    test/fixtures/msk144/wsjtx-tones.json plus RR73 (also checks the fixture
 *    itself against the harness). RR73 is the one allowed difference: ft8_lib
 *    packs it as grid 32373, WSJT-X as MAXGRID4+3; both decode as RR73.
 * 2. Decodes: both decoders fed the same 7168-sample blocks every 3584 samples
 *    (hspec.f90's schedule), ntol 200, rx 1500, no equaliser, on the two
 *    WSJT-X sample WAVs (depth 1, 2, 3) and on synthetic WAVs from
 *    make-wavs.js (depth 3, Sh cases with bshmsg on and the matching calls).
 *    Block by block: same blocks decode, same text, same SNR, same frequency,
 *    T within 0.05 s (WSJT-X prints T to 0.1 s, so 0.05 s plus float slack).
 * Any mismatch prints both lines and exits 1.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const Msk144 = require('../../lib/msk144/msk144');
const { makeWavs } = require('./make-wavs');

const ROOT = path.join(__dirname, '..', '..');
const FIX = path.join(ROOT, 'test', 'fixtures', 'msk144');
const T_TOL = 0.0505;

const oracle = process.argv[2];
const work = path.resolve(process.argv[3] || fs.mkdtempSync(path.join(os.tmpdir(), 'msk144-oracle-')));
if (!oracle || !fs.existsSync(oracle)) { console.error('usage: compare.js <msk144_oracle> [work dir]'); process.exit(2); }

let failures = 0, checks = 0;
const fail = (msg) => { failures++; console.log('  MISMATCH: ' + msg); };
const notice = (msg) => console.log(`::notice title=MSK144 oracle::${msg}`);

function run(args) { return execFileSync(oracle, args, { encoding: 'utf8', maxBuffer: 64 << 20 }); }

function readWav(file) {
  const b = fs.readFileSync(file);
  let off = 12;
  while (off < b.length) {
    const id = b.toString('ascii', off, off + 4);
    const sz = b.readUInt32LE(off + 4);
    if (id === 'data') return new Int16Array(b.buffer.slice(b.byteOffset + off + 8, b.byteOffset + off + 8 + sz));
    off += 8 + sz + (sz & 1);
  }
  throw new Error('no data chunk in ' + file);
}

// --- tones --------------------------------------------------------------
function compareTones(msk) {
  console.log('\n== tones: genmsk_128_90 vs our encoder ==');
  const ref = JSON.parse(fs.readFileSync(path.join(FIX, 'wsjtx-tones.json'), 'utf8')).tones;
  const messages = [...Object.keys(ref), 'W9XYZ K1ABC RR73', 'K1ABC W9XYZ RR73'];
  let same = 0, known = 0;
  for (const text of messages) {
    checks++;
    const line = run(['tones', text]).split('\n').find((l) => l.startsWith('T '));
    if (!line) { fail(`"${text}": harness printed no tones`); continue; }
    const [sentW, tonesW] = line.slice(2).split('|');
    if (ref[text] && ref[text] !== tonesW) fail(`"${text}": fixture json differs from the harness\n    json:    ${ref[text]}\n    harness: ${tonesW}`);
    const ours = msk.encode(null, text);
    const tonesO = ours ? ours.tones.join('') : 'NULL';
    const sentO = ours ? ours.text.trim() : 'NULL';
    if (sentO !== sentW.trim()) fail(`"${text}": message sent differs: WSJT-X "${sentW.trim()}", ours "${sentO}"`);
    if (tonesO === tonesW) { same++; continue; }
    if (/ RR73$/.test(text)) {
      known++;
      console.log(`  known difference (RR73 packing, documented): "${text}"`);
      continue;
    }
    fail(`"${text}": tones differ\n    WSJT-X: ${tonesW}\n    ours:   ${tonesO}`);
  }
  console.log(`  ${same}/${messages.length} identical, ${known} known RR73 difference(s)`);
  if (known > 2) fail('more RR73 differences than the two RR73 messages');
  return { same, total: messages.length, known };
}

// --- decodes ------------------------------------------------------------
function parseLine(l) {
  // "D <k> " + format(i6.6,i4,f5.1,i5,a4,a37) from mskrtd.f90:1021
  const m = /^D (\d+) (.*)$/.exec(l);
  const s = m[2];
  return {
    k: +m[1], raw: s,
    db: parseInt(s.slice(6, 10), 10), t: parseFloat(s.slice(10, 15)), freq: parseInt(s.slice(15, 20), 10),
    text: s.slice(24).trim(),
  };
}

function wsjtxDecode(c) {
  const out = run(['decode', c.file, String(c.nutc), String(c.depth), c.sh ? '1' : '0', c.my || '-', c.his || '-']);
  return out.split('\n').filter((l) => l.startsWith('D ')).map(parseLine);
}

function oursDecode(msk, c) {
  const data = readWav(c.file);
  const ctx = msk.createContext();
  const out = [];
  for (let k = 7168; k <= data.length; k += 3584) {
    let a = 0, b = 0;
    for (let i = k - 7168; i < k - 3584; i++) a += Math.abs(data[i]);
    for (let i = k - 3584; i < k; i++) b += Math.abs(data[i]);
    if (a === 0 || b === 0) continue; // hspec.f90 skips a block with a silent half
    const r = msk.decodeBlock(ctx, data.slice(k - 7168, k), c.nutc, (k - 7168) / 12000, 1500, 200, c.depth, c.my || '', c.his || '', c.sh);
    if (r) out.push({ k, db: r.db, t: r.t, freq: r.freq, text: r.text.trim(), frames: r.frames, sh: r.sh });
  }
  return out;
}

const fmtOurs = (o) => `${String(o.db).padStart(4)}${o.t.toFixed(3).padStart(7)}${String(o.freq).padStart(5)}  ${o.text}  (frames ${o.frames}${o.sh ? ', Sh' : ''})`;

function compareCase(msk, c) {
  checks++;
  const w = wsjtxDecode(c);
  const o = oursDecode(msk, c);
  const ks = [...new Set([...w.map((x) => x.k), ...o.map((x) => x.k)])].sort((a, b) => a - b);
  let bad = 0;
  for (const k of ks) {
    const a = w.find((x) => x.k === k), b = o.find((x) => x.k === k);
    const where = `${c.label} block ending ${k} (t=${((k - 7168) / 12000).toFixed(3)} s)`;
    if (!a || !b || a.text !== b.text || a.db !== b.db || a.freq !== b.freq || Math.abs(a.t - b.t) > T_TOL) {
      bad++;
      fail(`${where}\n    WSJT-X: ${a ? a.raw : '(no line)'}\n    ours:   ${b ? fmtOurs(b) : '(no line)'}`);
    }
  }
  const texts = w.map((x) => `${x.text} ${x.db} dB ${x.t.toFixed(1)} s ${x.freq} Hz`);
  console.log(`  ${bad ? 'FAIL' : 'ok  '} ${c.label}: WSJT-X ${w.length} line(s), ours ${o.length}${texts.length ? ': ' + texts.join('; ') : ''}`);
  return { label: c.label, wsjtx: w.length, ours: o.length, bad };
}

(async () => {
  const msk = Msk144.loadNative();
  console.log(`our decoder: ${msk.kind}; WSJT-X harness: ${oracle}; work dir: ${work}`);
  const tones = compareTones(msk);

  console.log('\n== decodes: mskrtd vs ours, block by block ==');
  const results = [];
  for (const f of ['181211_120500.wav', '181211_120800.wav']) {
    const nutc = parseInt(f.slice(7, 13), 10);
    for (const depth of [1, 2, 3]) {
      results.push(compareCase(msk, { label: `${f} depth ${depth}`, file: path.join(FIX, f), nutc, depth, sh: false, my: 'K1ABC', his: 'W9XYZ' }));
    }
  }
  const synth = makeWavs(path.join(work, 'synth'), msk);
  for (const s of synth) {
    results.push(compareCase(msk, { ...s, label: `synthetic ${s.name}${s.sh ? ' (Sh on)' : ''}`, nutc: 1, depth: 3 }));
  }

  const lines = results.reduce((n, r) => n + r.wsjtx, 0);
  console.log(`\n=== ${checks} comparisons, ${failures} mismatch(es); ${lines} WSJT-X decode lines over ${results.length} runs; tones ${tones.same}/${tones.total} identical (+${tones.known} known RR73) ===`);
  notice(`tones ${tones.same}/${tones.total} identical, ${tones.known} known RR73; ${results.length} decode runs, ${lines} WSJT-X lines, ${failures} mismatch(es)`);
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
