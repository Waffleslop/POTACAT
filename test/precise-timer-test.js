'use strict';
// lib/precise-timer.js: Morse elements leave on time even where the system
// timer is 15.6 ms coarse (Windows, measured 2026-12-29), and always in order.
// Run: node test/precise-timer-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const { performance } = require('perf_hooks');
const { createPreciseTimers, setPreciseTimeout, clearPreciseTimeout } = require('../lib/precise-timer');
const { IambicKeyer } = require('../lib/keyer');
const { CwKeyPlayout } = require('../lib/cw-key-playout');

let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e)); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A PC whose setTimeout only wakes on a 15.6 ms grid; a look takes 0.2 ms.
function coarsePc(coarseTickMs = 17) {
  const GRID = 15.625;
  let now = 3.1, seq = 0;
  const jobs = new Map();
  const add = (at, fn) => { const id = ++seq; jobs.set(id, { at, id, fn }); return id; };
  const del = (id) => { jobs.delete(id); };
  const wake = (ms) => (Math.floor((now + ms) / GRID) + 1) * GRID;
  const timers = createPreciseTimers({
    now: () => now, coarseTickMs,
    setTimeout: (fn, ms) => add(wake(ms), fn), clearTimeout: del,
    setImmediate: (fn) => add(now + 0.2, fn), clearImmediate: del,
  });
  return {
    timers, now: () => now, stall: (ms) => { now += ms; },
    plain: (fn, ms) => add(wake(ms), fn),
    step() {
      let n = null;
      for (const j of jobs.values()) if (!n || j.at < n.at || (j.at === n.at && j.id < n.id)) n = j;
      if (!n) return false;
      jobs.delete(n.id); now = Math.max(now, n.at); n.fn();
      return true;
    },
    run() { let i = 0; while (this.step()) assert.ok(++i < 100000, 'never idle'); },
  };
}

(async () => {
  console.log('precise timers');

  await test('on a PC with a 15.6 ms timer every wait ends within 0.5 ms of its time, never early', () => {
    for (let ms = 0; ms <= 200; ms += 7) {
      const pc = coarsePc(); const t0 = pc.now(); let at = null;
      pc.timers.set(() => { at = pc.now(); }, ms);
      pc.run();
      assert.ok(at - t0 >= ms && at - t0 < ms + 0.5, `${ms} ms took ${at - t0}`);
    }
  });

  await test('the keyer on that PC: 20 WPM dots and spaces are 60 ms (plain setTimeout there is over 5 ms out)', () => {
    const worst = (make) => {
      const pc = coarsePc(); const k = new IambicKeyer(make(pc)); k._startSafety = () => {};
      const edges = []; k.setWpm(20); k.on('key', () => edges.push(pc.now()));
      k.paddleDit(true);
      while (edges.length < 21) pc.step();
      k.stop();
      return Math.max(...edges.slice(1, 21).map((t, i) => Math.abs(t - edges[i] - 60)));
    };
    assert.ok(worst((pc) => ({ setTimer: pc.timers.set, clearTimer: pc.timers.clear })) < 0.5);
    assert.ok(worst((pc) => ({ setTimer: pc.plain, clearTimer: () => {} })) > 5, 'the model shows the fault');
  });

  await test('after a stall, edges fire in order: a key-up never goes out before its key-down', () => {
    for (const ask of [[['down', 10], ['up', 70], ['down', 130], ['up', 190]], [['up', 190], ['down', 130], ['up', 70], ['down', 10]]]) {
      const pc = coarsePc(); const out = [];
      for (const [what, ms] of ask) pc.timers.set(() => out.push(what), ms);
      pc.stall(500); pc.run();
      assert.deepStrictEqual(out, ['down', 'up', 'down', 'up']);
    }
  });

  await test('equal times fire in the order asked; a cancelled one never fires', () => {
    const pc = coarsePc(); const out = [];
    pc.timers.set(() => out.push(1), 30);
    const h = pc.timers.set(() => out.push('cancelled'), 20);
    pc.timers.set(() => out.push(2), 30);
    pc.timers.clear(h); pc.timers.clear(h); pc.timers.clear(null);
    pc.run();
    assert.deepStrictEqual(out, [1, 2]);
    assert.strictEqual(pc.timers.pending, 0);
  });

  await test('a callback may cancel what is due with it, or ask for more', () => {
    const pc = coarsePc(); const out = []; let b;
    pc.timers.set(() => { out.push('a'); pc.timers.clear(b); pc.timers.set(() => out.push('c'), 5); }, 10);
    b = pc.timers.set(() => out.push('b'), 10);
    pc.stall(50); pc.run();
    assert.deepStrictEqual(out, ['a', 'c']);
  });

  await test('a callback that throws does not hold back the key-ups behind it', () => {
    const pc = coarsePc(); const out = [];
    pc.timers.set(() => { throw new Error('port went away'); }, 10);
    pc.timers.set(() => out.push('up'), 20);
    assert.throws(() => pc.run(), /port went away/);
    pc.run();
    assert.deepStrictEqual(out, ['up']);
  });

  await test('waiting sleeps: no watching until the last tick', () => {
    let looks = 0, slept = 0;
    const t = createPreciseTimers({ now: () => 0, coarseTickMs: 17, setTimeout: (_f, ms) => { slept = ms; return 1; }, clearTimeout() {}, setImmediate: () => { looks++; return 1; }, clearImmediate() {} });
    t.set(() => {}, 1000);
    assert.strictEqual(slept, 983); assert.strictEqual(looks, 0);
  });

  await test('for real on this computer: 20 waits of 5 to 60 ms are never early and the middle one is under 3 ms late', async () => {
    const late = [];
    for (let i = 0; i < 20; i++) {
      const ms = 5 + (i % 5) * 13; const t0 = performance.now();
      await new Promise((r) => setPreciseTimeout(r, ms));
      late.push(performance.now() - t0 - ms);
    }
    late.sort((a, b) => a - b);
    assert.ok(late[0] >= 0, 'early: ' + late[0]);
    assert.ok(late[10] < 3, late.map((x) => x.toFixed(1)).join(' '));
  });

  await test('for real: cancel works, and other timers run while an edge is watched', async () => {
    let fired = false, ticks = 0;
    clearPreciseTimeout(setPreciseTimeout(() => { fired = true; }, 10));
    const iv = setInterval(() => ticks++, 1);
    await new Promise((r) => setPreciseTimeout(r, 100));
    clearInterval(iv);
    assert.strictEqual(fired, false);
    assert.ok(ticks >= 2, `${ticks} ticks`);
  });

  await test('the paddle playout keys its edges precisely; its stuck-key limit stays an ordinary timer', async () => {
    const at = [];
    const p = new CwKeyPlayout({ output: () => at.push(performance.now()), bufferMs: 30 });
    for (let i = 0; i < 5; i++) p.push({ at: i * 48, down: true, ms: 24 }); // 50 WPM dots
    await sleep(400); p.stop();
    assert.strictEqual(at.length, 10);
    const off = at.slice(1).map((t, i) => Math.abs(t - at[i] - 24)).sort((a, b) => a - b);
    assert.ok(off[4] < 3, off.map((x) => x.toFixed(1)).join(' '));
    const src = readSrc(path.join(__dirname, '../lib/cw-key-playout.js'));
    assert.ok(/this\._maxDownTimer = this\._setTimer\(/.test(src));
  });

  await test('CW text on the key port: every edge is set and cancelled with the precise timer, the safeties are not', () => {
    const main = readSrc(path.join(__dirname, '../main.js'));
    assert.strictEqual((main.match(/_cwDtrSendTimers\.push\(setPreciseTimeout\(/g) || []).length, 2);
    assert.ok(!/_cwDtrSendTimers\.push\(setTimeout\(/.test(main));
    assert.strictEqual((main.match(/of _cwDtrSendTimers\) clearPreciseTimeout\(/g) || []).length, 2);
    assert.ok(!/of _cwDtrSendTimers\) clearTimeout\(/.test(main), 'clearTimeout does not cancel a precise timer');
    assert.ok(/_cwStuckKeyWatchdog = setTimeout\(/.test(main) && /_cwDtrEndTimer = setTimeout\(/.test(main));
  });

  console.log(`\nprecise timers: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
