'use strict';
/**
 * MSK144 encoder and decoder (#685), native addon and WASM build alike.
 *
 * - Tones: every message matches WSJT-X 3.0.2's msk144code tone for tone
 *   (test/fixtures/msk144/wsjtx-tones.json, made with msk144code.exe).
 *   RR73 is the one known difference: ft8_lib packs it as grid 32373, WSJT-X
 *   as MAXGRID4+3; both decode as RR73, pinned below.
 * - Decodes: the two WSJT-X sample recordings (test/fixtures/msk144/, from
 *   WSJT-X's samples/MSK144, GPLv3) give the same pings WSJT-X prints, fed in
 *   3584-sample steps exactly as the engine streams them.
 * - Round trip: every encoded message, as clean audio, decodes to itself.
 *
 * Runs the native addon when it is built and the WASM build when it is
 * committed; at least one must be present. CI (.github/workflows/msk144.yml)
 * runs both. MSK144_WASM_FILE points the WASM half at another build of
 * msk144_wasm.js (CI tests a fresh emsdk build and the committed copy).
 */
const fs = require('fs');
const path = require('path');
const Msk144 = require('../lib/msk144/msk144');
const { msk144Waveform } = require('../lib/msk144-stream');

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS:', name); }
  else { failed++; console.log('  FAIL:', name, detail !== undefined ? '— ' + detail : ''); }
}

const FIX = path.join(__dirname, 'fixtures', 'msk144');
const REF = JSON.parse(fs.readFileSync(path.join(FIX, 'wsjtx-tones.json'), 'utf8')).tones;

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

function streamDecode(msk, data, depth) {
  const ctx = msk.createContext();
  const out = [];
  for (let k = 7168; k <= data.length; k += 3584) {
    const r = msk.decodeBlock(ctx, data.slice(k - 7168, k), 120500, (k - 7168) / 12000, 1500, 200, depth, 'K1ABC', 'W9XYZ', false);
    if (r) out.push(r);
  }
  return out;
}

async function suite(msk) {
  console.log(`\n== ${msk.kind} ==`);
  const ctx = msk.createContext();

  // Tones against WSJT-X
  let same = 0;
  for (const [text, ref] of Object.entries(REF)) {
    const r = msk.encode(ctx, text);
    const mine = r ? r.tones.join('') : 'NULL';
    if (mine === ref) same++;
    else check(`tones for "${text}" match WSJT-X`, false, mine.slice(0, 40));
  }
  check(`all ${Object.keys(REF).length} messages match WSJT-X tone for tone`, same === Object.keys(REF).length, `${same} matched`);
  check('Sh message is 40 tones', msk.encode(ctx, '<K1ABC W9XYZ> R+03').tones.length === 40);
  check('Sh message text echoes back', msk.encode(ctx, '<K1ABC W9XYZ> R+03').text === '<K1ABC W9XYZ> R+03');
  check('a report outside the Sh set is not an Sh message', msk.encode(ctx, '<K1ABC W9XYZ> +05') === null);
  check('RR73 encodes (known packing difference from WSJT-X, decodes the same)', msk.encode(ctx, 'W9XYZ K1ABC RR73').text === 'W9XYZ K1ABC RR73');
  check('R grid (NA VHF contest) encodes', msk.encode(ctx, 'K1ABC W9XYZ R FN42').text === 'K1ABC W9XYZ R FN42');
  check('lower case is accepted', msk.encode(ctx, 'cq k1abc fn42').text === 'CQ K1ABC FN42');
  check('an empty message is refused', msk.encode(ctx, '') === null);
  check('Sh hash is 12 bits', (() => { const h = msk.shHash('K1ABC', 'W9XYZ'); return h >= 0 && h < 4096; })());

  // Recorded pings
  const a = streamDecode(msk, readWav(path.join(FIX, '181211_120500.wav')), 3);
  check('120500.wav: K1JT WA4CQG EM72 at 8.7 s', a.length === 1 && a[0].text.trim() === 'K1JT WA4CQG EM72' && Math.abs(a[0].t - 8.7) < 0.05,
    JSON.stringify(a.map((r) => [r.text, r.t])));
  check('120500.wav: +8 dB, DF -12, one frame', a[0] && a[0].db === 8 && a[0].freq === 1488 && a[0].frames === 1, a[0] && JSON.stringify(a[0]));
  const b = streamDecode(msk, readWav(path.join(FIX, '181211_120800.wav')), 3);
  const bt = b.map((r) => r.text.trim());
  check('120800.wav: CQ W4IMD EM84 and CQ KD9VV EN71', bt.length === 2 && bt.includes('CQ W4IMD EM84') && bt.includes('CQ KD9VV EN71'), JSON.stringify(bt));
  // WSJT-X prints 1453 Hz here: its sync tries each frame one sample after
  // the peak (xccs(1,id) in msk144sync.f90), the one-frame try fails and two frames decode.
  const w4 = b.find((r) => r.text === 'CQ W4IMD EM84');
  check('120800.wav: CQ W4IMD at 1453 Hz from two frames, as WSJT-X', w4 && w4.freq === 1453 && w4.frames === 2, w4 && JSON.stringify(w4));
  const bn = streamDecode(msk, readWav(path.join(FIX, '181211_120800.wav')), 2);
  check('Normal depth finds the same pings', bn.length === 2, bn.length);

  // Round trip through clean audio, at a low level, mid-block
  for (const text of ['CQ K3SBP FM19', 'K1ABC W9XYZ R FN42', 'W9XYZ K1ABC RRR', '<K1ABC W9XYZ> R+03']) {
    const enc = msk.encode(ctx, text);
    const wave = msk144Waveform(enc.tones, 0.3, { amplitude: 0.3 });
    const blk = new Int16Array(7168);
    let seed = 1;
    const noise = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed / 0x7fffffff - 0.5) * 600; };
    for (let i = 0; i < 7168; i++) blk[i] = Math.round(noise());
    for (let i = 0; i < wave.length; i++) blk[1500 + i] += Math.round(wave[i] * 32767);
    const dctx = msk.createContext();
    const sh = enc.sh;
    // An Sh message reads <TO FROM>: the receiver is K1ABC, hearing W9XYZ.
    const r = msk.decodeBlock(dctx, blk, 0, 1.0, 1500, 200, 3, sh ? 'K1ABC' : 'K3SBP', sh ? 'W9XYZ' : '', sh);
    check(`round trip "${text}"`, r && r.text.trim() === text && r.sh === sh, r && JSON.stringify(r));
  }
}

(async () => {
  const kinds = [];
  try { kinds.push(Msk144.loadNative()); } catch (err) { console.log('  (native addon not built: ' + String(err.message).split('\n')[0] + ')'); }
  const wasmFile = process.env.MSK144_WASM_FILE ? path.resolve(process.env.MSK144_WASM_FILE) : Msk144.WASM_FILE;
  if (fs.existsSync(wasmFile)) kinds.push(await Msk144.loadWasm('test', wasmFile));
  else if (process.env.MSK144_WASM_FILE) check('MSK144_WASM_FILE exists', false, wasmFile);
  else console.log('  (WASM build not present: run lib/msk144/build.sh with emsdk)');
  check('at least one MSK144 build is available', kinds.length > 0);
  for (const msk of kinds) await suite(msk);
  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
