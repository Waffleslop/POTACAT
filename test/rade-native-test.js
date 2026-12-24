#!/usr/bin/env node
'use strict';
/**
 * rade_native -- RADE V1 and V2 through the calls lib/freedv-worker.js makes.
 *
 * Speech goes into tx() in 10 ms frames and the modem audio comes back
 * through rx() in getNin() chunks, the way the worker feeds them. What has to
 * hold for both: one modem frame per modem frame of speech, a receiver that
 * locks and turns every frame back into speech, and an end-of-over frame that
 * is received without writing past a buffer (that took the whole app down on
 * air, 2026-11-03). For V2 also: decoding well below 0 dB, the tuning hint,
 * and no false lock of either version on the other's signal. The last part
 * runs the real worker behind FreedvEngine.
 *
 * Skips (with a loud line) when the addon isn't built: npm run build-rade.
 *
 * Run: node test/rade-native-test.js
 */

const assert = require('assert');

let rade;
try {
  rade = require('../lib/rade_native/build/Release/rade_native.node');
} catch (e) {
  // CI (freedv-natives.yml) sets POTACAT_REQUIRE_RADE_NATIVE=1: there a
  // missing or unloadable addon is the failure this test exists to catch.
  if (process.env.POTACAT_REQUIRE_RADE_NATIVE === '1') {
    console.log('FAIL rade_native did not load: ' + e.message);
    process.exit(1);
  }
  console.log('rade_native not built (npm run build-rade) -- skipping native tests');
  process.exit(0);
}

let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}

// Voiced, syllable-paced test signal: harmonics of a gliding ~120 Hz pitch,
// amplitude-modulated at 3.5 Hz.
function speechLike(rate, seconds) {
  const out = new Int16Array(Math.round(rate * seconds));
  for (let i = 0; i < out.length; i++) {
    const t = i / rate;
    const f0 = 120 + 30 * Math.sin(2 * Math.PI * 0.7 * t);
    let s = 0;
    for (let h = 1; h <= 12; h++) s += Math.sin(2 * Math.PI * f0 * h * t) / h;
    out[i] = Math.round(4000 * s * (0.55 + 0.45 * Math.sin(2 * Math.PI * 3.5 * t)));
  }
  return out;
}

// RMS per 20 ms, the envelope the syllable rhythm shows up in.
function envelope(samples, rate) {
  const win = Math.round(rate * 0.02);
  const env = [];
  for (let i = 0; i + win <= samples.length; i += win) {
    let sum = 0;
    for (let j = i; j < i + win; j++) sum += samples[j] * samples[j];
    env.push(Math.sqrt(sum / win));
  }
  return env;
}

// Best normalised correlation of b against a, over lags up to maxLag windows.
function bestCorrelation(a, b, maxLag) {
  let best = -1;
  for (let lag = 0; lag <= maxLag; lag++) {
    const n = Math.min(a.length, b.length - lag);
    if (n < 25) break;
    let ma = 0, mb = 0;
    for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i + lag]; }
    ma /= n; mb /= n;
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < n; i++) {
      const x = a[i] - ma, y = b[i + lag] - mb;
      num += x * y; da += x * x; db += y * y;
    }
    if (da > 0 && db > 0) best = Math.max(best, num / Math.sqrt(da * db));
  }
  return best;
}

// The same noise every run.
function gaussian(seed) {
  let s = seed >>> 0;
  const uniform = () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => Math.sqrt(-2 * Math.log(1 - uniform())) * Math.cos(2 * Math.PI * uniform());
}

const toInt16 = (v) => Math.max(-32767, Math.min(32767, Math.round(v)));

/** An over: { info, modem (speech + end of over + 1 s of nothing), speechSamples, eoo, txLengths } */
function transmit(version, speech) {
  const h = rade.open(version);
  const info = rade.getInfo(h);
  const modem = [], txLengths = [];
  for (let off = 0; off + info.nSpeech <= speech.length; off += info.nSpeech) {
    const out = rade.tx(h, speech.slice(off, off + info.nSpeech));
    txLengths.push(out.length);
    for (const v of out) modem.push(v);
  }
  const speechSamples = modem.length;
  const eoo = rade.txEoo(h);
  for (const v of eoo) modem.push(v);
  for (let i = 0; i < info.modemRate; i++) modem.push(0);
  rade.close(h);
  return { info, modem, speechSamples, eoo, txLengths };
}

/** Everything the receiver says about a signal. */
function receive(version, modem) {
  const h = rade.open(version);
  const { modemRate } = rade.getInfo(h);
  const got = { firstSync: -1, eoo: false, speech: [], hints: new Set(), snr: [], freqOffset: 0 };
  let pos = 0;
  for (let nin = rade.getNin(h); pos + nin <= modem.length; nin = rade.getNin(h)) {
    const r = rade.rx(h, Int16Array.from(modem.slice(pos, pos + nin), toInt16));
    pos += nin;
    if (r.sync && got.firstSync < 0) got.firstSync = pos / modemRate;
    if (r.sync) { got.snr.push(r.snr); got.freqOffset = r.freqOffset; }
    if (r.eoo) got.eoo = true;
    if (r.mistune) got.hints.add(r.mistune);
    for (const v of r.speech) got.speech.push(v);
  }
  rade.close(h);
  return got;
}

/** The signal at a level, in white noise of the given SNR (dB in 3 kHz). */
function inNoise(modem, speechSamples, snrDb, level) {
  let power = 0;
  for (let i = 0; i < speechSamples; i++) power += modem[i] * modem[i];
  power /= speechSamples;
  const sigma = Math.sqrt(power / Math.pow(10, snrDb / 10) * 4000 / 3000); // 4 kHz of noise at 8 kHz
  const g = gaussian(7);
  return modem.map((v) => level * (v + sigma * g()));
}

/** The signal moved hz up in frequency, as a mistuned sideband radio gives it. */
function shifted(modem, hz) {
  const taps = 255, mid = (taps - 1) / 2;
  const hilbert = [];
  for (let k = 0; k < taps; k++) {
    const n = k - mid;
    hilbert[k] = n % 2 ? (2 / (Math.PI * n)) * (0.54 - 0.46 * Math.cos(2 * Math.PI * k / (taps - 1))) : 0;
  }
  return modem.map((_, i) => {
    let q = 0;
    for (let k = 0; k < taps; k++) if (hilbert[k]) q += hilbert[k] * (modem[i - k] || 0);
    const w = 2 * Math.PI * hz * i / 8000;
    return (modem[i - mid] || 0) * Math.cos(w) - q * Math.sin(w);
  });
}

const SECONDS = 6;
const speech = speechLike(16000, SECONDS);
const overs = { 1: transmit(1, speech), 2: transmit(2, speech) };

/** What lib/freedv-engine.js gives the speaker, with the real worker behind it. */
function throughEngine(modes, modem) {
  const { FreedvEngine } = require('../lib/freedv-engine');
  return new Promise((resolve, reject) => {
    const engine = new FreedvEngine();
    const got = { samples: 0, syncs: [], errors: [] };
    let idle = null;
    const settle = () => { clearTimeout(idle); idle = setTimeout(() => { engine.stop(); resolve(got); }, 1500); };
    const timeout = setTimeout(() => { engine.stop(); reject(new Error('the engine never became ready')); }, 30000);
    engine.on('error', (e) => { got.errors.push(e.message); settle(); });
    engine.on('rx-speech', (d) => { got.samples += d.samples.length; got.rate = d.rate; settle(); });
    engine.on('sync', (d) => { got.syncs.push(d); settle(); });
    let ready = 0;
    engine.on('status', (s) => {
      if (s.state !== 'running' || ++ready < modes.length) return;
      clearTimeout(timeout);
      for (let i = 0; i + 640 <= modem.length; i += 640) engine.feedRxAudio(Int16Array.from(modem.slice(i, i + 640), toInt16));
      settle();
    });
    engine.start(modes[0]);
    for (const m of modes.slice(1)) engine.setMode(m); // before the worker is ready
  });
}

(async () => {
  for (const version of [1, 2]) {
    const { info, modem, speechSamples, eoo, txLengths } = overs[version];
    const frameMs = info.nModem / info.modemRate * 1000;
    const rx = receive(version, modem);
    console.log(`RADE V${version}`);

    await test(`one ${frameMs} ms modem frame per ${frameMs} ms of speech, nothing in between`, () => {
      assert.strictEqual(info.version, version);
      assert.strictEqual(frameMs, version === 2 ? 40 : 120);
      const frames = txLengths.filter((n) => n > 0);
      assert.ok(frames.length > 0, 'tx() never returned modem audio');
      for (const n of frames) assert.strictEqual(n, info.nModem);
      assert.ok(Math.abs(txLengths.length / frames.length - frameMs / 10) < 0.1);
      assert.ok(Math.abs(speechSamples / info.modemRate - SECONDS) <= frameMs / 1000);
    });
    await test('txEoo() returns the end-of-over frame', () => {
      assert.ok(eoo instanceof Int16Array && eoo.length > 0, `${eoo && eoo.length} samples`);
    });
    await test('the receiver locks within a second', () => {
      assert.ok(rx.firstSync >= 0 && rx.firstSync < 1, `first sync at ${rx.firstSync} s`);
    });
    await test('every received modem frame is turned back into speech', () => {
      const seconds = rx.speech.length / info.speechRate, expected = SECONDS - rx.firstSync; // the rest is acquisition
      assert.ok(seconds > 0.85 * expected && seconds < 1.05 * SECONDS, `${seconds.toFixed(2)} s decoded, ${expected.toFixed(2)} s expected`);
    });
    await test('the decoded speech keeps the input\'s syllable rhythm', () => {
      const corr = bestCorrelation(envelope(speech, info.speechRate), envelope(rx.speech, info.speechRate), 100);
      assert.ok(corr > 0.6, `envelope correlation ${corr.toFixed(2)}`);
    });
    await test('the end-of-over frame is received and reported', () => {
      assert.ok(rx.eoo, 'rx() never reported eoo');
    });
    await test('a quiet or a hot receive level decodes the same', () => {
      for (const level of [0.03, 1.8]) {
        const r = receive(version, modem.map((v) => v * level));
        assert.ok(r.speech.length > 0.95 * rx.speech.length, `level ${level}: ${r.speech.length} of ${rx.speech.length} samples`);
      }
    });
    await test('noise alone gives no speech and no tuning hint', () => {
      const g = gaussian(3);
      const r = receive(version, Array.from({ length: 8000 * 8 }, () => 3000 * g()));
      assert.ok(r.speech.length < 0.5 * info.speechRate, `${r.speech.length} samples of speech from noise`);
      assert.strictEqual(r.hints.size, 0);
    });
  }

  console.log('RADE V2 against V1');
  await test('neither version decodes the other', () => {
    assert.strictEqual(receive(1, overs[2].modem).speech.length, 0, 'V1 on a V2 signal');
    assert.strictEqual(receive(2, overs[1].modem).speech.length, 0, 'V2 on a V1 signal');
  });
  await test('V2 decodes at -3 dB SNR', () => {
    const r = receive(2, inNoise(overs[2].modem, overs[2].speechSamples, -3, 0.3));
    assert.ok(r.firstSync >= 0 && r.firstSync < 2.5, `first sync at ${r.firstSync} s`);
    assert.ok(r.speech.length / 16000 > 0.7 * (SECONDS - r.firstSync), `${(r.speech.length / 16000).toFixed(2)} s`);
    const mean = r.snr.reduce((a, b) => a + b, 0) / r.snr.length;
    assert.ok(Math.abs(mean + 3) < 4, `reported ${mean.toFixed(1)} dB`);
  });
  await test('V2 corrects 20 Hz by itself and says how far off it is', () => {
    const r = receive(2, shifted(overs[2].modem, 20));
    assert.ok(r.speech.length > 0.8 * SECONDS * 16000);
    assert.ok(Math.abs(r.freqOffset - 20) < 3, `${r.freqOffset} Hz`);
  });
  await test('V2 50 Hz off: no speech, and which way it is off', () => {
    const high = receive(2, shifted(overs[2].modem, 50)), low = receive(2, shifted(overs[2].modem, -50));
    assert.strictEqual(high.speech.length + low.speech.length, 0);
    assert.deepStrictEqual([...high.hints], [1], 'too high');
    assert.deepStrictEqual([...low.hints], [-1], 'too low');
  });

  console.log('The addon refuses what it cannot take');
  await test('a wrong version, a wrong frame length, a closed handle', () => {
    assert.throws(() => rade.open(3), /version/);
    const h = rade.open(2);
    assert.throws(() => rade.tx(h, new Int16Array(159)), /nSpeech/);
    assert.throws(() => rade.rx(h, new Int16Array(rade.getNin(h) - 1)), /getNin/);
    assert.throws(() => rade.rx(h, new Float32Array(rade.getNin(h))), /getNin/);
    rade.close(h);
    assert.throws(() => rade.getNin(h), /handle/);
    const v1 = rade.open();
    assert.strictEqual(rade.getInfo(v1).version, 1, 'no version is V1');
    rade.close(v1);
  });

  await test('a worker stopped with its handle open gives the slot back', async () => {
    // FreedvEngine.stop() terminates the worker, often before it has closed its
    // handle. Two such stops used to use up both slots of the process.
    const { Worker } = require('worker_threads');
    const addon = require.resolve('../lib/rade_native/build/Release/rade_native.node');
    for (let i = 0; i < 5; i++) {
      const said = await new Promise((resolve, reject) => {
        const w = new Worker(`const { parentPort } = require('worker_threads');
          try { require(${JSON.stringify(addon)}).open(2); parentPort.postMessage('open'); } catch (e) { parentPort.postMessage(e.message); }
          setInterval(() => {}, 1000);`, { eval: true });
        w.on('error', reject);
        w.on('message', (m) => w.terminate().then(() => resolve(m)));
      });
      assert.strictEqual(said, 'open', `worker ${i + 1}`);
    }
  });

  console.log('Through the worker and the engine');
  await test('a weak V2 station is heard: no SNR squelch on RADE', async () => {
    const got = await throughEngine(['RADEV2'], inNoise(overs[2].modem, overs[2].speechSamples, -1, 0.3));
    assert.deepStrictEqual(got.errors, []);
    assert.strictEqual(got.rate, 16000);
    assert.ok(got.samples / 16000 > 0.75 * SECONDS, `${(got.samples / 16000).toFixed(2)} s of speech`);
    const synced = got.syncs.filter((s) => s.sync);
    assert.ok(synced.some((s) => s.snr < 2), 'the SNR was below the old 2 dB squelch');
  });
  await test('a codec change before the worker is ready takes effect', async () => {
    const got = await throughEngine(['RADEV1', 'RADEV2'], overs[2].modem);
    assert.ok(got.samples / 16000 > 0.85 * SECONDS, `${(got.samples / 16000).toFixed(2)} s of speech`);
  });
  await test('the tuning hint reaches the engine\'s sync event, with no SNR while not synced', async () => {
    const got = await throughEngine(['RADEV2'], shifted(overs[2].modem, 50));
    assert.strictEqual(got.samples, 0);
    assert.ok(got.syncs.some((s) => s.mistune === 1), 'mistune 1');
    assert.ok(got.syncs.every((s) => !s.sync && s.snr === null));
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
