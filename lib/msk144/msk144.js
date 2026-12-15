'use strict';
/**
 * MSK144 decoder/encoder loader (#685): the native addon when it is built,
 * else the WASM build of the same C (lib/msk144/wasm). One API either way:
 *
 *   const msk = await Msk144.load();
 *   const ctx = msk.createContext();
 *   msk.decodeBlock(ctx, int16_7168, nutc, tsec, rxFreq, ntol, depth, myCall, hisCall, sh)
 *     -> { text, db, t, freq, frames, averaged, sh } | null
 *   msk.encode(ctx|null, text) -> { tones: number[], text, sh } | null
 *   msk.shHash(call1, call2) -> 12-bit Sh hash
 *   msk.kind -> 'native' | 'wasm'; msk.nativeError -> why native did not load
 *
 * POTACAT_NO_NATIVE_FT8=1 forces WASM, as for FT8 (test/decode-contract-test.js).
 * The C is adapted from WSJT-X (GPLv3); see lib/msk144/msk144.h and NOTICE.
 */
const path = require('path');

const NZ = 7168;

function loadNative() {
  if (process.env.POTACAT_NO_NATIVE_FT8 === '1') throw new Error('disabled by POTACAT_NO_NATIVE_FT8');
  const addon = require(path.join(__dirname, '..', 'msk144_native', 'build', 'Release', 'msk144_native.node'));
  return {
    kind: 'native',
    nativeError: '',
    createContext: () => addon.createContext(),
    decodeBlock: (ctx, s, nutc, tsec, rx, ntol, depth, my, his, sh) =>
      addon.decodeBlock(ctx, s, nutc | 0, +tsec || 0, rx | 0 || 1500, ntol | 0 || 200, depth | 0 || 3, my || '', his || '', !!sh),
    encode: (ctx, text) => addon.encode(ctx || null, String(text || '')),
    shHash: (a, b) => addon.shHash(String(a || ''), String(b || '')),
  };
}

const WASM_FILE = path.join(__dirname, 'wasm', 'msk144_wasm.js');

// file: another build of msk144_wasm.js (CI tests a fresh build and the committed copy).
async function loadWasm(nativeError, file) {
  const create = require(file || WASM_FILE);
  const M = await create();
  const outSize = M._mw_decode_size();
  const sampBuf = M._malloc(NZ * 2);
  const outBuf = M._malloc(outSize);
  const tonesBuf = M._malloc(144 * 4);
  const sentBuf = M._malloc(64);
  const strA = M._malloc(64);
  const strB = M._malloc(64);
  const putStr = (ptr, s) => M.stringToUTF8(String(s || '').slice(0, 40), ptr, 64);
  return {
    kind: 'wasm',
    nativeError,
    createContext: () => M._mw_new(),
    decodeBlock(ctx, s, nutc, tsec, rx, ntol, depth, my, his, sh) {
      M.HEAP16.set(s.subarray(0, NZ), sampBuf >> 1);
      putStr(strA, my); putStr(strB, his);
      const ok = M._mw_decode(ctx, sampBuf, nutc | 0, +tsec || 0, rx | 0 || 1500, ntol | 0 || 200,
        depth | 0 || 3, strA, strB, sh ? 1 : 0, outBuf);
      if (!ok) return null;
      const i32 = outBuf >> 2;
      return {
        text: M.UTF8ToString(outBuf, 64),
        db: M.HEAP32[i32 + 16],
        t: M.HEAPF32[i32 + 17],
        freq: M.HEAP32[i32 + 18],
        frames: M.HEAP32[i32 + 19],
        averaged: M.HEAP32[i32 + 20] !== 0,
        sh: M.HEAP32[i32 + 21] !== 0,
      };
    },
    encode(ctx, text) {
      putStr(strA, text);
      const n = M._mw_encode(ctx || 0, strA, tonesBuf, sentBuf);
      if (n <= 0) return null;
      const tones = Array.from(M.HEAP32.subarray(tonesBuf >> 2, (tonesBuf >> 2) + n));
      return { tones, text: M.UTF8ToString(sentBuf, 64), sh: n === 40 };
    },
    shHash(a, b) { putStr(strA, a); putStr(strB, b); return M._mw_sh_hash(strA, strB); },
  };
}

let _loaded = null;
async function load() {
  if (_loaded) return _loaded;
  try {
    _loaded = loadNative();
  } catch (err) {
    const why = String((err && err.message) || err).split('\n')[0];
    _loaded = await loadWasm(why);
  }
  return _loaded;
}

module.exports = { load, loadNative, loadWasm, NZ, WASM_FILE };
