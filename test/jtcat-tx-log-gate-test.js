#!/usr/bin/env node
'use strict';
// #1218: the QSO our RR73 logs is saved only after that RR73's audio has
// been handed to its route; the renderer route's lateness is measured from
// the tx-start dispatch; a save that blocks main past 250 ms is logged.
// Run: node test/jtcat-tx-log-gate-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const G = require('../lib/jtcat-tx-log-gate');

let passed = 0, failed = 0;
const pending = [];
function test(name, fn) {
  pending.push(async () => {
    try { await fn(); passed++; console.log('  ok  ' + name); }
    catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.message || e)); }
  });
}

// A fake clock with timers, for the gate's fallback and the stall probe.
function fakeClock() {
  let t = 0, seq = 0;
  const timers = new Map();
  const add = (fn, ms, every) => { const id = ++seq; timers.set(id, { at: t + ms, fn, every }); return id; };
  return {
    now: () => t,
    setTimeout: (fn, ms) => add(fn, ms || 0, 0),
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => add(fn, ms, ms),
    clearInterval: (id) => timers.delete(id),
    // Run timers due up to t+ms, in time order.
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let next = null;
        for (const [id, x] of timers) if (x.at <= end && (!next || x.at < next[1].at)) next = [id, x];
        if (!next) break;
        const [id, x] = next;
        t = Math.max(t, x.at);
        if (x.every) x.at += x.every; else timers.delete(id);
        x.fn();
      }
      t = end;
    },
    // Main busy for ms: time passes, no timer runs.
    block(ms) { t += ms; },
  };
}
const tick = () => new Promise((r) => setImmediate(r));

// ---------------------------------------------------------------------------
test('a held log does not run until the audio route releases it', async () => {
  const c = fakeClock();
  const ran = [];
  const gate = G.createTxLogGate({ setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, defer: (fn) => c.setTimeout(fn, 0) });
  gate.hold(() => { ran.push('log'); });
  c.advance(150);
  assert.deepStrictEqual(ran, [], 'nothing before the hand-off');
  assert.strictEqual(gate.pending(), 1);
  assert.strictEqual(gate.release('renderer route'), 1);
  assert.deepStrictEqual(ran, [], 'not inside the hand-off itself: the next turn');
  c.advance(0);
  assert.deepStrictEqual(ran, ['log']);
  assert.strictEqual(gate.pending(), 0);
});

test('a route that never releases (a refused slot) still logs, on the fallback', async () => {
  const c = fakeClock();
  const ran = [];
  const gate = G.createTxLogGate({ setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, defer: (fn) => fn(), fallbackMs: 1000 });
  gate.hold(() => { ran.push('log'); });
  c.advance(999);
  assert.deepStrictEqual(ran, []);
  c.advance(1);
  assert.deepStrictEqual(ran, ['log'], 'never lost');
});

test('a release cancels the fallback; nothing runs twice; an empty release is harmless', async () => {
  const c = fakeClock();
  const ran = [];
  const gate = G.createTxLogGate({ setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, defer: (fn) => fn() });
  assert.strictEqual(gate.release('direct route'), 0, 'no log held on an ordinary over');
  gate.hold(() => ran.push('a'));
  gate.hold(() => ran.push('b')); // both surfaces' QSOs on one over
  gate.release('direct route');
  c.advance(5000);
  gate.release('again');
  assert.deepStrictEqual(ran, ['a', 'b']);
});

test('a log that throws or rejects is reported, and the others still run', async () => {
  const errs = [];
  const ran = [];
  const gate = G.createTxLogGate({ defer: (fn) => fn(), onError: (e) => errs.push(e.message) });
  gate.hold(() => { throw new Error('boom'); });
  gate.hold(() => Promise.reject(new Error('no')));
  gate.hold(() => { ran.push('ok'); });
  gate.release('x');
  await tick();
  assert.deepStrictEqual(ran, ['ok']);
  assert.deepStrictEqual(errs.sort(), ['boom', 'no']);
});

test('measureMainStall: a save that blocks main 3300 ms is measured as about 3300 ms', async () => {
  const c = fakeClock();
  const p = G.measureMainStall(() => {
    c.block(3300); // the synchronous part of the save
    return new Promise((r) => { c.setTimeout(() => r('saved'), 40); });
  }, { now: c.now, setInterval: c.setInterval, clearInterval: c.clearInterval, tickMs: 50 });
  c.advance(200);
  const m = await p;
  assert.strictEqual(m.result, 'saved');
  assert.ok(m.worstStallMs >= 3250 && m.worstStallMs <= 3300, 'stall ' + m.worstStallMs);
  assert.ok(m.totalMs >= 3340, 'total ' + m.totalMs);
  const line = G.stallLogLine('W1BBB', m);
  assert.ok(/^\[JTCAT\] Logging W1BBB blocked the main process for 3\d{3} ms \(the save took \d+ ms\)/.test(line), line);
});

test('measureMainStall: a block in a later step of the save is counted too', async () => {
  const c = fakeClock();
  const p = G.measureMainStall(() => new Promise((r) => {
    c.setTimeout(() => { c.block(900); r(); }, 120);
  }), { now: c.now, setInterval: c.setInterval, clearInterval: c.clearInterval, tickMs: 50 });
  c.advance(1200);
  const m = await p;
  assert.ok(m.worstStallMs >= 850, 'stall ' + m.worstStallMs);
});

test('measureMainStall: a quick save is not logged; an error is returned, not thrown', async () => {
  const c = fakeClock();
  const p = G.measureMainStall(() => new Promise((r) => c.setTimeout(r, 30)),
    { now: c.now, setInterval: c.setInterval, clearInterval: c.clearInterval });
  c.advance(100);
  const m = await p;
  assert.ok(m.worstStallMs < G.STALL_LOG_MS);
  assert.strictEqual(G.stallLogLine('W1BBB', m), null);
  assert.strictEqual(G.stallLogLine('W1BBB', { worstStallMs: 250, totalMs: 300 }), null, 'the limit is more than 250 ms');
  assert.ok(G.stallLogLine('W1BBB', { worstStallMs: 251, totalMs: 300 }));
  const e = await G.measureMainStall(() => { throw new Error('bad'); }, { now: c.now, setInterval: c.setInterval, clearInterval: c.clearInterval });
  assert.strictEqual(e.error.message, 'bad');
  const r = await G.measureMainStall(() => Promise.reject(new Error('rej')), { now: c.now, setInterval: c.setInterval, clearInterval: c.clearInterval });
  assert.strictEqual(r.error.message, 'rej');
});

// ---------------------------------------------------------------------------
// main.js wiring
// ---------------------------------------------------------------------------
const main = readSrc(path.join(__dirname, '..', 'main.js'));
function fnSrc(sig) {
  const i = main.indexOf(sig);
  assert.ok(i >= 0, sig + ' exists');
  const j = main.indexOf('\n}\n', i);
  return main.slice(i, j + 2);
}

test('main.js: the tx-start note holds the log in the gate, never runs it before PTT', () => {
  const nt = fnSrc('function jtcatNoteTxSent(');
  assert.ok(/_jtcatTxLogGate\.hold\(/.test(nt), 'held');
  assert.ok(!/\bdone\(\)\.catch\(/.test(nt), 'not run on the spot');
  assert.ok(/JtcatTxLogGate\.measureMainStall\(done\)/.test(nt), 'measured');
  assert.ok(/JtcatTxLogGate\.stallLogLine\(/.test(nt), 'a long block goes in the session log');
});

test('main.js: single-slice tx-start stamps the dispatch and releases after each route', () => {
  const i = main.indexOf("  ft8Engine.on('tx-start', (data) => {");
  assert.ok(i > 0);
  const j = main.indexOf("ft8Engine.on('tx-end'", i);
  const h = main.slice(i, j);
  const stamp = h.indexOf('const txDispatchAt = Date.now();');
  assert.ok(stamp > 0 && stamp < h.indexOf("radioOwner === 'mercury'"), 'stamped first, before every guard');
  assert.ok(h.indexOf('jtcatNoteTxSent(') < h.indexOf('handleRemotePtt(true'), 'the note (and its hold) is before PTT, as before');
  // The renderer route: the payload carries dispatch + 200 ms, and the log is released after the send.
  const send = h.indexOf("win.webContents.send('jtcat-tx-audio', jtcatRendererTxPayload(data, ft8Engine, txDispatchAt + JTCAT_RENDERER_TX_DELAY_MS));");
  assert.ok(send > 0, 'renderer payload is due at dispatch + 200 ms');
  const rel = h.indexOf("_jtcatTxLogGate.release('renderer route');", send);
  assert.ok(rel > send, 'released after the hand-off');
  assert.ok(/\}, JTCAT_RENDERER_TX_DELAY_MS\);\s*return;\s*\}\s*\/\/[^\n]*\n[^\n]*\n\s*_jtcatTxLogGate\.release\('direct route'\);\s*\}\);\s*$/.test(h),
    'every direct route releases after its dispatch block');
});

test('main.js: multi-slice tx-start does the same', () => {
  const i = main.indexOf("      engine.on('tx-start', (data) => {");
  assert.ok(i > 0);
  const h = main.slice(i, main.indexOf("engine.on('tx-end'", i));
  assert.ok(/const txDispatchAt = Date\.now\(\);/.test(h.slice(0, 200)), 'stamped first');
  const send = h.indexOf("jtcatRendererTxPayload(data, engine, txDispatchAt + JTCAT_RENDERER_TX_DELAY_MS)");
  assert.ok(send > 0);
  assert.ok(h.indexOf("_jtcatTxLogGate.release('renderer route');", send) > send);
});

test('main.js: the payload stamps sentAt from the due time; the SmartSDR fallback keeps now', () => {
  const p = fnSrc('function jtcatRendererTxPayload(');
  assert.ok(/sentAt: dueAt \|\| Date\.now\(\),/.test(p));
  assert.ok(/const JTCAT_RENDERER_TX_DELAY_MS = 200;/.test(main));
  assert.ok(/jtcatRendererTxPayload\(data, ft8Engine\)\);\s*\n\s*\}\s*\n\s*\}\);/.test(main), 'fallback send unchanged');
  assert.strictEqual((main.match(/\}, 200\);\s*\n\s*\}\s*\n/g) || []).filter((m) => /jtcat-tx-audio/.test(m)).length, 0);
});

(async () => {
  for (const t of pending) await t();
  console.log(`\nJTCAT TX log gate (#1218): ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
