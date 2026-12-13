#!/usr/bin/env node
'use strict';
// #1243: send our RR73 (or 73) again when the other station repeats the
// message we closed the QSO on. Off by default (an automatic transmission),
// at most twice per QSO, never a second log.
//
// Run: node test/jtcat-rr73-resend-test.js

const path = require('path');
const { readSrc } = require('./_src');
const sm = require('../lib/jtcat-state-machine');
const R = require('../lib/jtcat-rr73-resend');
const Relog = require('../lib/jtcat-relog-guard');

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

function makeEngine() {
  return {
    _txEnabled: true, _txActive: false, _txSlot: 'odd', _lastTxMsg: null, _lastSlot: null,
    setTxMessage(m) { this._lastTxMsg = m; },
    setTxSlot(s) { this._lastSlot = s; if (s === 'even' || s === 'odd' || s === 'auto') this._txSlot = s; },
    setRxFreq() {}, setTxFreq() {}, tryImmediateTx() {}, txComplete() { this._txActive = false; },
  };
}
const d = (text, opts) => Object.assign({ text, df: 1500, db: -10, dt: 0, slot: 'even' }, opts || {});

function drive(q, results, engine, deps) {
  const out = { tx: null, done: 0 };
  sm.advanceJtcatQso(q, results, (m) => { out.tx = m; if (engine) engine.setTxMessage(m); }, () => { out.done++; },
    Object.assign({ engine, log: () => {} }, deps || {}));
  return out;
}

// A CQ QSO at the point their R-report arrives: we sent "W1ABC K3SBP -08".
function cqAtReport() {
  return { mode: 'cq', phase: 'cq-report', call: 'W1ABC', grid: 'FN42', txMsg: 'W1ABC K3SBP -08',
    report: null, sentReport: '-08', myCall: 'K3SBP', myGrid: 'FN20', txRetries: 0 };
}
// A hunted QSO: we answered W1ABC's CQ with a report (Skip Grid), they sent R-05.
function replyAtStart() {
  return { mode: 'reply', phase: 'reply', call: 'W1ABC', grid: 'FN42', txMsg: 'W1ABC K3SBP -08',
    report: null, sentReport: '-08', myCall: 'K3SBP', myGrid: 'FN20', txRetries: 0 };
}
const ON = { resendRr73: true };

console.log('=== the closing message is recorded ===');
{
  const eng = makeEngine();
  const q = cqAtReport();
  const r = drive(q, [d('K3SBP W1ABC R-05')], eng, ON);
  eq(q.phase, 'cq-rr73', 'their R-report moves the CQ side to cq-rr73');
  eq(r.tx, 'W1ABC K3SBP RR73', 'RR73 queued');
  eq(q._closeOn, 'R-05', 'the message we closed on is remembered');
  eq(r.done, 0, 'not logged here (logs when the RR73 goes out, #807)');
}
{
  const q = replyAtStart();
  drive(q, [d('K3SBP W1ABC R-05')], makeEngine(), ON);
  eq(q.phase, '73', 'hunting: their R-report moves to the courtesy RR73');
  eq(q.txMsg, 'W1ABC K3SBP RR73', 'hunting: RR73 queued');
  eq(q._closeOn, 'R-05', 'hunting: R-05 remembered');
}
{
  const q = replyAtStart();
  q.phase = 'r+report'; q.report = '-05'; q.txMsg = 'W1ABC K3SBP R-08';
  drive(q, [d('K3SBP W1ABC RR73')], makeEngine(), ON);
  eq(q.phase, '73', 'hunting: their RR73 moves to the courtesy 73');
  eq(q._closeOn, 'RR73', 'hunting: RR73 remembered');
}

console.log('=== CQ side: a repeat in the closing cycle resends RR73 (in the leg) ===');
{
  const eng = makeEngine();
  const q = cqAtReport();
  drive(q, [d('K3SBP W1ABC R-05')], eng, ON);
  q._logged = true;              // the RR73 going out logged it (main's jtcatNoteTxSent)
  q._txSentMsg = q.txMsg;        // the RR73 went out
  let r = drive(q, [d('K3SBP W1ABC R-05')], eng, ON);
  eq(q.phase, 'cq-rr73', 'their repeat keeps the courtesy leg open');
  eq(r.tx, 'W1ABC K3SBP RR73', 'RR73 queued again');
  eq(q._rr73Resends, 1, 'one resend counted');
  eq(q._txSentMsg, null, 'the leg waits for the resend to go out');
  eq(eng._txEnabled, true, 'TX stays on');
  eq(r.done, 0, 'a resend never logs');
  ok(!sm.txLogsQso(q, 'W1ABC K3SBP RR73'), 'the resent RR73 going out does not log again (q._logged)');

  q._txSentMsg = q.txMsg;
  r = drive(q, [d('K3SBP W1ABC R-05')], eng, ON);
  eq(q._rr73Resends, 2, 'second resend');
  eq(q.phase, 'cq-rr73', 'still open after the second repeat');

  q._txSentMsg = q.txMsg;
  r = drive(q, [d('K3SBP W1ABC R-05')], eng, ON);
  eq(q.phase, 'done', 'a third repeat closes the QSO: at most 2 resends');
  eq(r.tx, null, 'no third RR73');
  eq(eng._txEnabled, false, 'TX off at the close');
  eq(r.done, 0, 'still no log');
}

console.log('=== default off ===');
{
  const eng = makeEngine();
  const q = cqAtReport();
  drive(q, [d('K3SBP W1ABC R-05')], eng);
  q._txSentMsg = q.txMsg;
  const r = drive(q, [d('K3SBP W1ABC R-05')], eng); // no deps.resendRr73
  eq(q.phase, 'done', 'without the setting the QSO closes as before');
  eq(r.tx, null, 'without the setting nothing is sent again');
}

console.log('=== what does not trigger a resend ===');
{
  // A different message from them (e.g. their 73) is not a repeat.
  const eng = makeEngine();
  const q = cqAtReport();
  drive(q, [d('K3SBP W1ABC R-05')], eng, ON);
  q._txSentMsg = q.txMsg;
  drive(q, [d('K3SBP W1ABC 73')], eng, ON);
  eq(q.phase, 'done', 'their 73 after our RR73 closes the QSO');
}
{
  // Another report value is not the same message.
  const eng = makeEngine();
  const q = cqAtReport();
  drive(q, [d('K3SBP W1ABC R-05')], eng, ON);
  q._txSentMsg = q.txMsg;
  drive(q, [d('K3SBP W1ABC R-07')], eng, ON);
  eq(q.phase, 'done', 'a different R-report is not a repeat');
}
{
  // The RR73 never went out: the leg times out, nothing to repeat.
  const eng = makeEngine();
  const q = cqAtReport();
  drive(q, [d('K3SBP W1ABC R-05')], eng, ON);
  for (let i = 0; i <= sm.COURTESY_MAX_WAIT_CYCLES; i++) drive(q, [d('K3SBP W1ABC R-05')], eng, ON);
  eq(q.phase, 'done', 'a courtesy message that never went out closes without a resend');
  ok(!q._rr73Resends, 'no resend counted');
}
{
  // Operator turned TX off during the leg.
  const eng = makeEngine();
  const q = cqAtReport();
  drive(q, [d('K3SBP W1ABC R-05')], eng, ON);
  q._txSentMsg = q.txMsg;
  eng._txEnabled = false;
  drive(q, [d('K3SBP W1ABC R-05')], eng, ON);
  eq(q.phase, 'done', 'TX off: no resend');
}
{
  // Another station calls us in the same cycle and something answers callers: it wins.
  const eng = makeEngine();
  const q = cqAtReport();
  drive(q, [d('K3SBP W1ABC R-05')], eng, ON);
  q._txSentMsg = q.txMsg;
  drive(q, [d('K3SBP W1ABC R-05'), d('K3SBP N9XYZ EN52')], eng, { resendRr73: true, answersCallers: true });
  eq(q.phase, 'done', 'a new caller wins over a resend when callers are answered');
}
{
  // ... but with nothing answering callers, the resend goes ahead.
  const eng = makeEngine();
  const q = cqAtReport();
  drive(q, [d('K3SBP W1ABC R-05')], eng, ON);
  q._txSentMsg = q.txMsg;
  drive(q, [d('K3SBP W1ABC R-05'), d('K3SBP N9XYZ EN52')], eng, ON);
  eq(q.phase, 'cq-rr73', 'no caller-answering: the resend goes ahead');
}
{
  // Their repeated plain 73 needs nothing back.
  const q = replyAtStart();
  q.phase = 'r+report'; q.report = '-05'; q.txMsg = 'W1ABC K3SBP R-08';
  const eng = makeEngine();
  drive(q, [d('K3SBP W1ABC 73')], eng, ON);
  eq(q._closeOn, '73', 'their 73 is remembered');
  q._txSentMsg = q.txMsg;
  drive(q, [d('K3SBP W1ABC 73')], eng, ON);
  eq(q.phase, 'done', 'a repeated 73 does not trigger a resend');
}
{
  // Hound: no courtesy leg at all; Field Day: excluded.
  ok(!R.eligible({ hound: true, call: 'W1ABC', myCall: 'K3SBP', txMsg: 'W1ABC K3SBP RR73', _closeOn: 'R-05' }), 'hound never resends');
  ok(!R.eligible({ fd: true, call: 'W1ABC', myCall: 'K3SBP', txMsg: 'W1ABC K3SBP RR73', _closeOn: 'R-05' }), 'Field Day never resends');
  ok(!R.eligible({ call: 'W1ABC', myCall: 'K3SBP', txMsg: 'W1ABC K3SBP 73' }), "Skip's 73 (no closing message) never resends");
}

console.log('=== hunting: repeats after our RR73 and our 73 ===');
{
  const eng = makeEngine();
  const q = replyAtStart();
  drive(q, [d('K3SBP W1ABC R-05')], eng, ON);
  q._txSentMsg = q.txMsg;
  const r = drive(q, [d('K3SBP W1ABC R-05')], eng, ON);
  eq(q.phase, '73', 'hunting: their repeated R-report keeps the leg open');
  eq(r.tx, 'W1ABC K3SBP RR73', 'hunting: RR73 again');
}
{
  const eng = makeEngine();
  const q = replyAtStart();
  q.phase = 'r+report'; q.report = '-05'; q.txMsg = 'W1ABC K3SBP R-08';
  drive(q, [d('K3SBP W1ABC RR73')], eng, ON);
  q._logged = true;
  q._txSentMsg = q.txMsg;
  const r = drive(q, [d('K3SBP W1ABC RR73')], eng, ON);
  eq(r.tx, 'W1ABC K3SBP 73', 'hunting: their repeated RR73 gets our 73 again');
  eq(r.done, 0, 'and does not log again');
}

console.log('=== the watch after the close (main.js glue) ===');
function closedCq() {
  const eng = makeEngine();
  const q = cqAtReport();
  drive(q, [d('K3SBP W1ABC R-05')], eng, ON);
  q._logged = true;
  q._txSentMsg = q.txMsg;
  drive(q, [], eng, ON);
  return { q, eng };
}
{
  const { q, eng } = closedCq();
  eq(q.phase, 'done', 'closed with no repeat in the closing cycle');
  eq(q._closeSlot, 'odd', 'the slot the RR73 went out in is remembered');
  eq(eng._lastSlot, 'auto', 'the engine slot was released as before');
  eq(R.armWatch(q, { enabled: false }), null, 'setting off: no watch');
  const w = R.armWatch(q, { enabled: true, band: '20m', mode: 'FT8' });
  ok(!!w, 'setting on: watch armed');
  eq(w.slot, 'odd', 'watch carries the slot');
  eq(w.band, '20M', 'watch carries the band');
  const ctx = (o) => Object.assign({ results: [], current: null, enabled: true, autoSeq: true, band: '20M', mode: 'FT8' }, o || {});
  eq(R.watchStep(w, ctx()).action, 'wait', 'cycle 1: nothing heard, keep watching');
  const s = R.watchStep(w, ctx({ results: [d('K3SBP W1ABC R-05')] }));
  eq(s.action, 'resend', 'cycle 2: their repeat -> resend');
  R.reopen(q);
  eq(q.phase, 'cq-rr73', 'reopened on the CQ courtesy leg');
  eq(q._rr73Resends, 1, 'counted');
  eq(q._txSentMsg, null, 'waits for the resend to go out');
  ok(!sm.txLogsQso(q, q.txMsg), 'the reopened QSO does not log again');
  ok(R.resendLogLine(q, s.decode).indexOf('W1ABC repeated "R-05"') >= 0, 'session log says who repeated what');
  ok(/1 of 2/.test(R.resendLogLine(q, s.decode)), 'session log says which resend');
}
{
  const { q } = closedCq();
  const w = R.armWatch(q, { enabled: true, band: '20M', mode: 'FT8' });
  const ctx = (o) => Object.assign({ results: [], current: null, enabled: true, autoSeq: true, band: '20M', mode: 'FT8' }, o || {});
  const seen = [];
  for (let i = 0; i < R.WATCH_PERIODS; i++) seen.push(R.watchStep(w, ctx()).action);
  eq(seen, ['wait', 'wait', 'wait', 'expire'], `the watch ends after ${R.WATCH_PERIODS} decode cycles (their next 2 transmissions)`);
}
{
  const { q } = closedCq();
  const base = { results: [d('K3SBP W1ABC R-05')], current: null, enabled: true, autoSeq: true, band: '20M', mode: 'FT8' };
  const arm = () => R.armWatch(q, { enabled: true, band: '20M', mode: 'FT8' });
  eq(R.watchStep(arm(), Object.assign({}, base, { enabled: false })).action, 'cancel', 'setting turned off: cancel');
  eq(R.watchStep(arm(), Object.assign({}, base, { autoSeq: false })).action, 'cancel', 'auto-sequence off: cancel');
  eq(R.watchStep(arm(), Object.assign({}, base, { band: '40M' })).action, 'cancel', 'band changed: cancel');
  eq(R.watchStep(arm(), Object.assign({}, base, { mode: 'FT4' })).action, 'cancel', 'mode changed: cancel');
  const newQso = { mode: 'reply', phase: 'reply', call: 'N9XYZ' };
  eq(R.watchStep(arm(), Object.assign({}, base, { current: newQso })).action, 'cancel', 'a new QSO started: cancel');
  const cqShell = { mode: 'cq', phase: 'cq', call: null };
  eq(R.watchStep(arm(), Object.assign({}, base, { current: cqShell })).action, 'cancel', 'a CQ the operator started: cancel');
  eq(R.watchStep(arm(), Object.assign({}, base, { current: cqShell, runShellOk: true })).action, 'resend', "Run's own fresh CQ may be interrupted");
  const answered = { mode: 'cq', phase: 'cq-report', call: 'N9XYZ' };
  eq(R.watchStep(arm(), Object.assign({}, base, { current: answered, runShellOk: true })).action, 'cancel', 'Run already answering someone: cancel');
  const withCaller = Object.assign({}, base, { results: [d('K3SBP W1ABC R-05'), d('K3SBP N9XYZ -12')] });
  eq(R.watchStep(arm(), Object.assign({}, withCaller, { answersCallers: true })).action, 'cancel', 'a new caller wins when callers are answered');
  eq(R.watchStep(arm(), withCaller).action, 'resend', 'nobody answers callers: resend');
  eq(R.watchStep(arm(), Object.assign({}, base, { results: [d('N9XYZ K3SBP R-05')] })).action, 'wait', 'another station’s message is not their repeat');
  eq(R.watchStep(arm(), Object.assign({}, base, { results: [d('W1ABC K3SBP RR73')] })).action, 'wait', 'our own echoed RR73 is not their repeat');
  q._rr73Resends = R.MAX_RESENDS;
  eq(R.armWatch(q, { enabled: true }), null, 'no watch once both resends are used');
}

console.log('=== the re-log guard stays the backstop ===');
{
  const recent = new Map();
  const key = Relog.relogKey('W1ABC', '20m', 'FT8');
  Relog.noteLogged(recent, key, 1000);
  ok(Relog.checkRelog(recent, key, 1000 + 30000, Relog.cooldownMinutes(undefined)).skip,
    'a second auto-log of the same call, band and mode 30 s later is refused');
}

console.log('=== glue and UI (source) ===');
{
  const root = path.join(__dirname, '..');
  const main = readSrc(path.join(root, 'main.js'));
  ok(/function jtcatResendRr73On\(\) \{ return settings\.jtcatResendRr73 === true; \}/.test(main), 'the setting reads off unless saved true');
  ok(/deps\.resendRr73 = jtcatResendRr73On\(\) && !\(q && q\.call && jtcatRunWaitingOther\(q\.call\)\);/.test(main),
    'the state machine wrapper passes the setting, off while Run has another caller waiting');
  ok(/jtcatRr73WatchClear\(why\); \/\/ no RR73 resend after a Halt/.test(main), 'Halt clears the watch');
  ok((main.match(/else jtcatRr73WatchClear\('TX turned off'\)/g) || []).length === 2, 'TX off clears the watch (window and ECHOCAT)');
  ok(/jtcatRr73WatchClear\(newCall \?/.test(main), 'answering any station clears the watch');
  ok((main.match(/jtcatRr73WatchClear\('QSO cancelled'\)/g) || []).length === 2, 'cancel clears the watch (window and ECHOCAT)');
  ok(/jtcatRr73WatchClear\(\); \/\/ #1243: no RR73 resend without an engine/.test(main), 'stopping JTCAT clears the watch');
  ok((main.match(/jtcatRr73WatchOnDone\('popout'/g) || []).length === 2 && (main.match(/jtcatRr73WatchOnDone\('remote'/g) || []).length === 2,
    'both decode paths arm the watch for both surfaces');
  ok(/jtcatResendRr73: settings\.jtcatResendRr73 === true,/.test(main), 'ECHOCAT sees the setting (off unless true)');

  const html = readSrc(path.join(root, 'renderer', 'jtcat-popout.html'));
  ok(/<button id="jp-resend-rr73" class="jp-opt-row">/.test(html), 'Options row present and not active by default');
  ok(html.indexOf('Send RR73 again when the other station repeats its report') >= 0, 'Options row label');
  const js = readSrc(path.join(root, 'renderer', 'jtcat-popout.js'));
  ok(/resendRr73 = s\.jtcatResendRr73 === true;/.test(js), 'the window reads the setting as off unless true');
  ok(/saveSettings\(\{ jtcatResendRr73: resendRr73 \}\)/.test(js), 'the window saves the setting');
  const bridge = require('../lib/remote-bridge');
  eq(bridge.acceptPref('jtcatResendRr73', true), true, 'a remote JTCAT window and ECHOCAT may set it (jtcat-set-pref)');
}

console.log(`\nResults: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
