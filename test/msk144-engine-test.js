'use strict';
/**
 * MSK144 in the JTCAT engine (#685): the stream, the transmit waveform and
 * the engine end to end on a WSJT-X sample recording.
 *
 * - Msk144Stream hands out 7168-sample blocks every 3584 samples, counted
 *   from the start of the T/R cycle, never across two cycles (WSJT-X hspec).
 * - msk144Waveform: phase-continuous, frame repeated, the right length.
 * - The engine, on a stubbed clock: pings arrive while the cycle runs
 *   ('msk144-ping'), and the cycle's batch is one 'decode' event with the
 *   FT8 result shape, the slot and the period. A ping decoded after its
 *   batch comes in the next batch, marked late. Transmit timing: 15 s and
 *   30 s periods, the safety stop before the partner's period, late start.
 */
const path = require('path');
const fs = require('fs');
const StationClock = require('../lib/station-clock');
const { Msk144Stream, msk144Waveform, txDurationSec, NZ, HALF } = require('../lib/msk144-stream');
const { Ft8Engine } = require('../lib/ft8-engine');

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS:', name); }
  else { failed++; console.log('  FAIL:', name, detail !== undefined ? '— ' + detail : ''); }
}

function readWav(file) {
  const b = fs.readFileSync(file);
  let off = 12;
  while (off < b.length) {
    const id = b.toString('ascii', off, off + 4);
    const sz = b.readUInt32LE(off + 4);
    if (id === 'data') return new Int16Array(b.buffer.slice(b.byteOffset + off + 8, b.byteOffset + off + 8 + sz));
    off += 8 + sz + (sz & 1);
  }
  throw new Error('no data');
}
const toFloat = (i16) => Float32Array.from(i16, (v) => v / 32768);

// ── Msk144Stream ──────────────────────────────────────────────────────
console.log('\n== Msk144Stream ==');
{
  const P = 1544529900000; // 2018-12-11 12:05:00 UTC, a 15 s boundary
  const s = new Msk144Stream({ cycleSec: 15 });
  const tone = new Float32Array(180000).map((_, i) => 0.1 * Math.sin(i * 0.5));
  const blocks = [];
  for (let i = 0; i < 180000; i += 1000) {
    const chunk = tone.subarray(i, Math.min(i + 1000, 180000));
    blocks.push(...s.push(chunk, P + ((i + chunk.length) * 1000) / 12000));
  }
  check('a whole 15 s cycle gives 49 blocks', blocks.length === 49, blocks.length);
  check('first block starts at 0 s', blocks[0] && blocks[0].tsec === 0);
  check('blocks step by 3584 samples', blocks[1] && Math.abs(blocks[1].tsec - HALF / 12000) < 1e-9);
  check('every block is stamped with its period', blocks.every((b) => b.periodStartMs === P));
  check('blocks are 7168 int16 samples', blocks[0].samples instanceof Int16Array && blocks[0].samples.length === NZ);
  const last = blocks[blocks.length - 1];
  check('no block runs past the cycle end', last.tsec * 12000 + NZ <= 180000, last.tsec);

  // The next cycle starts over at zero: no block spans two cycles.
  const next = [];
  for (let i = 0; i < 12000; i += 1000) next.push(...s.push(tone.subarray(i, i + 1000), P + 15000 + ((i + 1000) * 1000) / 12000));
  check('the next cycle starts again at 0 s', next.length > 0 && next[0].tsec === 0 && next[0].periodStartMs === P + 15000);

  // Starting mid-cycle: blocks stay on the cycle's 3584-sample grid.
  const m = new Msk144Stream({ cycleSec: 15 });
  const mid = [];
  for (let i = 0; i < 60000; i += 1000) mid.push(...m.push(tone.subarray(i, i + 1000), P + 5000 + ((i + 1000) * 1000) / 12000));
  check('joining mid-cycle keeps the 3584 grid', mid.length > 0 && mid.every((b) => Math.round(b.tsec * 12000) % HALF === 0), mid.map((b) => b.tsec).join(','));
  check('joining mid-cycle never hands out a half-empty block', mid.every((b) => b.tsec >= 5 - 0.001));

  // A silent half is not analysed (hspec.f90).
  const q = new Msk144Stream({ cycleSec: 15 });
  const quiet = q.push(new Float32Array(NZ), P + (NZ * 1000) / 12000);
  check('a silent block is skipped', quiet.length === 0);

  // 30 s periods
  const t = new Msk144Stream({ cycleSec: 30 });
  let n30 = 0;
  for (let i = 0; i < 360000; i += 2000) n30 += t.push(new Float32Array(2000).fill(0.05), P + ((i + 2000) * 1000) / 12000).length;
  check('a 30 s cycle gives 99 blocks', n30 === 99, n30);
}

// ── msk144Waveform ─────────────────────────────────────────────────────
console.log('\n== msk144Waveform ==');
{
  const tones = Array.from({ length: 144 }, (_, i) => (i * 7) % 3 === 0 ? 1 : 0);
  const w = msk144Waveform(tones, txDurationSec(15));
  check('a 15 s period sends 13.8 s', w.length === Math.round(13.8 * 12000), w.length);
  check('a 30 s period sends 28.8 s', txDurationSec(30) === 28.8);
  let maxStep = 0;
  for (let i = 1; i < w.length; i++) maxStep = Math.max(maxStep, Math.abs(w[i] - w[i - 1]));
  // 2000 Hz at 12 kHz moves at most 2 sin(pi/6) = 1.0 per sample: no phase jumps.
  check('the phase never jumps (frame joins included)', maxStep <= 1.0001, maxStep);
  let peak = 0;
  for (let i = 1000; i < w.length - 1000; i++) peak = Math.max(peak, Math.abs(w[i]));
  check('constant envelope at full level', peak > 0.99 && peak <= 1.0, peak);
  check('ends ramp to silence', Math.abs(w[0]) < 1e-6 && Math.abs(w[w.length - 1]) < 0.01);
  const sh = msk144Waveform(new Array(40).fill(0), 1);
  check('an Sh frame repeats too', sh.length === 12000);
}

// ── Engine end to end ─────────────────────────────────────────────────
console.log('\n== Engine ==');
const realNow = StationClock.now;
let fakeNow = 0;
StationClock.now = () => fakeNow;

function waitFor(pred, ms) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (pred() || Date.now() - t0 > ms) { clearInterval(iv); resolve(pred()); }
    }, 20);
  });
}

(async () => {
  const eng = new Ft8Engine();
  eng.setMode('MSK144');
  check('setMode accepts MSK144', eng._mode === 'MSK144');
  check('MSK144 cycles at 15 s by default', eng._cycleSec() === 15);
  eng.setMsk144Options({ trSec: 30 });
  check('the T/R period can be 30 s', eng._cycleSec() === 30);
  eng.setMsk144Options({ trSec: 15, depth: 3, ntol: 200, myCall: 'K1JT' });
  eng.setTxFreq(900, { operator: true });
  check('the audio frequency stays 1500 Hz', eng._txFreq === 1500);
  check('late start is allowed up to half the period', eng.lateStartCapMs() === 7500);

  // Worker, no polling tick: the test drives the clock.
  eng._running = true;
  eng._spawnWorker();
  const ready = await waitFor(() => eng._workerReady, 10000);
  check('worker ready', ready);

  const pings = [];
  const batches = [];
  const cycles = [];
  eng.on('msk144-ping', (p) => pings.push(p));
  eng.on('decode', (d) => batches.push(d));
  eng.on('cycle', (c) => cycles.push(c));

  const P = 1544529900000; // the recording's own period: 12:05:00 UTC
  const audio = toFloat(readWav(path.join(__dirname, 'fixtures', 'msk144', '181211_120500.wav')));
  // Feed like a sound card: 1024-sample chunks, the clock moving with them.
  for (let i = 0; i < audio.length; i += 1024) {
    const chunk = audio.subarray(i, Math.min(i + 1024, audio.length));
    fakeNow = P + ((i + chunk.length) * 1000) / 12000;
    eng.feedAudio(chunk);
    // A sound card delivers 15 s in 15 s; the test faster. Wait for the
    // worker so no block is dropped as lag (that path is tested below).
    while (eng._mskOutstanding >= 2) await new Promise((r) => setTimeout(r, 5));
  }
  await waitFor(() => eng._mskOutstanding === 0 && pings.length > 0, 60000);
  check('a ping arrives while the cycle runs', pings.length === 1, pings.length);
  const p = pings[0] && pings[0].ping;
  check('the ping is K1JT WA4CQG EM72', p && p.text === 'K1JT WA4CQG EM72', p && p.text);
  check('ping fields: dB, DF, time, frames', p && p.db === 8 && p.df === 1488 && p.tPing === 8.7 && p.frames === 1 && p.dt === 0, JSON.stringify(p));
  check('the ping carries its period and slot', pings[0] && pings[0].periodStartMs === P && pings[0].slot === 'even' && pings[0].trSec === 15,
    pings[0] && `${pings[0].periodStartMs} ${pings[0].slot}`);

  // The batch, DECODE_LEAD_MS before the period ends.
  fakeNow = P + 15000 - 800;
  eng._onCycleBoundary();
  check('one batch per cycle', batches.length === 1);
  const b = batches[0] || {};
  check('batch has mode MSK144, slot, period and trSec', b.mode === 'MSK144' && b.slot === 'even' && b.periodStartMs === P && b.trSec === 15,
    JSON.stringify({ mode: b.mode, slot: b.slot, p: b.periodStartMs, tr: b.trSec }));
  check('batch carries the ping in the FT8 result shape', b.results && b.results.length === 1 && b.results[0].text === 'K1JT WA4CQG EM72'
    && typeof b.results[0].db === 'number' && b.results[0].slot === 'even' && b.results[0].late === false);
  check('the cycle event carries trSec', cycles[0] && cycles[0].mode === 'MSK144' && cycles[0].trSec === 15);

  // A ping decoded after its batch goes out comes in the next batch, late.
  eng._mskOnPing({ periodStartMs: P, result: { text: 'CQ W4IMD EM84', db: 5, t: 14.6, freq: 1455, frames: 1, averaged: false, sh: false } });
  check('a late ping is flagged at once', pings[1] && pings[1].ping.late === true);
  fakeNow = P + 30000 - 800;
  eng._onCycleBoundary();
  const b2 = batches[1] || {};
  check('the late ping rides in the next batch, marked late', b2.results && b2.results.length === 1 && b2.results[0].late === true && b2.results[0].periodStartMs === P);

  check('nothing was dropped as lag', eng._mskDropped === 0, eng._mskDropped);
  // A worker that falls behind: blocks are skipped, Deep drops to Normal once.
  const logs = [];
  eng.on('log', (l) => logs.push(l));
  for (let i = 0; i < 6; i++) eng._mskLagged();
  check('Deep falls back to Normal after repeated lag, and says so', eng.msk144Status().depth === 2 && eng.msk144Status().depthFallback
    && logs.some((l) => /Normal depth/.test(l)), JSON.stringify(eng.msk144Status()));
  eng.setMsk144Options({ depth: 3 });
  check('choosing a depth again clears the fallback', eng.msk144Status().depth === 3);

  // Own-transmission echo is dropped, as for FT8.
  eng._txMessage = 'CQ K1JT FN20';
  const before = pings.length;
  eng._mskOnPing({ periodStartMs: P + 30000, result: { text: 'CQ K1JT FN20', db: 20, t: 3, freq: 1500, frames: 1 } });
  check('our own message heard back is dropped', pings.length === before);
  eng._txMessage = '';

  // Transmit: encode through the worker; the length fits the period.
  const s15 = await eng.encodeMessage('CQ K3SBP FM19', 1500);
  check('15 s transmit audio is 13.8 s', s15 && s15.length === Math.round(13.8 * 12000), s15 && s15.length);
  eng.setMsk144Options({ trSec: 30 });
  const s30 = await eng.encodeMessage('<K1ABC W9XYZ> RRR', 1500);
  check('30 s Sh transmit audio is 28.8 s', s30 && s30.length === Math.round(28.8 * 12000), s30 && s30.length);
  check('an unpackable message gives no audio', (await eng.encodeMessage('THIS IS FAR TOO LONG TO SEND IN ONE MSK144 FRAME', 1500)) === null);

  // The boundary transmit: keyed with the safety stop before the partner's period.
  eng.setMsk144Options({ trSec: 15 });
  eng._txEnabled = true;
  eng._txSlot = 'even';
  await eng.setTxMessage('CQ K3SBP FM19');
  const tx = [];
  eng.on('tx-start', (t) => tx.push(t));
  fakeNow = Math.ceil(fakeNow / 30000) * 30000 + 30000 + 50; // just after an even boundary
  const realSetTimeout = global.setTimeout;
  let safetyMs = null;
  global.setTimeout = (fn, ms) => { safetyMs = ms; return { unref() {} }; };
  eng._onTxBoundary();
  global.setTimeout = realSetTimeout;
  check('transmits at the even boundary', tx.length === 1 && tx[0].slot === 'even', tx.length && tx[0].slot);
  check('the PTT safety stop lands 0.25 s before the period ends', safetyMs === 15000 - 250, safetyMs);
  check('the engine allows 20 tries before it sits one out', eng._maxConsecutiveTxNow() === 20);

  eng._txActive = false;
  eng._running = false;
  try { eng._worker.terminate(); } catch {}
  StationClock.now = realNow;
  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); StationClock.now = realNow; process.exit(1); });
