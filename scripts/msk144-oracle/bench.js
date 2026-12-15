'use strict';
/**
 * MSK144 speed, native vs WASM (#685), and the WASM build loading inside a
 * worker_thread (the way lib/ft8-worker.js runs decoders).
 *
 *   node scripts/msk144-oracle/bench.js [wasm file]
 *
 * Decodes 181211_120800.wav (15 s) at Deep, Normal and Fast, streaming 7168
 * samples every 3584 as the engine does, three times each; prints the best
 * time per build and the real-time ratio (a 15 s cycle has 15 s to decode).
 */
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const Msk144 = require('../../lib/msk144/msk144');

const WAV = path.join(__dirname, '..', '..', 'test', 'fixtures', 'msk144', '181211_120800.wav');
const wasmFile = path.resolve(process.argv[2] || Msk144.WASM_FILE);

function readWav(file) {
  const b = fs.readFileSync(file);
  let off = 12;
  while (off < b.length) {
    const id = b.toString('ascii', off, off + 4);
    const sz = b.readUInt32LE(off + 4);
    if (id === 'data') return new Int16Array(b.buffer.slice(b.byteOffset + off + 8, b.byteOffset + off + 8 + sz));
    off += 8 + sz + (sz & 1);
  }
  throw new Error('no data chunk');
}

function stream(msk, data, depth) {
  const ctx = msk.createContext();
  const out = [];
  for (let k = 7168; k <= data.length; k += 3584) {
    const r = msk.decodeBlock(ctx, data.slice(k - 7168, k), 120800, (k - 7168) / 12000, 1500, 200, depth, 'K1ABC', 'W9XYZ', false);
    if (r) out.push(r.text.trim());
  }
  return out;
}

function time(msk, data, depth) {
  let best = Infinity, out;
  for (let i = 0; i < 3; i++) {
    const t0 = process.hrtime.bigint();
    out = stream(msk, data, depth);
    best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
  }
  return { ms: best, out };
}

function inWorker() {
  return new Promise((resolve, reject) => {
    const code = `
      const { parentPort, workerData } = require('worker_threads');
      const fs = require('fs');
      const Msk144 = require(workerData.loader);
      (async () => {
        const msk = await Msk144.loadWasm('worker', workerData.wasm);
        const b = fs.readFileSync(workerData.wav);
        const d = new Int16Array(b.buffer.slice(b.byteOffset + 44));
        const ctx = msk.createContext(); const out = [];
        for (let k = 7168; k <= d.length; k += 3584) {
          const r = msk.decodeBlock(ctx, d.slice(k - 7168, k), 0, (k - 7168) / 12000, 1500, 200, 3, '', '', false);
          if (r) out.push(r.text.trim());
        }
        parentPort.postMessage({ kind: msk.kind, out });
      })().catch((e) => parentPort.postMessage({ error: String(e && e.stack || e) }));`;
    const w = new Worker(code, { eval: true, workerData: { loader: require.resolve('../../lib/msk144/msk144'), wasm: wasmFile, wav: WAV } });
    w.once('message', (m) => { w.terminate(); m.error ? reject(new Error(m.error)) : resolve(m); });
    w.once('error', reject);
  });
}

(async () => {
  const data = readWav(WAV);
  const builds = [];
  try { builds.push(Msk144.loadNative()); } catch (e) { console.log('native not built: ' + String(e.message).split('\n')[0]); }
  if (fs.existsSync(wasmFile)) builds.push(await Msk144.loadWasm('bench', wasmFile));
  const res = {};
  for (const msk of builds) {
    for (const [depth, name] of [[3, 'Deep'], [2, 'Normal'], [1, 'Fast']]) {
      const r = time(msk, data, depth);
      res[`${msk.kind} ${name}`] = r.ms;
      console.log(`${msk.kind.padEnd(6)} ${name.padEnd(6)} ${r.ms.toFixed(0).padStart(6)} ms for 15 s of audio (${(15000 / r.ms).toFixed(0)}x real time): ${JSON.stringify(r.out)}`);
    }
  }
  if (res['native Deep'] && res['wasm Deep']) {
    const msg = `MSK144 Deep on a 15 s fixture: native ${res['native Deep'].toFixed(0)} ms, WASM ${res['wasm Deep'].toFixed(0)} ms (${(res['wasm Deep'] / res['native Deep']).toFixed(1)}x native)`;
    console.log(msg);
    if (process.env.GITHUB_ACTIONS) console.log(`::notice title=MSK144 speed::${msg}`);
  }
  if (fs.existsSync(wasmFile)) {
    const w = await inWorker();
    console.log(`worker_thread: loaded ${w.kind}, decoded ${JSON.stringify(w.out)}`);
    if (!w.out.length) { console.log('FAIL: the WASM build decoded nothing inside a worker_thread'); process.exit(1); }
  }
})().catch((e) => { console.error(e); process.exit(1); });
