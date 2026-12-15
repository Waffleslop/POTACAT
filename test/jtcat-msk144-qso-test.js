#!/usr/bin/env node
'use strict';
// #685 phase 3: the MSK144 auto-sequence profile in lib/jtcat-state-machine.js.
// WSJT-X model QSO (standard and Sh), RRR as the roger, the NA VHF contest
// "R GRID" form, log-on-73 points, the try cap of 20, "Tx until 73 is
// received" (at most ten), nothing transmitted with TX off, and FT8 unchanged.
//
// Run: node test/jtcat-msk144-qso-test.js

const sm = require('../lib/jtcat-state-machine');

let pass = 0;
let fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; return; }
  fail++;
  console.log('  FAIL ' + msg);
}
function eq(a, b, msg) {
  ok(JSON.stringify(a) === JSON.stringify(b), `${msg} (expected ${JSON.stringify(b)}, got ${JSON.stringify(a)})`);
}

const d = (text, opts) => Object.assign({ text, df: 1500, db: 0, dt: 0, slot: 'even', tPing: 3.2, frames: 1, sh: false }, opts || {});

// A small station: the engine, the tx-start dispatch main.js runs
// (jtcatNoteTxSent: stamp _txSentMsg, ask txLogsQso) and the QSO's onDone.
function station(q, opts) {
  const o = opts || {};
  const engine = {
    _txEnabled: o.txOff ? false : true, _txActive: false, _txSlot: 'odd', _msg: q.txMsg || '', _lastTxPeriodKey: '',
    setTxMessage(m) { this._msg = m; }, setTxSlot() {}, setRxFreq() {}, setTxFreq() {},
  };
  const st = { q, engine, sent: [], logs: 0, period: 0 };
  const onDone = () => { if (!q._logged) { q._logged = true; st.logs++; } };
  st.tx = () => {
    st.period++;
    if (!engine._txEnabled || !engine._msg) return null;
    const msg = engine._msg;
    engine._lastTxPeriodKey = 'P' + st.period;
    if (q.txMsg === msg) q._txSentMsg = msg;
    if (sm.txLogsQso(q, msg)) onDone();
    st.sent.push(msg);
    return msg;
  };
  st.rx = (results) => {
    st.period++;
    sm.advanceJtcatQso(q, results || [], (m) => engine.setTxMessage(m), onDone, { engine, log: o.log || (() => {}) });
  };
  return st;
}

function cqQso(prof) {
  return { mode: 'cq', phase: 'cq', call: null, grid: null, txMsg: 'CQ K1ABC FN42', cqMsg: 'CQ K1ABC FN42',
    report: null, sentReport: null, myCall: 'K1ABC', myGrid: 'FN42', txRetries: 0, msk144: sm.msk144Profile(prof) };
}
function replyQso(prof) {
  return { mode: 'reply', phase: 'reply', call: 'K1ABC', grid: 'FN42', txMsg: 'K1ABC W9XYZ EN37',
    report: null, sentReport: null, myCall: 'W9XYZ', myGrid: 'EN37', txRetries: 0, msk144: sm.msk144Profile(prof) };
}
const SIX = { mode: 'MSK144', band: '6m' };
const TWO_SH = { mode: 'MSK144', band: '2m', sh: true };

// --- profile ---
eq(sm.msk144Profile({ mode: 'FT8', band: '6m' }), null, 'FT8 has no MSK144 profile');
eq(sm.msk144Profile(SIX), { band: '6m', sh: false, txUntil73: false, maxTries: 20 }, 'MSK144 defaults: Sh off, Tx until 73 off, cap 20');
eq(sm.msk144Profile({ mode: 'MSK144', band: '6m', sh: true }).sh, false, 'Sh is not offered on 6 m');
eq(sm.msk144Profile({ mode: 'MSK144', band: '4m', sh: true }).sh, false, 'Sh is not offered on 4 m');
eq(sm.msk144Profile(TWO_SH).sh, true, 'Sh on 2 m when the operator turns it on');
eq(sm.msk144Profile({ mode: 'msk144', band: '70cm', sh: true, txUntil73: true }).txUntil73, true, 'Tx until 73 when turned on');

// --- reports ---
eq(sm.msk144Report(-15), '-08', 'received SNR clamped to -8');
eq(sm.msk144Report(30), '+24', 'received SNR clamped to +24');
eq(sm.msk144Report(5), '+05', 'in-range report as FT8');
eq([-10, -2, 1, 2, 5, 8, 11, 12, 15, 20].map(sm.snapShReport),
  ['-03', '-03', '+00', '+03', '+06', '+06', '+10', '+13', '+16', '+16'], 'Sh report snaps to -03 +00 +03 +06 +10 +13 +16');
eq(sm.shMessage('k1abc', 'w9xyz', 'RRR'), '<K1ABC W9XYZ> RRR', 'Sh message: <to from> payload');

// --- we CQ, standard (WSJT-X model QSO) ---
{
  const st = station(cqQso(SIX));
  const q = st.q;
  st.tx();
  st.rx([d('K1ABC W9XYZ EN37', { db: 2 })]);
  eq([q.phase, q.txMsg, q.call, q.grid], ['cq-report', 'W9XYZ K1ABC +02', 'W9XYZ', 'EN37'], 'CQ: their grid -> our report');
  st.tx();
  st.rx([]);
  eq(q.phase, 'cq-report', 'CQ: no ping, no advance');
  st.tx();
  // One ping of their R-report, a late ping of their grid in the same batch.
  st.rx([d('K1ABC W9XYZ EN37', { late: true }), d('K1ABC W9XYZ R+03')]);
  eq([q.phase, q.txMsg, q.report], ['cq-rr73', 'W9XYZ K1ABC RRR', '+03'], 'CQ: their R-report -> RRR (not RR73)');
  eq(st.logs, 0, 'CQ: not logged before the RRR goes out');
  st.tx();
  eq(st.logs, 1, 'CQ: logged when the RRR goes out');
  st.rx([]);
  eq([q.phase, q.txMsg, st.engine._txEnabled], ['cq-rr73', 'W9XYZ K1ABC RRR', true], 'CQ: RRR repeats until their 73');
  st.tx();
  st.rx([d('K1ABC W9XYZ 73')]);
  eq([q.phase, q.txMsg], ['cq-rr73', 'W9XYZ K1ABC 73'], 'CQ: their 73 -> one courtesy 73');
  st.tx();
  st.rx([]);
  eq([q.phase, st.engine._txEnabled, st.logs], ['done', false, 1], 'CQ: done after the 73, logged once');
  eq(st.sent, ['CQ K1ABC FN42', 'W9XYZ K1ABC +02', 'W9XYZ K1ABC +02', 'W9XYZ K1ABC RRR', 'W9XYZ K1ABC RRR', 'W9XYZ K1ABC 73'], 'CQ: what went out');
}

// --- we answer, standard ---
{
  const st = station(replyQso(SIX));
  const q = st.q;
  st.tx();
  st.rx([d('W9XYZ K1ABC +02', { db: 3 })]);
  eq([q.phase, q.txMsg, q.report, q.sentReport], ['r+report', 'K1ABC W9XYZ R+03', '+02', '+03'], 'reply: their report -> our R-report');
  st.tx();
  st.rx([d('W9XYZ K1ABC +02')]);
  eq(q.phase, 'r+report', 'reply: their report again, keep sending R-report');
  st.tx();
  st.rx([d('W9XYZ K1ABC RRR')]);
  eq([q.phase, q.txMsg, st.logs], ['73', 'K1ABC W9XYZ 73', 1], 'reply: their RRR -> log + our 73');
  st.tx();
  st.rx([]);
  eq([q.phase, st.engine._txEnabled, st.logs], ['done', false, 1], 'reply: one 73 by default, then done');
  eq(st.sent.filter((m) => /73$/.test(m)).length, 1, 'reply: exactly one 73 sent');
}

// --- we answer, Sh on 2 m ---
{
  const st = station(replyQso(TWO_SH));
  const q = st.q;
  st.tx();
  st.rx([d('W9XYZ K1ABC +02', { db: 2 })]);
  eq([q.txMsg, q.sentReport], ['<K1ABC W9XYZ> R+03', '+03'], 'Sh reply: R-report as Sh, snapped (+2 -> +03)');
  st.tx();
  st.rx([d('<W9XYZ K1ABC> RRR', { sh: true })]);
  eq([q.phase, q.txMsg, st.logs], ['73', '<K1ABC W9XYZ> 73', 1], 'Sh reply: their Sh RRR -> log + Sh 73');
  st.tx();
  st.rx([]);
  eq([q.phase, st.logs], ['done', 1], 'Sh reply: done, logged once');
}

// --- we CQ, Sh on 2 m ---
{
  const st = station(cqQso(TWO_SH));
  const q = st.q;
  st.tx();
  st.rx([d('K1ABC W9XYZ EN37', { db: 1 })]);
  eq(q.txMsg, 'W9XYZ K1ABC +01', 'Sh CQ: the report leg stays standard (no snap)');
  st.tx();
  st.rx([d('<K1ABC W9XYZ> R+03', { sh: true })]);
  eq([q.phase, q.txMsg, q.report], ['cq-rr73', '<W9XYZ K1ABC> RRR', '+03'], 'Sh CQ: their Sh R-report -> Sh RRR');
  st.tx();
  eq(st.logs, 1, 'Sh CQ: the Sh RRR going out logs');
  st.rx([d('<K1ABC W9XYZ> 73', { sh: true })]);
  eq(q.txMsg, '<W9XYZ K1ABC> 73', 'Sh CQ: their Sh 73 -> Sh courtesy 73');
  st.tx();
  st.rx([]);
  eq([q.phase, st.logs], ['done', 1], 'Sh CQ: done, logged once');
}

// --- compressed reply to our CQ (a report straight away) ---
{
  const st = station(cqQso(TWO_SH));
  const q = st.q;
  st.tx();
  st.rx([d('K1ABC W9XYZ -05', { db: 7 })]);
  eq([q.phase, q.txMsg, q.report, q.sentReport], ['cq-r-report', '<W9XYZ K1ABC> R+06', '-05', '+06'], 'compressed: Sh R-report, snapped');
  st.tx();
  eq(st.logs, 0, 'compressed: R-report going out does not log');
  st.rx([d('<K1ABC W9XYZ> RRR')]);
  eq([q.phase, q.txMsg, st.logs], ['cq-rr73', '<W9XYZ K1ABC> 73', 1], 'compressed: their RRR logs, Sh 73 next');
}

// --- NA VHF contest form and RR73 ---
{
  const st = station(replyQso(SIX));
  const q = st.q;
  st.tx();
  st.rx([d('W9XYZ K1ABC R FN42')]);
  eq([q.phase, q.txMsg, q._mskContest], ['73', 'K1ABC W9XYZ RRR', true], 'contest: their "R FN42" -> RRR');
  eq(sm.canCloseoutQso(q), false, 'contest: RRR leg is not a Skip closeout');
  st.tx();
  eq(st.logs, 1, 'contest: the RRR going out logs (grids only, no report)');
  st.rx([d('W9XYZ K1ABC 73')]);
  eq(q.txMsg, 'K1ABC W9XYZ 73', 'contest: their 73 -> our 73');
  st.tx();
  st.rx([]);
  eq([q.phase, st.logs], ['done', 1], 'contest: done, logged once');
}
{
  const st = station(cqQso(SIX));
  const q = st.q;
  st.tx();
  st.rx([d('K1ABC W9XYZ EN37')]);
  st.tx();
  st.rx([d('K1ABC W9XYZ R EN37')]);
  eq(q.txMsg, 'W9XYZ K1ABC RRR', 'contest, CQ side: their "R GRID" -> RRR');
}
{
  const st = station(replyQso(SIX));
  const q = st.q;
  st.tx();
  st.rx([d('W9XYZ K1ABC +02')]);
  st.tx();
  st.rx([d('W9XYZ K1ABC RR73')]);
  eq([q.phase, q.txMsg, st.logs, q._got73], ['73', 'K1ABC W9XYZ 73', 1, true], 'their RR73 accepted: log + 73');
}

// --- log-on-73 points ---
{
  const base = { mode: 'reply', phase: 'r+report', call: 'K1ABC', myCall: 'W9XYZ', report: '+02', sentReport: '+03', msk144: sm.msk144Profile(TWO_SH) };
  ok(sm.txLogsQso(base, 'K1ABC W9XYZ RRR'), 'sending RRR logs');
  ok(sm.txLogsQso(base, 'K1ABC W9XYZ 73'), 'sending 73 logs');
  ok(sm.txLogsQso(base, '<K1ABC W9XYZ> RRR'), 'sending Sh RRR logs like RRR');
  ok(sm.txLogsQso(base, '<K1ABC W9XYZ> 73'), 'sending Sh 73 logs like 73');
  ok(!sm.txLogsQso(base, '<K1ABC W9XYZ> R+03'), 'sending Sh R-report does not log');
  ok(!sm.txLogsQso(base, 'K1ABC W9XYZ R+03'), 'sending R-report does not log');
  ok(!sm.txLogsQso(Object.assign({}, base, { _logged: true }), 'K1ABC W9XYZ RRR'), 'never twice');
  ok(!sm.txLogsQso(Object.assign({}, base, { report: null, sentReport: null }), 'K1ABC W9XYZ RRR'), 'no exchange, no log');
  // A QSO that breaks before any 73 is never logged.
  const st = station(replyQso(SIX));
  st.tx();
  st.rx([d('W9XYZ K1ABC +02')]);
  for (let i = 0; i < 5; i++) { st.tx(); st.rx([]); }
  eq(st.logs, 0, 'broken at the R-report: not logged');
  // Their 73 straight after our R-report (they missed nothing we need): logs on receipt.
  st.tx();
  st.rx([d('W9XYZ K1ABC 73')]);
  eq([st.logs, st.q.txMsg], [1, 'K1ABC W9XYZ 73'], 'their 73 received: logs, courtesy 73');
  st.tx();
  eq(st.logs, 1, 'our 73 after their 73: still one log');
}

// --- try cap of 20 ---
{
  const msk = { msk144: sm.msk144Profile(SIX) };
  eq(sm.tryCaps(msk, { maxCq: 15, maxQso: 12 }), { maxCq: 20, maxQso: 20 }, 'MSK144 cap is 20 per phase');
  eq(sm.tryCaps({}, { maxCq: 15, maxQso: 12 }), { maxCq: 15, maxQso: 12 }, 'FT8 caps unchanged');
  const caps = sm.tryCaps(msk, { maxCq: 15, maxQso: 5 });
  let r = { retries: 0, action: 'continue' };
  let n = 0;
  while (r.action === 'continue' && n < 50) {
    r = sm.decideRetryOutcome({ phase: 'r+report', txRetries: r.retries, maxCq: caps.maxCq, maxQso: caps.maxQso, runMode: false, closeoutEligible: true });
    n++;
  }
  eq([n, r.action, r.unconfirmed], [20, 'abort', true], 'decideRetryOutcome gives up on the 20th try');
  eq(sm.giveUpMessage({ kind: 'unconfirmed', call: 'K1ABC', max: 20, roger: sm.rogerWord(msk) }),
    'Not logged: K1ABC never sent RRR. Press Send 73 to log it.', 'unconfirmed notice names RRR in MSK144');
  eq(sm.giveUpMessage({ kind: 'unconfirmed', call: 'K1ABC', max: 5 }),
    'Not logged: K1ABC never sent RR73. Press Send 73 to log it.', 'FT8 notice unchanged');
  // Our repeating RRR is bounded by the same cap inside the state machine.
  const st = station(cqQso(SIX));
  st.tx();
  st.rx([d('K1ABC W9XYZ EN37')]);
  st.tx();
  st.rx([d('K1ABC W9XYZ R+03')]);
  for (let i = 0; i < 40 && st.q.phase !== 'done'; i++) { st.tx(); st.rx([d('K1ABC W9XYZ R+03')]); }
  eq([st.sent.filter((m) => m === 'W9XYZ K1ABC RRR').length, st.q.phase, st.engine._txEnabled, st.logs], [20, 'done', false, 1],
    'RRR sent at most 20 times without their 73, then TX stops (logged once)');
  const cap5 = station(cqQso({ mode: 'MSK144', band: '6m', maxTries: 5 }));
  cap5.tx(); cap5.rx([d('K1ABC W9XYZ EN37')]); cap5.tx(); cap5.rx([d('K1ABC W9XYZ R+03')]);
  for (let i = 0; i < 40 && cap5.q.phase !== 'done'; i++) { cap5.tx(); cap5.rx([]); }
  eq(cap5.sent.filter((m) => /RRR$/.test(m)).length, 5, 'profile maxTries bounds the RRR leg');
}

// --- Tx until 73 is received ---
function untilRun(txUntil73, their73At) {
  const st = station(replyQso({ mode: 'MSK144', band: '6m', txUntil73 }));
  st.tx();
  st.rx([d('W9XYZ K1ABC +02')]);
  st.tx();
  st.rx([d('W9XYZ K1ABC RRR')]); // a roger, not a 73
  for (let i = 0; i < 40 && st.q.phase !== 'done'; i++) {
    st.tx();
    const n73 = st.sent.filter((m) => m === 'K1ABC W9XYZ 73').length;
    st.rx(their73At && n73 === their73At ? [d('W9XYZ K1ABC 73')] : []);
  }
  return st;
}
{
  const off = untilRun(false, 0);
  eq([off.sent.filter((m) => /73$/.test(m)).length, off.q.phase], [1, 'done'], 'Tx until 73 off: one 73');
  const ten = untilRun(true, 0);
  eq([ten.sent.filter((m) => /73$/.test(m)).length, ten.q.phase, ten.engine._txEnabled, ten.logs], [10, 'done', false, 1],
    'Tx until 73: stops after ten 73s with no 73 heard, logged once');
  const three = untilRun(true, 3);
  eq([three.sent.filter((m) => /73$/.test(m)).length, three.q.phase], [3, 'done'], 'Tx until 73: stops when their 73 is heard');
  // Their 73 already in hand: nothing to wait for.
  const st = station(replyQso({ mode: 'MSK144', band: '6m', txUntil73: true }));
  st.tx(); st.rx([d('W9XYZ K1ABC +02')]); st.tx(); st.rx([d('W9XYZ K1ABC 73')]);
  for (let i = 0; i < 10 && st.q.phase !== 'done'; i++) { st.tx(); st.rx([]); }
  eq(st.sent.filter((m) => /73$/.test(m)).length, 1, 'Tx until 73: their 73 already heard, one 73');
  // TX turned off mid-loop: the leg closes, nothing more goes out.
  const mid = station(replyQso({ mode: 'MSK144', band: '6m', txUntil73: true }));
  mid.tx(); mid.rx([d('W9XYZ K1ABC +02')]); mid.tx(); mid.rx([d('W9XYZ K1ABC RRR')]);
  mid.tx(); mid.rx([]); mid.tx(); mid.rx([]);
  mid.engine._txEnabled = false;
  const before = mid.sent.length;
  for (let i = 0; i < 10; i++) { mid.tx(); mid.rx([]); }
  eq([mid.sent.length, mid.q.phase, mid.engine._txEnabled], [before, 'done', false], 'Tx until 73: TX off ends it');
  // Sh: the repeated 73 is the Sh one.
  const sh = station(replyQso({ mode: 'MSK144', band: '2m', sh: true, txUntil73: true }));
  sh.tx(); sh.rx([d('W9XYZ K1ABC +02')]); sh.tx(); sh.rx([d('<W9XYZ K1ABC> RRR')]);
  for (let i = 0; i < 40 && sh.q.phase !== 'done'; i++) { sh.tx(); sh.rx([]); }
  eq(sh.sent.filter((m) => m === '<K1ABC W9XYZ> 73').length, 10, 'Tx until 73 with Sh: ten Sh 73s');
}

// --- nothing transmits with TX off ---
{
  for (const mk of [() => cqQso(TWO_SH), () => replyQso({ mode: 'MSK144', band: '2m', sh: true, txUntil73: true })]) {
    const st = station(mk(), { txOff: true });
    const q = st.q;
    const feed = q.mode === 'cq'
      ? [[d('K1ABC W9XYZ EN37')], [d('<K1ABC W9XYZ> R+03')], [], [], [d('<K1ABC W9XYZ> 73')], [], [], [], [], [], []]
      : [[d('W9XYZ K1ABC +02')], [d('<W9XYZ K1ABC> RRR')], [], [], [], [], [], [], [], []];
    for (const r of feed) { st.tx(); st.rx(r); }
    eq([st.sent.length, st.engine._txEnabled], [0, false], `TX off (${q.mode}): nothing transmitted, TX never turned on`);
    eq(q.phase, 'done', `TX off (${q.mode}): the repeating legs close instead of waiting`);
  }
}

// --- Skip / Send 73 in MSK144 uses the profile's 73 ---
{
  const q = { mode: 'reply', phase: 'r+report', call: 'K1ABC', myCall: 'W9XYZ', report: '+02', sentReport: '+03', msk144: sm.msk144Profile(TWO_SH) };
  let tx = null;
  ok(sm.sendFinal73(q, (m) => { tx = m; }), 'Send 73 eligible at r+report');
  eq([tx, q.phase], ['<K1ABC W9XYZ> 73', '73'], 'Send 73 with Sh: the Sh 73');
}

// --- FT8 unchanged ---
{
  const q = { mode: 'reply', phase: 'r+report', call: 'K1ABC', myCall: 'W9XYZ', report: '+02', sentReport: '+03', txMsg: 'K1ABC W9XYZ R+03' };
  let tx = null;
  let logs = 0;
  sm.advanceJtcatQso(q, [d('W9XYZ K1ABC RRR')], (m) => { tx = m; }, () => { logs++; }, { engine: { _txEnabled: true } });
  eq([q.phase, tx, logs], ['73', 'K1ABC W9XYZ 73', 1], 'FT8 reply: RRR -> 73 as before');
  const c = { mode: 'cq', phase: 'cq-report', call: 'W9XYZ', myCall: 'K1ABC', report: null, sentReport: '-05', txMsg: 'W9XYZ K1ABC -05' };
  sm.advanceJtcatQso(c, [d('K1ABC W9XYZ R-07')], (m) => { tx = m; }, () => {}, { engine: { _txEnabled: true } });
  eq([c.phase, tx], ['cq-rr73', 'W9XYZ K1ABC RR73'], 'FT8 CQ: R-report -> RR73 as before');
  eq(sm.rogerWord(c), 'RR73', 'FT8 roger word is RR73');
}

console.log(`jtcat-msk144-qso-test: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
