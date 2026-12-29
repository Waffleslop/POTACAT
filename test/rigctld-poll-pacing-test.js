#!/usr/bin/env node
'use strict';
// #1285: rigctld answers one command at a time, in order. The poll timer sent
// the next poll whether or not the last was answered, so a radio slower than
// the timer (an FT-847 through Hamlib) built a queue inside rigctld and a spot
// click's tune waited 15-20 s behind it. The poll now waits for the last
// answer (lib/poll-pacing.js); a lost answer waits REPLY_WAIT_MS at most.
// Run: node test/rigctld-poll-pacing-test.js
const assert = require('assert');
const { EventEmitter } = require('events');
const { RigController } = require('../lib/rig-controller');
const { RigctldCodec } = require('../lib/codecs/rigctld-codec');
const { pollPaceDecision, REPLY_WAIT_MS, MAX_WAIT_MS } = require('../lib/poll-pacing');

let passed = 0, failed = 0;
const { setPreciseTimeout } = require('../lib/precise-timer'); // the fake radio's 5 ms must be 5 ms, not a Windows timer tick
const sleep = (ms) => new Promise((r) => setPreciseTimeout(r, ms));
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e)); }
}

// What rigctld answers to each command a poll or tune sends.
function answerFor(line) {
  const c = line.trim();
  if (c === 'f') return '14074000\n';
  if (c === 'm') return 'USB\n2400\n';
  if (c === 't') return '0\n';
  if (c === 'v') return 'VFOA\n';
  if (c === 's') return '0\nVFOA\n';
  if (c === 'l STRENGTH') return '-20\n';
  if (c.startsWith('+\\power2mW')) return 'power2mW: 1.0\nPower mW: 100000\nRPRT 0\n';
  if (/^[FMTSVLU] /.test(c)) return 'RPRT 0\n'; // setters
  return 'RPRT -11\n'; // every other read: not on this backend (latched off)
}

/**
 * A fake rigctld in front of a radio that takes `perCmdMs` per command, one
 * at a time, in order. `drop(line, n, writtenAtMs)` true = that command is never answered.
 */
function fakeRig({ perCmdMs, drop = () => false, pollIntervalMs = 100 }) {
  const model = { brand: 'Hamlib', protocol: 'rigctld', caps: { nb: true, vfo: true, txpower: true }, cw: {}, pollIntervalMs,
    tune: { modeBeforeFreq: true, modeAfterFreq: false, freqAfterMode: false } };
  const transport = new EventEmitter();
  transport.connect = () => {};
  transport.disconnect = () => {};
  const queue = []; // commands rigctld holds, not yet answered
  const log = []; // { line, at, queuedAhead }
  const answered = []; // { line, at }
  let busy = false, n = 0;
  const t0 = Date.now();
  function next() {
    if (busy || !queue.length) return;
    busy = true;
    const { line, at } = queue[0];
    setPreciseTimeout(() => {
      queue.shift();
      busy = false;
      if (!drop(line, n++, at)) {
        answered.push({ line: line.trim(), at: Date.now() - t0 });
        transport.emit('data', Buffer.from(answerFor(line)));
      }
      next();
    }, perCmdMs);
  }
  const write = (line) => {
    log.push({ line: line.trim(), at: Date.now() - t0, queuedAhead: queue.length });
    queue.push({ line, at: Date.now() - t0 });
    next();
  };
  transport.write = write;
  const codec = new RigctldCodec(model, write);
  const r = new RigController(model, transport, codec);
  const logs = [];
  r.on('log', (m) => logs.push(m));
  r.connected = true;
  return { r, codec, log, answered, queue, logs, t0 };
}

const polls = (log) => log.filter((w) => w.line === 'f');

(async () => {
  console.log('rigctld poll pacing (#1285)');

  await test('decision: nothing unanswered sends; unanswered and recent waits; silent past the wait times out', () => {
    assert.strictEqual(pollPaceDecision({ now: 1000, unanswered: 0 }), 'send');
    assert.strictEqual(pollPaceDecision({ now: 1000, unanswered: 3, lastWriteMs: 900, oldestWriteMs: 900 }), 'wait');
    // A reply still arriving keeps it waiting though the write is old.
    assert.strictEqual(pollPaceDecision({ now: 5000, unanswered: 2, lastWriteMs: 1000, oldestWriteMs: 1000, lastReplyMs: 4500 }), 'wait');
    assert.strictEqual(pollPaceDecision({ now: 1000 + REPLY_WAIT_MS, unanswered: 1, lastWriteMs: 1000, oldestWriteMs: 1000, lastReplyMs: 0 }), 'timeout');
    // However busy the link looks, one command never holds the poll past MAX_WAIT_MS.
    assert.strictEqual(pollPaceDecision({ now: 1000 + MAX_WAIT_MS, unanswered: 1, lastWriteMs: 1000 + MAX_WAIT_MS - 10, oldestWriteMs: 1000, lastReplyMs: 1000 + MAX_WAIT_MS - 10 }), 'timeout');
  });

  await test('codec: a command sent before an answered one counts as answered (rigctld answers in order)', () => {
    const writes = [];
    const codec = new RigctldCodec({ brand: 'Hamlib', protocol: 'rigctld', caps: {} }, (l) => writes.push(l));
    codec._power2mwUnsupported = true; // no power-scale probe after the frequency reply
    codec.getFrequency(); codec.getMode(); codec.getPtt();
    assert.strictEqual(codec.unansweredWrites().count, 3);
    codec.onData(Buffer.from('14074000\n'));
    assert.strictEqual(codec.unansweredWrites().count, 2);
    // A mode the parser cannot read (digits: C4FM) clears nothing itself, but
    // the PTT answer behind it proves it was answered.
    codec.onData(Buffer.from('C4FM\n0\n'));
    assert.strictEqual(codec.unansweredWrites().count, 0);
    // A raw set prints nothing when it works: it never holds the poll.
    codec._write('w PC050;\n');
    assert.strictEqual(codec.unansweredWrites().count, 0);
  });

  await test('no second poll is sent while one is unanswered (slow radio)', async () => {
    const { r, log } = fakeRig({ perCmdMs: 60 });
    r._startPolling();
    await sleep(2500);
    r._stopPolling();
    const p = polls(log);
    assert.ok(p.length >= 3, `polled ${p.length} times`);
    for (const w of p) assert.strictEqual(w.queuedAhead, 0, `poll at ${w.at} ms went out with ${w.queuedAhead} command(s) still unanswered`);
  });

  await test('a slow radio does not build a queue: polls follow the radio, not the 100 ms timer', async () => {
    const { r, log, queue } = fakeRig({ perCmdMs: 150 });
    r._startPolling();
    await sleep(3000);
    r._stopPolling();
    const p = polls(log);
    const maxAhead = Math.max(...log.map((w) => w.queuedAhead));
    // One poll is about 5 commands (f m t v s l STRENGTH + the 5th-cycle reads):
    // the queue never holds more than one poll's worth.
    assert.ok(maxAhead <= 12, `rigctld held ${maxAhead} commands at once`);
    assert.ok(p.length < 12, `${p.length} polls in 3 s against a radio needing ~0.9 s each (the timer alone would send 30)`);
    assert.ok(queue.length <= 12, `${queue.length} commands still queued at the end`);
  });

  await test('a tune goes out promptly while polling is slow', async () => {
    const { r, log, answered, t0 } = fakeRig({ perCmdMs: 150 });
    r._startPolling();
    await sleep(2500); // past the first 5th-cycle burst; unsupported reads latched off
    const clickAt = Date.now() - t0;
    const before = answered.length;
    r.tune(7074000, 'USB', {});
    const tuneWrite = () => log.find((w) => w.line === 'F 7074000');
    await sleep(150); // the tune sends M at once, F 100 ms later
    assert.ok(tuneWrite(), 'the tune was written at once');
    assert.ok(tuneWrite().queuedAhead <= 8, `the tune waited behind ${tuneWrite().queuedAhead} commands`);
    // The radio carries out the frequency set within about one poll.
    let doneAt = null;
    for (let i = 0; i < 40 && doneAt == null; i++) {
      await sleep(50);
      const a = answered.slice(before).find((x) => x.line === 'F 7074000');
      if (a) doneAt = a.at;
    }
    r._stopPolling();
    for (const t of r._pendingTimers) clearTimeout(t);
    assert.ok(doneAt != null, 'the radio never answered the frequency set');
    const tookMs = doneAt - clickAt;
    assert.ok(tookMs < 1800, `the tune reached the radio ${tookMs} ms after the click`);
  });

  await test('fast radio: polls every timer tick as before', async () => {
    const { r, log } = fakeRig({ perCmdMs: 2 });
    r._startPolling();
    await sleep(1050);
    r._stopPolling();
    const n = polls(log).length;
    assert.ok(n >= 8, `only ${n} polls in 1 s at a 100 ms timer`);
  });

  await test('one lost reply in a poll does not hold the next: the answers behind it prove it passed', async () => {
    const { r, log } = fakeRig({ perCmdMs: 5, drop: (line, n) => n === 0 && line.trim() === 'f' });
    r._startPolling();
    await sleep(1050);
    r._stopPolling();
    assert.ok(polls(log).length >= 9, `only ${polls(log).length} polls in 1 s after one lost reply`);
  });

  await test('a lost answer times out and polling resumes', async () => {
    // The radio answers nothing to the first poll, then everything at once.
    let firstAt = null;
    const { r, log, logs } = fakeRig({ perCmdMs: 5, drop: (line, n, at) => { if (firstAt == null) firstAt = at; return at - firstAt < 50; } });
    r._startPolling();
    await sleep(REPLY_WAIT_MS - 300);
    assert.strictEqual(polls(log).length, 1, 'a second poll went out while the first was unanswered');
    await sleep(900);
    const p = polls(log);
    assert.ok(p.length >= 2, 'polling never resumed after the lost answer');
    const gap = p[1].at - p[0].at;
    assert.ok(gap >= REPLY_WAIT_MS && gap < REPLY_WAIT_MS + 400, `resumed after ${gap} ms`);
    await sleep(1000);
    r._stopPolling();
    const all = polls(log);
    const lastSecond = all.filter((w) => w.at >= all[all.length - 1].at - 1000);
    assert.ok(lastSecond.length >= 8, `polling did not return to the timer pace (${lastSecond.length} polls in the last second)`);
    assert.ok(logs.some((m) => /no answer to \d+ command\(s\)/.test(m)), 'the timeout was not logged');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
