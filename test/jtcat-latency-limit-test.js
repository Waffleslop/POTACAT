'use strict';
// #1233: the automatic receive audio delay has a limit, the operator can see
// and set it in the JTCAT window, and none of it touches transmit or cycle timing.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { readSrc } = require('./_src');
const { Ft8Engine } = require('../lib/ft8-engine');
const StationClock = require('../lib/station-clock');
const L = require('../lib/jtcat-latency');
const Log = require('../lib/jtcat-latency-log');

const read = (f) => readSrc(path.join(__dirname, '..', f)).replace(/\r\n/g, '\n');

function engine() {
  const e = new Ft8Engine();
  const refused = [];
  const changed = [];
  const shown = [];
  e.on('audio-latency-refused', (d) => refused.push(d));
  e.on('audio-latency-changed', (d) => changed.push(d));
  e.on('decode', (d) => shown.push(d.results[0].dt));
  const cycles = (dt, n) => {
    for (let i = 0; i < n; i++) {
      e._onWorkerMessage({ type: 'decode-result', results: [0, 1, 2, 3].map((k) => ({ dt, snr: -10, freq: 1000 + k * 50, text: 'CQ K1ABC FN42' })) });
    }
  };
  return { e, refused, changed, shown, cycles };
}

test('an implausible measurement is not absorbed: the value stays, DT shows the truth, it is said once', () => {
  const { e, refused, changed, shown, cycles } = engine();
  cycles(1.88, 6);
  assert.strictEqual(e._audioLatencyMs, 0);
  assert.strictEqual(changed.length, 0);
  assert.strictEqual(shown[shown.length - 1], 1.88);
  assert.deepStrictEqual(refused, [{ measuredMs: 1880, from: null, ms: 0 }]);
});

test('up to the limit it works as before, either way', () => {
  for (const [dt, ms] of [[0.6, 600], [1.0, 1000], [-1.0, -1000]]) {
    const { e, refused, cycles } = engine();
    cycles(dt, 3);
    assert.strictEqual(e._audioLatencyMs, ms);
    assert.deepStrictEqual(refused, []);
  }
  const over = engine();
  over.cycles(1.01, 3);
  assert.strictEqual(over.e._audioLatencyMs, 0);
});

test('a good value survives a drift past the limit, and calibration resumes when it comes back', () => {
  const { e, refused, cycles } = engine();
  cycles(0.3, 8);
  cycles(1.88, 8);
  assert.strictEqual(e._audioLatencyMs, 300);
  assert.strictEqual(e._audioLatencyRefusedMs, 1880);
  cycles(0.2, 8);
  assert.strictEqual(e._audioLatencyMs, 200);
  assert.strictEqual(refused[refused.length - 1].measuredMs, null);
});

test('a bad saved value does not carry into the next session; a good one does', () => {
  const a = engine().e;
  a.seedAudioLatencyMs(1880);
  assert.strictEqual(a._audioLatencyMs, 0);
  a.seedAudioLatencyMs(600);
  assert.strictEqual(a._audioLatencyMs, 600);
});

test('a radio that really is that late: set by hand past the limit, it is used and kept', () => {
  const { e, refused, shown, cycles } = engine();
  e.setAudioLatencyMs(2300);
  cycles(2.4, 8);
  assert.strictEqual(e._audioLatencyMs, 2300);
  assert.ok(Math.abs(shown[shown.length - 1] - 0.1) < 1e-9);
  assert.deepStrictEqual(refused, []);
  e.setAudioLatencyAuto(true); // back to Automatic: the hand-set value past the limit goes
  assert.strictEqual(e._audioLatencyMs, 0);
});

test('the delay never moves transmit or the decode cycle: both fire at the same clock time whatever it is', () => {
  const realNow = StationClock.now;
  const run = (ms) => {
    const e = new Ft8Engine();
    e.setAudioLatencyMs(ms);
    e._running = true;
    e._workerReady = true;
    e._txEnabled = true;
    e._txMessage = 'CQ K1ABC FN42';
    e._txSlot = 'even';
    const fired = [];
    e._onCycleBoundary = () => fired.push('decode@' + clock);
    e._onTxBoundary = () => { fired.push('tx@' + clock); e._txActive = true; };
    let clock = 0;
    StationClock.now = () => clock;
    const slot0 = 1700000010000 - (1700000010000 % 30000);
    try {
      for (clock = slot0 + 10000; clock < slot0 + 31000; clock += 100) e._tick();
    } finally { StationClock.now = realNow; }
    return fired;
  };
  const base = run(0);
  assert.ok(base.some((f) => f.startsWith('decode@')) && base.some((f) => f.startsWith('tx@')), 'both fired');
  for (const ms of [1880, 3000, -3000]) assert.deepStrictEqual(run(ms), base);
});

test('the limit leaves a whole FT8 signal inside the decoded window', () => {
  const src = read('lib/ft8-engine.js');
  const lead = Number(/const DECODE_LEAD_MS = (\d+);/.exec(src)[1]);
  const windowEnd = 15000 - lead;
  const windowStart = windowEnd - 15000;
  const sigStart = 500;
  const sigEnd = sigStart + 12640;
  assert.ok(sigEnd + L.AUTO_LIMIT_MS <= windowEnd, 'late by the limit: the end is still in');
  assert.ok(sigStart - L.AUTO_LIMIT_MS >= windowStart, 'early by the limit: the start is still in');
});

test('what the window shows', () => {
  assert.deepStrictEqual(L.stateFor({ manual: false, savedMs: 1880 }), { manual: false, ms: 0, refusedMs: null });
  assert.deepStrictEqual(L.stateFor({ manual: false, savedMs: 200, engineMs: 300, refusedMs: 1880 }), { manual: false, ms: 300, refusedMs: 1880 });
  assert.deepStrictEqual(L.stateFor({ manual: true, savedMs: 2300, engineMs: 2300, refusedMs: null }), { manual: true, ms: 2300, refusedMs: null });
  assert.match(L.statusText({ manual: false, ms: 0, refusedMs: 1880 }), /1\.9 seconds late/);
  assert.match(L.statusText({ manual: false, ms: 0, refusedMs: -1500 }), /1\.5 seconds early/);
  assert.strictEqual(L.statusText({ manual: false, ms: 300, refusedMs: null }), '');
  assert.strictEqual(L.notice({ manual: true, ms: 2300, refusedMs: null }), null);
  assert.match(L.notice({ manual: false, ms: 0, refusedMs: 1880 }).message, /1\.9 seconds late/);
  assert.strictEqual(L.clampManual('9999'), 3000);
  assert.strictEqual(L.clampManual('x'), 0);
});

test('the session log says when the limit is passed and when it is over, not every step', () => {
  assert.match(Log.latencyRefusedLine({ measuredMs: 1880, from: null, ms: 200 }), /measured \+1880 ms, past the 1000 ms limit, not used; staying at \+200 ms/);
  assert.strictEqual(Log.latencyRefusedLine({ measuredMs: 1890, from: 1880, ms: 200 }), '');
  assert.match(Log.latencyRefusedLine({ measuredMs: null, from: 1880, ms: 200 }), /no longer past the limit/);
});

test('the control is in the JTCAT window and wired to main', () => {
  const html = read('renderer/jtcat-popout.html');
  const options = html.slice(html.indexOf('id="jp-options-pop"'), html.indexOf('>Contacts</div>'));
  for (const id of ['jp-latency-row', 'jp-latency-mode', 'jp-latency-ms', 'jp-latency-use', 'jp-latency-status']) assert.ok(options.includes(`id="${id}"`), id);
  assert.ok(html.indexOf('lib/jtcat-latency.js') < html.indexOf('src="jtcat-popout.js"') && html.includes('lib/jtcat-latency.js'));
  const main = read('main.js');
  assert.ok(main.includes("ipcMain.handle('jtcat-latency-get'"));
  assert.ok(main.includes("webContents.send('jtcat-latency-state', jtcatLatencyState())"));
  assert.ok(main.includes("ft8Engine.on('audio-latency-refused'"));
});
