/**
 * FT8/FT2 decode/encode worker thread.
 * Runs ft8js and ft2 (ESM/WASM) in an isolated thread to avoid blocking the main process.
 *
 * Messages IN:
 *   { type: 'decode', id, samples: Float32Array }
 *   { type: 'encode', id, text: string, frequency: number }
 *   { type: 'ft2-decode', id, samples: Float32Array }
 *   { type: 'ft2-encode', id, text: string, frequency: number }
 *   { type: 'msk144-block', id, samples: Int16Array(7168), periodStartMs, nutc, tsec, rxFreq, ntol, depth, myCall, hisCall, sh }
 *   { type: 'msk144-encode', id, text, cycleSec }   { type: 'msk144-reset', id }
 *
 * Messages OUT:
 *   { type: 'decode-result', id, results: [{db, dt, df, text}] }
 *   { type: 'encode-result', id, samples: Float32Array | null }
 *   { type: 'msk144-ping', id, periodStartMs, tsec, result: {text, db, t, freq, frames, averaged, sh} | null, ms }
 *   { type: 'msk144-decoder', kind: 'native' | 'wasm', nativeError }
 *   { type: 'error', id, message: string }
 *   { type: 'ready' }
 */

const { parentPort } = require('worker_threads');
const path = require('path');
const { forWasmEncoder } = require('./ft-wasm-text');

let decode, encode;
let ft2Decode, ft2Encode;
let ft4Decode, ft4Encode;
let nativeDecode = null; // Native C ft8_lib decoder (much faster than WASM)
let nativeEncode = null; // Native C ft8_lib encoder (supports ARRL Field Day; ft8js does not)
let nativeLoadError = ''; // why the native addon did not load (reported in 'ready')

// --- SNR estimation from raw audio (WASM fallback only) ---
// ft8js returns fake SNR (sync_score * 0.5). We replace it with a rough
// estimate using Goertzel DFT on the raw audio samples. The native decoder
// reports a measured SNR and does not go through this.

const SAMPLE_RATE = 12000;
const FT8_TONE_SPACING = 6.25;  // Hz
const FT8_NUM_TONES = 8;
const FT8_SIGNAL_BW = FT8_TONE_SPACING * FT8_NUM_TONES; // 50 Hz
const SNR_REF_BW = 2500; // WSJT-X reference bandwidth
// Correction: per-bin SNR -> SNR in 2500 Hz BW
const BW_CORRECTION = 10 * Math.log10(FT8_SIGNAL_BW / SNR_REF_BW); // -17.0 dB

function goertzelPower(samples, freqHz, N) {
  const k = freqHz * N / SAMPLE_RATE;
  const w = 2 * Math.PI * k / N;
  const coeff = 2 * Math.cos(w);
  let s1 = 0, s2 = 0;
  for (let i = 0; i < N; i++) {
    const s0 = samples[i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return (s1 * s1 + s2 * s2 - coeff * s1 * s2) / (N * N);
}


function computeNoiseFloor(samples) {
  const N = samples.length;
  const noiseVals = [];
  for (let f = 200; f < 3000; f += 50) {
    noiseVals.push(goertzelPower(samples, f, N));
  }
  noiseVals.sort((a, b) => a - b);
  return noiseVals[Math.floor(noiseVals.length / 2)];
}

function estimateSNRWithNoise(samples, df, noisePower) {
  const N = samples.length;
  let sigPower = 0;
  for (let t = 0; t < FT8_NUM_TONES; t++) {
    sigPower += goertzelPower(samples, df + t * FT8_TONE_SPACING, N);
  }
  sigPower /= FT8_NUM_TONES;
  if (noisePower <= 0) return 0;
  return Math.round(10 * Math.log10(sigPower / noisePower) + BW_CORRECTION);
}

/**
 * Every decode result leaves the worker with a WHOLE-dB report, whatever the
 * mode or decoder. The native decoder measures SNR as a float; only the FT8
 * path rounded it, so from 1.12.0 (FT4 measured instead of the sync score)
 * FT4 rows showed "+10.9874995727539" in ECHOCAT Web and the JTCAT window and
 * the long number pushed the row's other columns out of line. One function
 * for all three post sites so a new mode cannot miss it.
 */
function wholeDb(results) {
  if (!Array.isArray(results)) return results;
  const out = results.map(r => (r && typeof r.db === 'number' && Number.isFinite(r.db)) ? { ...r, db: Math.round(r.db) } : r);
  // Keep the native result array's extra properties (passes, outOfTime).
  for (const k of Object.keys(results)) if (!/^\d+$/.test(k)) out[k] = results[k];
  return out;
}

function fixSNR(results, samples) {
  if (!samples || !results || results.length === 0) return results;
  const noisePower = computeNoiseFloor(samples);
  return results.map(r => ({
    ...r,
    db: estimateSNRWithNoise(samples, r.df, noisePower),
  }));
}

async function init() {
  // Try native C decoder first (10-50x faster than WASM).
  // POTACAT_NO_NATIVE_FT8=1 forces the WASM fallback (test/decode-contract-test.js
  // checks both paths keep the screen-ready contract).
  try {
    if (process.env.POTACAT_NO_NATIVE_FT8 === '1') throw new Error('disabled by POTACAT_NO_NATIVE_FT8');
    const native = require(path.join(__dirname, 'ft8_native', 'build', 'Release', 'ft8_native.node'));
    nativeDecode = native.decode;
    if (typeof native.encode === 'function') nativeEncode = native.encode;
    console.log('[FT8 Worker] Native C decoder loaded (ft8_lib)' + (nativeEncode ? ' + encoder' : ''));
  } catch (err) {
    nativeLoadError = String((err && err.message) || err).split('\n')[0];
    console.log('[FT8 Worker] Native decoder not available, using WASM fallback:', nativeLoadError);
  }

  // WASM decoder (fallback for decode, always used for encode)
  try {
    const ft8 = await import('ft8js');
    decode = ft8.decode;
    encode = ft8.encode;
  } catch (err) {
    console.error('[FT8 Worker] Failed to load ft8js:', err.message);
  }

  try {
    const ft2 = require(path.join(__dirname, 'ft2', 'ft2.js'));
    await ft2.init();
    ft2Decode = ft2.decode;
    ft2Encode = ft2.encode;
  } catch (err) {
    console.error('[FT8 Worker] Failed to load ft2:', err.message);
  }

  try {
    const ft4 = require(path.join(__dirname, 'ft4', 'ft4.js'));
    await ft4.init();
    ft4Decode = ft4.decode;
    ft4Encode = ft4.encode;
  } catch (err) {
    console.error('[FT8 Worker] Failed to load ft4:', err.message);
  }

  parentPort.postMessage({ type: 'ready', native: !!nativeDecode, nativeError: nativeDecode ? '' : nativeLoadError });
}

// MSK144 (#685): native addon or its WASM build, loaded on first use so a
// missing build never slows FT8 start-up. lib/msk144/msk144.js picks.
let mskPromise = null;
let mskCtx = null;
function mskReady() {
  if (!mskPromise) {
    mskPromise = require('./msk144/msk144').load().then((m) => {
      parentPort.postMessage({ type: 'msk144-decoder', kind: m.kind, nativeError: m.nativeError || '' });
      return m;
    });
  }
  return mskPromise;
}
function mskContext(msk) {
  if (!mskCtx) mskCtx = msk.createContext();
  return mskCtx;
}

parentPort.on('message', async (msg) => {
  try {
    if (msg.type === 'decode') {
      const samples = new Float32Array(msg.samples);
      const t0 = Date.now();

      let results;
      let stats = null;
      if (nativeDecode) {
        // Native C decoder (ft8_lib) — ~10-50x faster than WASM. myCall/dxCall
        // enable AP (a priori) passes that recover marginal replies addressed
        // to us (RX mirror of late-start TX); blank disables AP.
        // The native decoder measures SNR itself (WSJT-X's definition, from
        // the decoded waveform), so it is only rounded here — fixSNR's
        // Goertzel missed tones that sat half a hertz off (issue #87).
        // budgetMs: the engine's deadline so a QSO's reply is decoded before
        // the next slot begins (0 = unlimited; see DECODE_REPLY_MARGIN_MS).
        // seedCall: our own call, always (AP or not) — a nonstandard call like
        // K9CYT/8 arrives only as a hash, and an unseeded table decodes "<...>".
        const rawResults = nativeDecode(samples, 'FT8', msg.myCall || '', msg.dxCall || '', msg.budgetMs || 0, msg.seedCall || '');
        results = rawResults.map(r => ({ ...r, db: Math.round(r.db) }));
        stats = { ms: Date.now() - t0, passes: rawResults.passes || 0, outOfTime: !!rawResults.outOfTime };
        const apCount = results.filter(r => r && r.ap).length;
        console.log(`[FT8 Worker] NATIVE decode: ${results.length} decodes${apCount ? ` (${apCount} via AP)` : ''} in ${stats.ms}ms${stats.outOfTime ? ` (budget ${msg.budgetMs}ms reached after ${stats.passes} pass(es))` : ''}`);
      } else if (decode) {
        // WASM fallback
        const rawResults = await decode(samples);
        results = fixSNR(rawResults, samples);
        console.log(`[FT8 Worker] WASM decode: ${results.length} decodes in ${Date.now() - t0}ms`);
      } else {
        parentPort.postMessage({ type: 'error', id: msg.id, message: 'No decoder available' });
        return;
      }

      parentPort.postMessage({ type: 'decode-result', id: msg.id, results: wholeDb(results), stats });

    } else if (msg.type === 'encode') {
      if (!nativeEncode && !encode) {
        parentPort.postMessage({ type: 'error', id: msg.id, message: 'no FT8 encoder loaded yet' });
        return;
      }
      // Prefer the native encoder — it supports ARRL Field Day (i3=0 n3=3/4)
      // exchange messages, which the ft8js WASM build cannot pack. Both return
      // the modulated envelope starting at sample 0, so timing is identical.
      // The WASM encoder cannot read <bracketed> hashed calls: forWasmEncoder.
      const samples = nativeEncode
        ? nativeEncode(msg.text, msg.frequency, 'FT8')
        : await encode(forWasmEncoder(msg.text), msg.frequency);
      if (samples) {
        // Copy samples — WASM memory may use SharedArrayBuffer (Electron 39+/Chromium 134+)
        // which can't be transferred via postMessage. Copying to a fresh Float32Array
        // gives us a plain ArrayBuffer that CAN be transferred.
        const copy = new Float32Array(samples);
        const buf = copy.buffer;
        parentPort.postMessage(
          { type: 'encode-result', id: msg.id, samples: copy },
          [buf]
        );
      } else {
        parentPort.postMessage({ type: 'encode-result', id: msg.id, samples: null });
      }

    } else if (msg.type === 'ft2-decode') {
      if (!ft2Decode) {
        parentPort.postMessage({ type: 'error', id: msg.id, message: 'ft2 not loaded yet' });
        return;
      }
      const samples = new Float32Array(msg.samples);
      const results = await ft2Decode(samples);
      parentPort.postMessage({ type: 'decode-result', id: msg.id, results: wholeDb(results) });

    } else if (msg.type === 'ft4-decode') {
      const samples = new Float32Array(msg.samples);
      const t0 = Date.now();
      let results;
      if (nativeDecode) {
        // Native C decoder supports FT4 too
        results = nativeDecode(samples, 'FT4', '', '', 0, msg.seedCall || '');
        console.log(`[FT8 Worker] NATIVE FT4 decode: ${results.length} decodes in ${Date.now() - t0}ms`);
      } else if (ft4Decode) {
        results = await ft4Decode(samples);
      } else {
        parentPort.postMessage({ type: 'error', id: msg.id, message: 'No FT4 decoder available' });
        return;
      }
      parentPort.postMessage({ type: 'decode-result', id: msg.id, results: wholeDb(results) });

    } else if (msg.type === 'ft4-encode') {
      if (!nativeEncode && !ft4Encode) {
        parentPort.postMessage({ type: 'error', id: msg.id, message: 'no FT4 encoder loaded yet' });
        return;
      }
      // Prefer the native encoder — like the FT8 branch above, it packs
      // nonstandard/bracketed calls (type 4 + <hash>) that the JS ft4
      // encoder returns null for. Routing FT4 only to ft4Encode meant a
      // reply to a slash call ("<W1AW/4> KF0U") silently never keyed while
      // the QSO loop kept "calling" (KF0U 2026-07-22).
      const samples = nativeEncode
        ? nativeEncode(msg.text, msg.frequency, 'FT4')
        : await ft4Encode(forWasmEncoder(msg.text), msg.frequency);
      if (samples) {
        const copy = new Float32Array(samples);
        const buf = copy.buffer;
        parentPort.postMessage(
          { type: 'encode-result', id: msg.id, samples: copy },
          [buf]
        );
      } else {
        parentPort.postMessage({ type: 'encode-result', id: msg.id, samples: null });
      }

    } else if (msg.type === 'ft2-encode') {
      if (!ft2Encode) {
        parentPort.postMessage({ type: 'error', id: msg.id, message: 'ft2 not loaded yet' });
        return;
      }
      // FT2 has only the WASM encoder: no <bracketed> calls (forWasmEncoder).
      const samples = await ft2Encode(forWasmEncoder(msg.text), msg.frequency);
      if (samples) {
        const copy = new Float32Array(samples);
        const buf = copy.buffer;
        parentPort.postMessage(
          { type: 'encode-result', id: msg.id, samples: copy },
          [buf]
        );
      } else {
        parentPort.postMessage({ type: 'encode-result', id: msg.id, samples: null });
      }

    } else if (msg.type === 'msk144-block') {
      // MSK144 (#685): one 7168-sample block, analysed while the cycle runs.
      // The decoder context (noise level, per-cycle dupe check, hashed calls)
      // lives here, one per engine, as WSJT-X keeps it in mskrtd's SAVE state.
      const msk = await mskReady();
      const t0 = Date.now();
      const samples = new Int16Array(msg.samples);
      const r = msk.decodeBlock(mskContext(msk), samples, msg.nutc, msg.tsec, msg.rxFreq, msg.ntol,
        msg.depth, msg.myCall || '', msg.hisCall || '', !!msg.sh);
      parentPort.postMessage({ type: 'msk144-ping', id: msg.id, periodStartMs: msg.periodStartMs,
        tsec: msg.tsec, result: r, ms: Date.now() - t0 });

    } else if (msg.type === 'msk144-reset') {
      // Mode entry, T/R period change: a fresh noise estimate and dupe check.
      mskCtx = null;
      parentPort.postMessage({ type: 'msk144-reset-done', id: msg.id });

    } else if (msg.type === 'msk144-encode') {
      // Tones from the C encoder, rendered here with a continuous phase for
      // the whole transmission (lib/msk144-stream.js msk144Waveform).
      const msk = await mskReady();
      const enc = msk.encode(mskContext(msk), msg.text);
      if (!enc) {
        parentPort.postMessage({ type: 'encode-result', id: msg.id, samples: null });
        return;
      }
      const { msk144Waveform, txDurationSec } = require('./msk144-stream');
      const copy = msk144Waveform(enc.tones, txDurationSec(msg.cycleSec || 15));
      parentPort.postMessage({ type: 'encode-result', id: msg.id, samples: copy, sentText: enc.text, sh: enc.sh },
        [copy.buffer]);

    } else if (msg.type === 'wspr-decode') {
      // WSPR decode runs the SEPARATE, bundled GPLv3 wsprd binary over a child
      // process (lib/wspr-decoder.js) — NOT linked in. POTACAT stays Apache.
      // Lazy-require so a missing binary never breaks FT8 worker startup.
      const t0 = Date.now();
      let out;
      try {
        const { decodeWspr } = require('./wspr-decoder');
        const samples = new Float32Array(msg.samples);
        out = decodeWspr(samples, { dialFreqMHz: msg.dialFreqMHz });
      } catch (e) {
        out = { ok: false, spots: [], error: String(e && e.message || e) };
      }
      console.log(`[FT8 Worker] WSPR decode: ${out.spots.length} spots in ${Date.now() - t0}ms${out.error ? ` (${out.error})` : ''}`);
      parentPort.postMessage({ type: 'wspr-result', id: msg.id, spots: out.spots, error: out.error || null, notice: out.notice || null });

    } else if (msg.type === 'wspr-encode') {
      // Clean-room Apache WSPR encoder (lib/wspr/encode.js) — no GPL. Produces
      // ~110.6 s of 12 kHz mono audio for the beacon.
      const { encodeWspr } = require('./wspr/encode');
      const samples = encodeWspr(msg.call, msg.grid, msg.dBm, { baseFreqHz: msg.baseFreqHz });
      const copy = new Float32Array(samples);
      const buf = copy.buffer;
      parentPort.postMessage(
        { type: 'encode-result', id: msg.id, samples: copy },
        [buf]
      );
    }
  } catch (err) {
    parentPort.postMessage({ type: 'error', id: msg.id, message: err.message });
  }
});

init();
