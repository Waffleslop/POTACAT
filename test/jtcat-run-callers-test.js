'use strict';
// Run answers the stations waiting on it (W5XY 2026-11-25: "after working a
// station I call CQ again instead of working the next person in line"; N8PFK
// kept calling while Run kept calling CQ).
//   lib/jtcat-run-callers.js  remembers who called us and picks who Run answers.
//   main.js                    feeds it every cycle while Run is on, and asks it
//                              before every re-armed CQ (rearmCq) and while the
//                              CQ is listening (jtcatRunCallersTick).
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');

const ROOT = path.join(__dirname, '..');
const vm = require('vm');
let passed = 0;
const failures = [];
const pending = [];
function test(name, fn) {
  pending.push(async () => {
    try { await fn(); passed++; console.log('  ok  ' + name); }
    catch (e) { failures.push(name); console.log('  FAIL ' + name + '\n       ' + String((e && e.message) || e).split('\n').join('\n       ')); }
  });
}

let R = null;
try { R = require('../lib/jtcat-run-callers'); } catch (e) { R = null; }
function lib() { assert.ok(R, 'lib/jtcat-run-callers.js exists'); return R; }
const SM = require('../lib/jtcat-state-machine');
const HuntFilters = require('../lib/jtcat-hunt-filters');

const ME = 'W5XY';
const FT8 = 15;
const T0 = 1_000_000;
const SCOPE = '20M|FT8';
const dec = (text, db, extra) => Object.assign({ text, db, df: 1200, slot: 'odd' }, extra || {});
const strongest = (list) => HuntFilters.rankCallers(list, { priority: 'strongest', myGrid: 'EM12' });

function queueWith(cycles) {
  const q = new (lib().RunCallerQueue)();
  for (const [t, results] of cycles) q.note(results, ME, t, SCOPE);
  return q;
}
function pickAt(q, nowMs, more) {
  return q.pick(Object.assign({ nowMs, windowMs: lib().windowMs(FT8), scope: SCOPE, rank: strongest }, more || {}));
}
// Start a CQ-side QSO from the picked caller the way main.js does.
function startFrom(entry) {
  const shell = { mode: 'cq', phase: 'cq', call: null, grid: null, txMsg: '', report: null, sentReport: null, myCall: ME, myGrid: 'EM12', txRetries: 0 };
  let msg = '';
  SM.advanceJtcatQso(shell, [lib().answerDecode(entry, ME)], (m) => { msg = m; }, () => {}, {});
  return { shell, msg };
}

test('several callers during a QSO: when it ends, the best is answered, not CQ', () => {
  const q = queueWith([
    [T0, [dec('W5XY N8PFK EM79', -14), dec('W5XY K1ABC FN42', -3), dec('K9XYZ W5XY -10', null)]],
    [T0 + 15000, [dec('W5XY N8PFK EM79', -12), dec('W5XY KD0AA EN34', -20)]],
  ]);
  const p = pickAt(q, T0 + 30000);
  assert.ok(p.best, 'somebody is waiting');
  assert.strictEqual(p.best.call, 'K1ABC', 'Who goes first: strongest');
  assert.strictEqual(p.ranked.length, 3);
  const { shell, msg } = startFrom(p.best);
  assert.strictEqual(shell.phase, 'cq-report');
  assert.strictEqual(shell.call, 'K1ABC');
  assert.strictEqual(msg, 'K1ABC W5XY -03');
});

test('a caller latest message wins: N8PFK re-heard keeps the newer level', () => {
  const q = queueWith([[T0, [dec('W5XY N8PFK EM79', -20)]], [T0 + 15000, [dec('W5XY N8PFK EM79', -8)]]]);
  const p = pickAt(q, T0 + 15000);
  assert.strictEqual(p.best.db, -8);
});

test('a caller who sent a report instead of a grid is answered with R+report', () => {
  const q = queueWith([[T0, [dec('W5XY N8PFK -12', -9)]]]);
  const p = pickAt(q, T0 + 15000);
  assert.strictEqual(p.best.kind, 'report');
  const { shell, msg } = startFrom(p.best);
  assert.strictEqual(shell.phase, 'cq-r-report');
  assert.strictEqual(shell.report, '-12');
  assert.strictEqual(msg, 'N8PFK W5XY R-09');
});

test('a caller still sending R+report (a QSO Run gave up on) gets a fresh report, not RR73', () => {
  const q = queueWith([[T0, [dec('W5XY N8PFK R-12', -11)]]]);
  const p = pickAt(q, T0 + 15000);
  assert.strictEqual(p.best.kind, 'rreport');
  const { shell, msg } = startFrom(p.best);
  assert.strictEqual(shell.phase, 'cq-report');
  assert.strictEqual(msg, 'N8PFK W5XY -11');
});

test('a hashed or two-call nonstandard caller is a caller', () => {
  assert.deepStrictEqual(lib().parseCaller('<W5XY> PJ4/K1ABC', ME), { call: 'PJ4/K1ABC', kind: 'bare', grid: '', report: '' });
  assert.strictEqual(lib().parseCaller('W5XY <N8PFK> EM79', ME).call, 'N8PFK');
});

test('RR73 / RRR / 73, CQs, our own echo and compound messages are not callers', () => {
  const P = lib().parseCaller;
  for (const t of ['W5XY N8PFK RR73', 'W5XY N8PFK RRR', 'W5XY N8PFK 73', 'CQ W5XY EM12', 'N8PFK W5XY -10',
    'K1ABC RR73; W5XY <N8PFK> -07', 'W5XYZ N8PFK EM79', 'W5XY K1ABC 2A EMA']) {
    assert.strictEqual(P(t, ME), null, t);
  }
});

test('a worked caller is skipped (and named for the log)', () => {
  const q = queueWith([[T0, [dec('W5XY N8PFK EM79', 0), dec('W5XY K1ABC FN42', -15)]]]);
  const p = pickAt(q, T0 + 15000, { isBlocked: (c) => (c === 'N8PFK' ? 'already worked on 20M FT8' : '') });
  assert.strictEqual(p.best.call, 'K1ABC');
  assert.deepStrictEqual(p.blocked, [{ call: 'N8PFK', why: 'already worked on 20M FT8' }]);
  assert.strictEqual(q.firstSkipNote('N8PFK'), true);
  assert.strictEqual(q.firstSkipNote('N8PFK'), false, 'logged once per Run, not every cycle');
});

test('the station just worked is never re-answered', () => {
  const q = queueWith([[T0, [dec('W5XY K1ABC FN42', 0), dec('W5XY N8PFK EM79', -15)]]]);
  const p = pickAt(q, T0 + 15000, { exclude: ['K1ABC'] });
  assert.strictEqual(p.best.call, 'N8PFK');
  q.forget('N8PFK');
  assert.strictEqual(pickAt(q, T0 + 15000, { exclude: ['K1ABC'] }).best, null);
});

test('nobody waiting gives CQ (no pick)', () => {
  const q = queueWith([[T0, [dec('CQ K1ABC FN42', 0), dec('K9XYZ N8PFK EM79', -3)]]]);
  assert.strictEqual(pickAt(q, T0 + 15000).best, null);
  assert.strictEqual(pickAt(new (lib().RunCallerQueue)(), T0).best, null);
});

test('a caller older than the window is dropped (4 periods: 60 s FT8, 30 s FT4)', () => {
  assert.strictEqual(lib().windowMs(15), 60000);
  assert.strictEqual(lib().windowMs(7.5), 30000);
  const q = queueWith([[T0, [dec('W5XY N8PFK EM79', -5)]]]);
  assert.ok(pickAt(q, T0 + 60000).best, 'still inside the window');
  assert.strictEqual(pickAt(q, T0 + 60001).best, null, 'past it');
  assert.strictEqual(q.waiting(T0 + 60001, 60000).length, 0, 'and forgotten');
});

test('a waiting station heard calling CQ, working someone else or signing off is dropped', () => {
  const q = queueWith([[T0, [dec('W5XY N8PFK EM79', -5), dec('W5XY K1ABC FN42', -5), dec('W5XY KD0AA EN34', -5)]]]);
  q.note([dec('CQ N8PFK EM79', -5, { call: 'N8PFK' }), dec('K9XYZ K1ABC -07', -5), dec('W5XY KD0AA 73', -5)], ME, T0 + 15000, SCOPE);
  assert.strictEqual(pickAt(q, T0 + 15000).best, null);
});

test('the TX slot lock applies; another band or mode is not answered; no signal floor', () => {
  const q = queueWith([[T0, [dec('W5XY N8PFK EM79', -26), dec('W5XY K1ABC FN42', -5, { slot: 'even' })]]]);
  q.note([dec('W5XY KD0AA EN34', 0)], ME, T0, '40M|FT8');
  const p = pickAt(q, T0 + 15000, { slotOk: (s) => s !== 'even', passesFloor: () => false });
  assert.strictEqual(p.best.call, 'N8PFK', 'a -26 dB caller is answered; the lib has no floor');
  assert.strictEqual(p.ranked.length, 1);
});

test('a QSO Run gave up on may be answered once more, a finished one never', () => {
  const q = new (lib().RunCallerQueue)();
  const k = 'N8PFK|20M|FT8';
  assert.strictEqual(q.mayRetry(k), false, 'never tried');
  q.noteAbandoned(k);
  assert.strictEqual(q.mayRetry(k), true, 'one more try while they keep calling');
  q.noteAbandoned(k);
  assert.strictEqual(q.mayRetry(k), false, 'given up twice: no more');
  q.noteAbandoned('K1ABC|20M|FT8');
  q.noteCompleted('K1ABC|20M|FT8');
  assert.strictEqual(q.mayRetry('K1ABC|20M|FT8'), false);
});

test('the CAT log line names the caller and why', () => {
  const line = lib().answerLogLine({ call: 'N8PFK', db: -12 }, { afterQso: true, more: 1 });
  assert.strictEqual(line, '[JTCAT] Run: answering N8PFK (-12 dB), who called during the last QSO; 1 more waiting');
});

test('Field Day: the CQ side is unchanged (state machine ladder, no queue)', () => {
  const shell = { mode: 'cq', phase: 'cq', fd: true, myExch: '2A EMA', call: null, txMsg: '', myCall: ME, myGrid: 'EM12', txRetries: 0 };
  let msg = '';
  SM.advanceJtcatQso(shell, [dec('W5XY K1ABC 6A WI', -5)], (m) => { msg = m; }, () => {}, {});
  assert.strictEqual(shell.phase, 'cq-rr73');
  assert.strictEqual(msg, 'K1ABC W5XY R 2A EMA');
  assert.strictEqual(lib().parseCaller('W5XY K1ABC 6A WI', ME), null, 'an FD exchange is not queued');
});

test('an AP-only decode is never remembered', () => {
  const q = queueWith([[T0, [dec('W5XY N8PFK EM79', -24, { ap: true }), dec('W5XY K1ABC FN42', -24, { ap: 'a2' })]]]);
  assert.strictEqual(q.waiting(T0, 60000).length, 0);
  assert.strictEqual(pickAt(q, T0).best, null);
});

test('after a QSO only a caller heard twice, or in the last T/R cycle, is answered', () => {
  const q = new (lib().RunCallerQueue)();
  q.note([dec('W5XY K1ABC FN42', -3)], ME, T0, SCOPE, 60000);              // once, then nothing
  q.note([dec('W5XY N8PFK EM79', -15)], ME, T0, SCOPE, 60000);
  q.note([], ME, T0 + 15000, SCOPE, 60000);
  q.note([dec('W5XY N8PFK EM79', -15)], ME, T0 + 30000, SCOPE, 60000);    // N8PFK twice
  q.note([], ME, T0 + 45000, SCOPE, 60000);
  const p = pickAt(q, T0 + 45000, { confirmedOnly: true });
  assert.strictEqual(p.best.call, 'N8PFK', 'the one-off K1ABC decode 45 s ago is not answered, though stronger');
  const q2 = new (lib().RunCallerQueue)();
  q2.note([dec('W5XY K1ABC FN42', -3)], ME, T0, SCOPE, 60000);
  assert.strictEqual(pickAt(q2, T0, { confirmedOnly: true }).best.call, 'K1ABC', 'heard in the cycle in hand');
  q2.note([], ME, T0 + 15000, SCOPE, 60000);
  assert.strictEqual(pickAt(q2, T0 + 15000, { confirmedOnly: true }).best.call, 'K1ABC', 'their latest period, one cycle back');
  q2.note([], ME, T0 + 30000, SCOPE, 60000);
  assert.strictEqual(pickAt(q2, T0 + 30000, { confirmedOnly: true }).best, null, 'older and heard once: not answered');
  assert.strictEqual(pickAt(q2, T0 + 30000).best.call, 'K1ABC', 'still in the window without the rule');
});

// --- main.js wiring --------------------------------------------------------
const main = readSrc(path.join(ROOT, 'main.js'));
function fnBody(name) {
  const i = main.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name + ' exists');
  return main.slice(i, main.indexOf('\n}\n', i));
}

test('rearmCq answers a waiting caller before it builds a CQ', () => {
  const b = fnBody('rearmCq');
  const a = b.indexOf('jtcatRunAnswerWaiting(owner');
  assert.ok(a > 0 && a < b.indexOf('jtcatBuildCqQso('), 'asks the queue first');
});

test('Run serves callers only with "Answer stations that call me" on, auto-seq on, not Field Day, not Hound', () => {
  const b = fnBody('jtcatRunServesCallers');
  for (const s of ['jtcatFullAutoCq', 'settings.jtcatAnswerCallers !== false', '_autoSeqEnabled()', '!jtcatFdContext()', '!settings.jtcatHoundMode']) {
    assert.ok(b.includes(s), s);
  }
});

test('a session deadline check has its place above the answer in rearmCq', () => {
  const b = fnBody('rearmCq');
  const note = b.indexOf('belongs ABOVE');
  assert.ok(note > b.indexOf('jtcatFullAutoCqOwner !== owner') && note < b.indexOf('jtcatRunAnswerWaiting('));
});

test('the answer keeps the dupe policy, slot lock, ranking, SWR latch and Hold TX; no signal floor', () => {
  const b = fnBody('jtcatRunAnswerWaiting');
  assert.ok(!/JtcatSnrFloor|passesFloor/.test(b), "Hunt's signal floor is not Run's");
  for (const s of ['jtcatRunCallerBlocked(', 'confirmedOnly: true', '_jtcatQsoClock.note(best.call', 'JtcatTxSlot.workableUnderLock(', 'HuntFilters.rankCallers(', '_swrTripped', 'jtcatReplySlot(', 'JtcatRunCallers.answerLogLine(']) {
    assert.ok(b.includes(s), s);
  }
  assert.ok(!/setTxFreq\(/.test(b), 'Run keeps its TX frequency');
  const w = fnBody('jtcatRunCallerBlocked');
  for (const s of ['HuntFilters.isIgnored(', 'jtcatLogReviews.holds(', 'jtcatWorkedInfo(', 'jtcatRunCallers.mayRetry(']) assert.ok(w.includes(s), s);
});

test('both decode paths feed the queue before the done blocks re-arm', () => {
  const single = main.indexOf('jtcatRunCallersTick(data.results || []);');
  assert.ok(single > 0);
  assert.ok(single < main.indexOf("rearmCq('popout');", single), 'single-engine path: before the done block');
  const multi = main.indexOf('if (engine === ft8Engine) jtcatRunCallersTick(data.results || []);');
  assert.ok(multi > 0 && multi < main.indexOf("rearmCq('popout');", multi), 'multi-slice path: before the done block');
});

test('the queue is cleared when Run starts and stops', () => {
  assert.ok(fnBody('startFullAutoCq').includes('jtcatRunCallers.clear()'));
  assert.ok(fnBody('stopFullAutoCq').includes('jtcatRunCallers.clear()'));
});

test('the state machine skips a cycle the queue already used', () => {
  assert.ok(/if \(q && q\._skipAdvanceOnce\) \{ q\._skipAdvanceOnce = false; return; \}/.test(fnBody('advanceJtcatQso')));
});

test('listed in scripts/run-tests.js', () => {
  assert.ok(readSrc(path.join(ROOT, 'scripts', 'run-tests.js')).includes("'test/jtcat-run-callers-test.js'"));
});

// --- main.js's own functions in a vm -----------------------------------------
// The decode handler's order (both paths; the source test above checks it):
// Run's tick, the done block (session mark, rearmCq), then the QSO machine and,
// when the phase did not move, the tries counter.
function fnSrc(sig) {
  const i = main.indexOf(sig);
  if (i < 0) return '';
  return main.slice(i, main.indexOf('\n}\n', i) + 3);
}
function harness(over) {
  const clock = { t: Date.UTC(2026, 10, 25, 18, 0, 0) };
  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(clock.t); }
    static now() { return clock.t; }
  }
  const catLog = [];
  const tx = [];
  const engine = {
    _mode: 'FT8', _txEnabled: false, _txActive: false, _lastTxPeriodKey: '', msg: '', slot: '',
    _cycleSec: () => 15,
    async setTxMessage(m) { this.msg = m; },
    tryImmediateTx() { if (this.msg) tx.push(this.msg); return true; },
    setTxSlot(s) { this.slot = s; }, setRxFreq() {},
  };
  const built = [];
  const ctx = {
    console: { log() {}, warn() {}, error() {} },
    Date: FakeDate, Map, Set, Promise, String, Number, Object, Array, JSON, Math, require,
    settings: Object.assign({ grid: 'EM12', ultracat: true }, over || {}),
    ft8Engine: engine, _currentFreqHz: 14074000, _swrTripped: false,
    freqToBand: (mhz) => (mhz >= 14 && mhz <= 14.35 ? '20m' : null),
    onAirCall: () => ME,
    sendCatLog: (l) => catLog.push(l),
    HuntFilters, JtcatTxSlot: require('../lib/jtcat-tx-slot'),
    _jtcatStateMachine: SM,
    JtcatRunCallers: R,
    jtcatRunCallers: R ? new R.RunCallerQueue() : null,
    _jtcatQsoClock: new (require('../lib/jtcat-qso-clock').JtcatQsoClock)(),
    jtcatIgnoreList: () => [],
    jtcatLogReviews: { holds: () => false },
    workedSet: new Set(),
    jtcatTxSlotLock: () => 'auto',
    remoteServer: null, jtcatPopoutWin: null, jtcatManager: null,
    popoutBroadcastQso() {}, remoteJtcatBroadcastQso() {},
    popoutJtcatOnDone: () => () => {}, remoteJtcatOnDone: () => () => {},
    jtcatPeriodUtc: (mode, ms) => String(ms),
    jtcatRunPauseAfter: () => 8, jtcatHopModeForDrainedRun: () => false, jtcatPauseRunCq() {},
    jtcatMaxQsoRetries: () => 5, JTCAT_MAX_CQ_RETRIES: 5, jtcatAutoSkipMin: () => 0,
    stopFullAutoCq() {}, jtcatChimeTxStopped() {},
    // the operator's TX off (#2220)
    txPushes: 0, jtcatHuntStatus: { txOn() {}, txOff() {} }, broadcastFullAutoCqState() {}, broadcastAutoCqState() {},
    wsprRunOwedAtuTune() {}, jtcatQsoEngine: () => engine, js8PopoutWin: null,
    jtcatTxStatePush() {}, js8HbEnabled: false, wsprBeaconArmed: () => false, _jtcatRr73Watch: {}, broadcastSpotTarget() {}, clearSpotTarget() {},
    // the session limit (#1068) is off here: Run may always start something new
    JtcatSessionLimit: { mayStartNew: () => true }, _jtcatSessionLimit: {}, jtcatSessionLimitStop() {},
    jtcatBuildCqQso: async () => { built.push('CQ'); engine._txEnabled = true; engine.msg = 'CQ W5XY EM12'; return { mode: 'cq', phase: 'cq', call: null, grid: null, txMsg: 'CQ W5XY EM12', report: null, sentReport: null, myCall: ME, myGrid: 'EM12', txRetries: 0 }; },
  };
  ctx.jtcatWorkedInfo = (call) => ({ blocking: ctx.workedSet.has(call) });
  vm.createContext(ctx);
  const fns = [
    'function jtcatSessionKey(', 'function jtcatSessionMark(', 'function jtcatSessionHas(', 'function jtcatIsWorkedCall(',
    'function jtcatCurrentBandMode(', 'function jtcatFdContext(', 'function jtcatReplySlot(', 'function _autoSeqEnabled(',
    'async function popoutJtcatSetTxMsg(', 'function advanceJtcatQso(', 'function processPopoutJtcatQso(',
    'function jtcatHandleRetryStall(', 'async function rearmCq(',
    'function jtcatRunServesCallers(', 'function jtcatRunCallerBlocked(', 'function jtcatRunCallersWindowMs(',
    'function jtcatRunCallersTick(', 'function jtcatRunAnswerWaiting(',
    // #1243: the advance wrapper passes the RR73-resend setting (off here).
    'function jtcatResendRr73On(', 'function jtcatResendYieldsToCallers(', 'async function jtcatResumeRunCq(',
  ].map(fnSrc).join('\n') + main.slice(main.indexOf('const jtcatTxHold = require('), main.indexOf('// The TX buttons (lib/jtcat-tx-state.js)')).replace('./lib/', '../lib/');
  const realNow = Date.now;
  Date.now = () => clock.t; // the lib takes this process's clock when it is made
  vm.runInContext(`var popoutJtcatQso = null, remoteJtcatQso = null, jtcatAutoCqMode = 'off';
var jtcatFullAutoCq = true, jtcatFullAutoCqOwner = 'popout', jtcatFullAutoCqModifier = '';
var jtcatHuntFallbackMode = '', jtcatSpotTarget = null;
var jtcatFullAutoCqUnanswered = 0, jtcatFullAutoCqPaused = false, jtcatFullAutoCqLastActivity = 0;
var jtcatAutoCqWorkedSession = new Set();
${fns}
this.cycle = async function (texts, periodKey) {
  const results = texts.map(([text, db]) => ({ text, db, df: 1500, slot: 'odd' }));
  jtcatTxHold.tick(results);
  if (typeof jtcatRunCallersTick === 'function') jtcatRunCallersTick(results);
  if (popoutJtcatQso && popoutJtcatQso.phase === 'done') {
    if (popoutJtcatQso.call) jtcatSessionMark(popoutJtcatQso.call);
    if (jtcatFullAutoCq && jtcatFullAutoCqOwner === 'popout') rearmCq('popout');
    else popoutJtcatQso = null;
  }
  if (popoutJtcatQso && popoutJtcatQso.phase !== 'done') {
    const phaseBefore = popoutJtcatQso.phase;
    processPopoutJtcatQso(results);
    if (popoutJtcatQso && popoutJtcatQso.phase === phaseBefore && popoutJtcatQso.phase !== 'done') {
      const qso = popoutJtcatQso;
      jtcatHandleRetryStall({ qso, mode: 'FT8', periodStartMs: periodKey, engine: ft8Engine, runMode: true, workableCount: 0,
        setTxMsg: popoutJtcatSetTxMsg, onDone: () => {}, clearQso: () => { popoutJtcatQso = null; } });
    } else if (popoutJtcatQso && popoutJtcatQso.phase !== phaseBefore) {
      popoutJtcatQso.txRetries = 0;
    }
  }
  await new Promise((r) => setImmediate(r));
};
this.setQso = (q) => { popoutJtcatQso = q; };
this.getQso = () => popoutJtcatQso;
this.hold = jtcatTxHold;`, ctx);
  Date.now = realNow;
  ctx.hold.guard(engine);
  ctx.setImmediate = setImmediate;
  return { ctx, engine, catLog, tx, built, clock };
}
// One QSO with K1ABC: their R-report, our RR73 on the air, done. N8PFK calls
// all along; in the cycle where the QSO is done he is sending R-12 (the shape
// the state machine would take straight to RR73 if it saw it twice).
async function workK1abcWhileN8pfkCalls(h) {
  const { ctx, engine, clock } = h;
  ctx.setQso({ mode: 'cq', phase: 'cq-report', call: 'K1ABC', grid: 'FN42', txMsg: 'K1ABC W5XY -05', report: null, sentReport: '-05', myCall: ME, myGrid: 'EM12', txRetries: 0 });
  engine._lastTxPeriodKey = 'P0';
  await ctx.cycle([['W5XY K1ABC R-07', -5], ['W5XY N8PFK EM79', -14]], 'P1');
  assert.strictEqual(ctx.getQso().phase, 'cq-rr73');
  ctx.getQso()._txSentMsg = ctx.getQso().txMsg; engine._lastTxPeriodKey = 'P2'; clock.t += 15000;
  await ctx.cycle([], 'P2');
  assert.strictEqual(ctx.getQso().phase, 'done');
  clock.t += 15000;
  await ctx.cycle([['W5XY N8PFK R-12', -12], ['W5XY K1ABC 73', -5]], 'P3');
}

test('vm: QSO done, N8PFK answered (not CQ), no double advance, no try burned, TIME_ON from the answer', async () => {
  const h = harness();
  await workK1abcWhileN8pfkCalls(h);
  const q = h.ctx.getQso();
  assert.deepStrictEqual(h.built, [], 'no CQ built');
  assert.strictEqual(q.call, 'N8PFK');
  assert.strictEqual(q.phase, 'cq-report', 'a fresh report; the same R-12 did not also advance it to RR73');
  assert.strictEqual(q.txRetries, 0, 'the tries cap is not burned by the cycle that started it');
  assert.deepStrictEqual(h.tx, ['N8PFK W5XY -12']);
  assert.ok(h.catLog.includes('[JTCAT] Run: answering N8PFK (-12 dB), who called during the last QSO'), h.catLog.join('\n'));
  const answeredAt = h.clock.t;
  assert.strictEqual(h.ctx._jtcatQsoClock.take('N8PFK', answeredAt + 120000), answeredAt, 'TIME_ON is when Run answered');
  h.engine._lastTxPeriodKey = 'P4'; h.clock.t += 15000;
  await h.ctx.cycle([], 'P4');
  assert.strictEqual(h.ctx.getQso().txRetries, 0, 'our own TX period is not a try');
  h.clock.t += 15000;
  await h.ctx.cycle([['W5XY N8PFK R-12', -12]], 'P5');
  assert.strictEqual(h.ctx.getQso().phase, 'cq-rr73', 'their R-report to our new report finishes it');
});

test('vm: "Answer stations that call me" off is the old Run: CQ after the QSO, first match while listening', async () => {
  const h = harness({ jtcatAnswerCallers: false });
  await workK1abcWhileN8pfkCalls(h);
  assert.deepStrictEqual(h.built, ['CQ'], 'Run calls CQ, as before');
  assert.strictEqual(h.catLog.filter((l) => /Run: answering/.test(l)).length, 0);
  assert.strictEqual(h.ctx.jtcatRunCallers.waiting(h.clock.t, 60000).length, 0, 'nothing remembered');
  h.ctx.setQso(await h.ctx.jtcatBuildCqQso());
  h.clock.t += 15000;
  await h.ctx.cycle([['W5XY KD0AA EN34', -20], ['W5XY N8PFK EM79', -2]], 'P4');
  assert.strictEqual(h.ctx.getQso().call, 'KD0AA', 'the state machine takes the first decode, as before');
  const on = harness();
  on.ctx.setQso(await on.ctx.jtcatBuildCqQso());
  await on.ctx.cycle([['W5XY KD0AA EN34', -20], ['W5XY N8PFK EM79', -2]], 'P4');
  assert.strictEqual(on.ctx.getQso().call, 'N8PFK', 'on: Who goes first (strongest)');
});

test('vm: Hunt\'s signal floor does not stop Run answering its CQ', async () => {
  const h = harness({ jtcatHuntMinDb: '-10' });
  h.ctx.setQso(await h.ctx.jtcatBuildCqQso());
  await h.ctx.cycle([['W5XY N8PFK EM79', -24]], 'P1');
  assert.strictEqual(h.ctx.getQso().call, 'N8PFK');
  assert.strictEqual(h.ctx.getQso().phase, 'cq-report');
});

test('vm: TX Off while the CQ listens: the queue does not turn TX on; the state machine takes the caller as before', async () => {
  const h = harness();
  h.ctx.setQso(await h.ctx.jtcatBuildCqQso());
  h.engine._txEnabled = false; // the operator's TX Off; Run stays on
  h.tx.length = 0;
  await h.ctx.cycle([['W5XY KD0AA EN34', -20], ['W5XY N8PFK EM79', -2]], 'P1');
  assert.strictEqual(h.engine._txEnabled, false, 'TX stays off');
  assert.deepStrictEqual(h.tx, [], 'nothing keyed');
  assert.strictEqual(h.ctx.getQso().call, 'KD0AA', 'the old first-match answer, waiting for TX On');
  assert.strictEqual(h.catLog.filter((l) => /Run: answering/.test(l)).length, 0);
});

test('vm: nobody waiting after the QSO gives CQ', async () => {
  const h = harness();
  h.ctx.setQso({ mode: 'cq', phase: 'done', call: 'K1ABC', myCall: ME, myGrid: 'EM12', txRetries: 0 });
  await h.ctx.cycle([['CQ K9XYZ EN52', -3], ['W5XY K1ABC 73', -5]], 'P1');
  assert.deepStrictEqual(h.built, ['CQ']);
});

// --- The operator's TX off holds everything until TX is turned on (#2220) ------
// The rule itself: test/jtcat-tx-hold-test.js. Here: main.js asks it everywhere.
const settle = () => new Promise((r) => setImmediate(r));
const silent = (h) => assert.deepStrictEqual([h.built, h.tx, h.engine._txEnabled, h.ctx.getQso()], [[], [], false, null]);
const DONE = { mode: 'cq', phase: 'done', call: 'K1ABC', myCall: ME, myGrid: 'EM12', txRetries: 0 };
function spaceSrc(from, to) { const a = main.indexOf(from); assert.ok(a > 0, from); return main.slice(a, main.indexOf(to, a) + to.length); }

test('TX off: the operator\'s own Run calls no CQ after a contact and answers nobody; TX on, a fresh CQ', async () => {
  const h = harness();
  h.ctx.setQso({ ...DONE });
  h.ctx.hold.txSwitch(false);
  for (let i = 0; i < 20; i++) { h.clock.t += 15000; await h.ctx.cycle([['W5XY N8PFK EM79', -2]], 'P' + i); }
  silent(h);
  assert.strictEqual(h.ctx.jtcatFullAutoCq, true, 'Run stays selected');
  h.clock.t += 61000; // N8PFK has gone
  h.ctx.hold.txSwitch(true); await settle();
  assert.deepStrictEqual([h.built, h.ctx.getQso().phase, h.engine._txEnabled], [['CQ'], 'cq', true]);
});

test('TX on: Run answers somebody calling now, with a report from now', async () => {
  const h = harness();
  h.ctx.setQso({ ...DONE });
  h.ctx.hold.txSwitch(false);
  for (const db of [-20, -19, -3]) { h.clock.t += 15000; await h.ctx.cycle([['W5XY N8PFK EM79', db]], 'P' + db); }
  silent(h);
  h.ctx.hold.txSwitch(true); await settle();
  assert.deepStrictEqual([h.built, h.tx], [[], ['N8PFK W5XY -03']]);
});

test('TX off while Run\'s CQ listens: a caller is not taken into a contact nobody can hear, and the CQ does not wait to go out', async () => {
  for (const settings of [{}, { jtcatAnswerCallers: false }]) {
    const h = harness(settings);
    h.ctx.setQso(await h.ctx.jtcatBuildCqQso());
    h.built.length = 0;
    h.ctx.hold.txSwitch(false);
    await h.ctx.cycle([['W5XY N8PFK EM79', -2]], 'P1');
    silent(h);
    assert.strictEqual(h.engine.msg, '');
  }
});

test('TX off: a paused Run does not resume when stations appear', async () => {
  const h = harness();
  h.ctx.jtcatFullAutoCqPaused = true;
  h.ctx.hold.txSwitch(false);
  await vm.runInContext('jtcatResumeRunCq(2)', h.ctx);
  silent(h);
  assert.ok(!h.catLog.some((l) => /RESUMING/.test(l)));
  h.ctx.hold.txSwitch(true); await settle();
  assert.deepStrictEqual([h.built, h.ctx.jtcatFullAutoCqPaused], [['CQ'], false]);
});

test('TX off pressed while Run\'s next CQ is being encoded: it does not go out', async () => {
  const h = harness();
  h.ctx.setQso({ ...DONE });
  const build = h.ctx.jtcatBuildCqQso;
  h.ctx.jtcatBuildCqQso = async () => { const q = await build(); h.ctx.hold.txSwitch(false); h.engine._txEnabled = true; return q; };
  await h.ctx.rearmCq('popout');
  assert.strictEqual(h.engine._txEnabled, false);
  await h.ctx.cycle([], 'P1');
  assert.strictEqual(h.ctx.getQso(), null);
});

test('TX off: no RR73 is sent again, whether the repeat was watched for before or after', () => {
  const load = () => {
    const h = harness({ jtcatResendRr73: true, jtcatAnswerCallers: false });
    Object.assign(h.ctx, { jtcatFullAutoCq: false, remoteJtcatSetTxMsg() {} });
    vm.runInContext(spaceSrc('const JtcatRr73Resend = require(', 'function popoutJtcatOnDone(').replace('function popoutJtcatOnDone(', '').replace('./lib/', '../lib/')
      + '\nthis.arm = jtcatRr73WatchOnDone; this.again = jtcatRr73WatchTick; this.watch = _jtcatRr73Watch;', h.ctx);
    const q = { ...DONE, txMsg: 'K1ABC W5XY RR73', _txSentMsg: 'K1ABC W5XY RR73', _closeOn: 'R-07', _closeSlot: 'even', _logged: true };
    return { h, q, rep: [{ text: 'W5XY K1ABC R-07', db: -5, df: 1500, slot: 'odd' }] };
  };
  let r = load();
  assert.strictEqual(r.h.ctx.arm('popout', r.q, r.rep, r.h.engine), true, 'TX on: sent again');
  r = load();
  r.h.ctx.hold.txSwitch(false);
  assert.strictEqual(r.h.ctx.arm('popout', r.q, r.rep, r.h.engine), false);
  silent(r.h);
  r = load();
  r.h.ctx.arm('popout', r.q, null, r.h.engine);
  r.h.ctx.hold.txSwitch(false);
  assert.strictEqual(r.h.ctx.again('popout', r.rep, r.h.engine), false);
  silent(r.h);
  assert.strictEqual(r.h.ctx.watch.popout, null, 'nor kept for when TX comes on');
});

test('TX off: an armed spot stays armed and is not called; TX on, it is called at their next CQ', () => {
  const h = harness();
  const fired = [], notices = [];
  Object.assign(h.ctx, {
    jtcatFullAutoCq: false, JtcatSpotTarget: require('../lib/jtcat-spot-target'), JTCAT_SPOT_TARGET_TTL_MS: 600000, clearSpotTarget() {},
    fireSpotTarget: (p) => { fired.push(p); return true; }, broadcastSpotTarget: (x) => { if (x && x.notice) notices.push(x.notice); },
  });
  const block = spaceSrc('    if (jtcatSpotTarget) {\n      const tgt = jtcatSpotTarget;', '    // --- Auto-CQ Response ---');
  vm.runInContext(`this.watchSpot = function (data) {\n${block}\n};`, h.ctx);
  const arm = () => { h.ctx.jtcatSpotTarget = { call: 'N8PFK', mode: 'FT8', band: '20m', status: 'armed', lastHeardAt: h.clock.t }; };
  const cq = { results: [{ text: 'CQ POTA N8PFK EM79', call: 'N8PFK', db: -5, df: 900, slot: 'odd' }] };
  h.ctx.hold.txSwitch(false);
  arm(); // armed after TX off: that does not turn TX on
  h.ctx.watchSpot(cq); h.ctx.watchSpot(cq);
  assert.strictEqual(h.ctx.hold.txHeld(), true);
  assert.deepStrictEqual([fired, h.ctx.jtcatSpotTarget.status], [[], 'armed']);
  assert.deepStrictEqual(notices, ['TX is off: N8PFK is not called until you turn TX on.'], 'told once');
  h.ctx.hold.txSwitch(true);
  assert.deepStrictEqual(fired, [], 'nothing from before');
  h.ctx.watchSpot(cq);
  assert.deepStrictEqual([fired.length, fired[0].auto, h.ctx.jtcatSpotTarget.status], [1, true, 'engaged']);
});

test('TX off: Hunt does not fall back to calling CQ; TX on, it does', () => {
  const h = harness({ jtcatHuntCqFallback: true });
  let period = 0, started = 0;
  Object.assign(h.ctx, { jtcatFullAutoCq: false, jtcatAutoCqMode: 'all', jtcatHuntQuietPeriods: 0, _jtcatHuntQuietPeriod: '', JTCAT_HUNT_FALLBACK_PERIODS: 3,
    jtcatPeriodUtc: () => ++period, jtcatHuntFallbackStart: () => { started++; }, jtcatModeHopDefersCqFallback: () => false, jtcatWorkableCallers: () => [] });
  vm.runInContext(fnSrc('function jtcatHuntCqFallbackTick(') + 'this.fb = jtcatHuntCqFallbackTick;', h.ctx);
  h.ctx.hold.txSwitch(false);
  for (let i = 0; i < 8; i++) h.ctx.fb([], 'FT8');
  assert.strictEqual(started, 0);
  h.ctx.hold.txSwitch(true);
  for (let i = 0; i < 3; i++) h.ctx.fb([], 'FT8');
  assert.strictEqual(started, 1);
});

// The buttons, in the window and on a device, run as main.js has them.
function press(h, from, arg) {
  let handler = null;
  const on = { on: (ch, fn) => { handler = fn; }, handle: (ch, fn) => { handler = fn; }, hasClient: () => false };
  const was = { ipcMain: h.ctx.ipcMain, remoteServer: h.ctx.remoteServer };
  Object.assign(h.ctx, { ipcMain: on, remoteServer: on, jtcatNoteOperatorAtRadio() {}, jtcatRr73WatchClear() {}, markUserActive() {} });
  vm.runInContext(spaceSrc(from, '\n  });\n'), h.ctx);
  const r = from.startsWith('ipc') ? handler({}, arg) : handler(arg);
  if (was.remoteServer === undefined || was.remoteServer === null) h.ctx.remoteServer = null;
  return r;
}

test('the TX button, in the window and on a device: off holds, on goes on', async () => {
  for (const [from, off, on] of [["ipcMain.on('jtcat-enable-tx'", false, true], ["remoteServer.on('jtcat-enable-tx'", { enabled: false }, { enabled: true }]]) {
    const h = harness();
    press(h, from, off);
    assert.strictEqual(h.ctx.hold.txHeld(), true);
    h.engine._txEnabled = true;
    assert.strictEqual(h.engine._txEnabled, false);
    press(h, from, on); await settle();
    assert.deepStrictEqual([h.ctx.hold.txHeld(), h.engine._txEnabled, h.built], [false, true, ['CQ']]);
  }
  const web = readSrc(path.join(ROOT, 'renderer', 'remote.js'));
  assert.ok(/ft8Send\(\{ type: 'jtcat-cancel-qso' \}\); ft8Send\(\{ type: 'jtcat-enable-tx', enabled: false \}\);/.test(web), 'ECHOCAT Web\'s TX button says off');
});

test('Call CQ with TX off, in the window and on a device: it transmits', async () => {
  for (const from of ["ipcMain.on('jtcat-popout-call-cq'", "remoteServer.on('jtcat-call-cq'"]) {
    const h = harness();
    Object.assign(h.ctx, { jtcatFullAutoCq: false, buildCqTxMsg: () => 'CQ W5XY EM12', jtcatQuietPick: () => ({ hz: 1500 }), jtcatCqSlot: () => 'even', JtcatQuietFreq: { describePick: () => '' },
      remoteJtcatMyCall: () => ME, remoteJtcatMyGrid: () => 'EM12', remoteJtcatSetTxMsg: async (m) => { h.engine.msg = m; } });
    h.engine.setTxFreq = () => {};
    h.ctx.setQso({ mode: 'reply', phase: 'reply', call: 'K1ABC', myCall: ME });
    h.ctx.hold.txSwitch(false);
    h.clock.t += 600000;
    await press(h, from, from.startsWith('ipc') ? '' : {});
    assert.deepStrictEqual([h.ctx.hold.txHeld(), h.engine._txEnabled, h.tx], [false, true, ['CQ W5XY EM12']], from);
  }
});

test('Run pressed with TX off: it starts, and a refused start leaves TX off', async () => {
  for (const grid of ['EM12', '']) {
    const h = harness({ grid });
    Object.assign(h.ctx, { JtcatRunRefusal: require('../lib/jtcat-run-refusal'), jtcatModeHopEnabled: () => false, clearSpotTarget() {}, jtcatQuietPick: () => ({ hz: 1500 }),
      jtcatSessionLimitStart() {}, JtcatQuietFreq: { describePick: () => '' }, jtcatFullAutoCq: false, jtcatNoteOperatorAtRadio() {} });
    h.engine.setTxFreq = () => {};
    if (!grid) h.ctx.jtcatBuildCqQso = async () => null;
    vm.runInContext(fnSrc('async function startFullAutoCq(') + fnSrc('async function jtcatRequestRunStart('), h.ctx);
    h.ctx.hold.txSwitch(false);
    const ok = await vm.runInContext("jtcatRequestRunStart('popout', '', true)", h.ctx);
    assert.deepStrictEqual([ok, h.ctx.hold.txHeld(), h.engine._txEnabled, h.built.length], grid ? [true, false, true, 1] : [false, true, false, 0]);
  }
});

test('choosing Hunt with TX off lifts it; a device sending the same Hunt again, or Hunt off, does not', () => {
  const h = harness();
  Object.assign(h.ctx, { jtcatFullAutoCq: false, _jtcatSpottedHuntLogged: new Set(), jtcatHuntQuietPeriods: 0, jtcatModeHopEnabled: () => false, jtcatSessionLimitStart() {} });
  h.ctx.JtcatSessionLimit.noteStop = () => {};
  vm.runInContext(fnSrc('function setJtcatHuntMode('), h.ctx);
  const set = (m) => vm.runInContext(`setJtcatHuntMode('${m}', 'remote')`, h.ctx);
  h.ctx.hold.txSwitch(false); set('pota');
  assert.strictEqual(h.ctx.hold.txHeld(), false);
  h.ctx.hold.txSwitch(false); set('pota'); set('off');
  assert.strictEqual(h.ctx.hold.txHeld(), true);
});

test('Send 73 with TX off: the 73 goes out, and nothing else with it', () => {
  const h = harness();
  vm.runInContext(fnSrc('function jtcatSendStashed73('), h.ctx);
  const q = { mode: 'reply', phase: 'r+report', call: 'N8PFK', myCall: ME, report: '-05', sentReport: '-10', txRetries: 9 };
  h.ctx.setQso(q);
  h.ctx.hold.txSwitch(false);
  h.clock.t += 200000;
  assert.strictEqual(h.ctx.jtcatSendStashed73({ q, slot: 'odd' }, h.engine, (m) => { h.engine.msg = m; }), true);
  assert.strictEqual(h.ctx.getQso(), q);
  assert.strictEqual(h.engine._txEnabled, true);
  assert.match(h.tx[0], /^N8PFK W5XY (RR)?73$/);
  assert.deepStrictEqual(h.built, []);
});

test('TX off: the JS8 heartbeat, its auto-reply and mail wait; a press or a switch turned on lifts it', () => {
  const h = harness();
  const sent = [];
  const js8 = { _txEnabled: false, _txActive: false, txQueueLength: 0, setTxMessage() {} };
  Object.assign(h.ctx, {
    js8Engine: () => js8, radioOwner: 'none', js8HbEnabled: true, js8HbTimer: null, js8HbTick() {}, js8HbLastActivity: h.clock.t, _js8HbLastSent: 0, JS8_HB_WATCHDOG_MS: 1800000, js8HbIntervalMin: () => 15,
    js8QueueHeartbeat: () => { sent.push('HB'); return { ok: true }; }, js8Transmit: (t) => { sent.push(t); return { ok: true, frames: 1 }; }, js8HbAcked: new Map(), JS8_HBACK_DUPE_MS: 1,
    _js8Mailbox: null, js8Mailbox: () => ({ undeliveredFor: () => [] }), js8MailGovernor: () => ({ refusal: () => '', record() {} }), _js8AprsSeq: 0, js8PushStatus() {}, js8HbAck: false,
    setInterval: () => 1, clearInterval() {},
  });
  vm.runInContext(['function js8HbTick(', 'function js8MaybeAckHeartbeat(', 'function js8ServeMailQuery(', 'function js8SendHeartbeatNow(', 'function js8SetHeartbeat(', 'function js8SendSmsEmail('].map(fnSrc).join('\n').replace('./lib/', '../lib/'), h.ctx);
  const auto = ['js8HbTick()', "js8MaybeAckHeartbeat({ from: 'N8PFK', snr: -5 })", "js8ServeMailQuery({ from: 'N8PFK', text: 'QUERY MSGS' })"];
  h.ctx.hold.txSwitch(false);
  for (const a of auto) vm.runInContext(a, h.ctx);
  assert.deepStrictEqual(sent, []);
  assert.strictEqual(h.ctx.js8HbAcked.size, 0, 'not noted as answered');
  const lifts = (what, fn) => { h.ctx.hold.txSwitch(false); fn(); assert.strictEqual(h.ctx.hold.txHeld(), false, what); };
  lifts('HB', () => vm.runInContext('js8SendHeartbeatNow()', h.ctx));
  lifts('Auto HB on', () => vm.runInContext('js8SetHeartbeat(true)', h.ctx));
  lifts('SMS', () => vm.runInContext("js8SendSmsEmail('sms', '5551234567', 'hi')", h.ctx));
  for (const [from, arg] of [["ipcMain.on('js8-set-hback'", true], ["remoteServer.on('js8-set-hback'", { enabled: true }], ["ipcMain.handle('js8call-send'", 'CQ']]) lifts(from, () => press(h, from, arg));
  sent.length = 0; h.ctx.js8HbAcked.clear(); h.ctx._js8HbLastSent = 0;
  for (const a of auto) vm.runInContext(a, h.ctx);
  assert.strictEqual(sent.length, 3, 'TX on: as before');
});

test('TX off: the WSPR beacon sends no frame and owes its band\'s tune; TX on, it goes on', () => {
  const h = harness();
  const keyed = [];
  Object.assign(h.ctx, { WsprDbm: { isValid: () => true, driveScale: () => 1, label: () => '' }, wsprDbmAuto: () => false, wsprRandomTxAudioHz: () => 1500, encodeWspr: () => [0], setTimeout() {},
    wsprSetFramePower: () => ({ commanded: false }), _currentTxPower: 5, WsprBeaconPower: { fmtW: () => '5' }, _wsprFrameRf: null,
    jtcatWsprScheduler: { enabled: true, txPct: 20 }, wsprBandhop: require('../lib/wspr/bandhop') });
  h.engine._mode = 'WSPR'; h.engine.emit = (e) => keyed.push(e);
  vm.runInContext(fnSrc('function wsprBeaconTransmit(') + fnSrc('function wsprBeaconArmed(') + fnSrc('function wsprBeaconWillTransmit('), h.ctx);
  const frame = () => vm.runInContext("wsprBeaconTransmit('W5XY', 'EM12', 30)", h.ctx), will = () => vm.runInContext('wsprBeaconWillTransmit()', h.ctx);
  h.ctx.hold.txSwitch(false);
  frame();
  assert.deepStrictEqual([keyed, will(), h.engine._txActive], [[], false, false]);
  h.ctx.hold.txSwitch(true);
  frame();
  assert.deepStrictEqual([keyed, will()], [['tx-start'], true]);
});

test('"Unlock and call" after the slot lock refused an armed spot is the operator\'s own call', () => {
  const h = harness();
  const sent = [];
  Object.assign(h.ctx, { jtcatTxSlotLock: () => 'odd', jtcatPopoutWin: { isDestroyed: () => false, webContents: { send: (ch, d) => sent.push(d) } } });
  const asked = { call: 'N8PFK', slot: 'odd', auto: true };
  h.ctx.asked = asked;
  assert.strictEqual(vm.runInContext("jtcatReplySlot(ft8Engine, 'N8PFK', 'odd', { source: 'popout', retry: asked })", h.ctx), false);
  assert.deepStrictEqual([sent[0].retry.call, sent[0].retry.auto, asked.auto], ['N8PFK', false, true]);
});

test('a cancel, or a station clicked on a device, while Run\'s next CQ is encoded: that CQ does not go out', async () => {
  for (const q of [null, { mode: 'reply', phase: 'reply', call: 'N8PFK', myCall: ME }]) {
    const h = harness();
    Object.assign(h.ctx, { buildCqTxMsg: () => 'CQ W5XY EM12', jtcatCqSlot() {}, StationClock: { now: () => h.clock.t } });
    vm.runInContext(fnSrc('async function jtcatBuildCqQso('), h.ctx);
    h.ctx.setQso({ ...DONE });
    h.ctx.stopFullAutoCq = (why) => assert.fail('Run was stopped: ' + why);
    h.engine.setTxMessage = async (m) => { h.engine.msg = m; if (/^CQ/.test(m)) { h.ctx.setQso(q); h.engine.msg = ''; } };
    assert.strictEqual(await h.ctx.rearmCq('popout'), false);
    assert.deepStrictEqual([h.tx, h.ctx.getQso(), h.ctx.jtcatFullAutoCq], [[], q, true]);
  }
});

// What is told: the real state pushes, to the window and to the devices.
function told(h) {
  const out = { window: [], devices: [] };
  const server = { hasClient: () => true, on() {}, sendToClient() {}, broadcastJtcatUltracatState: (s) => out.devices.push(s), broadcastJtcatSpotTarget: (s) => out.devices.push({ spot: s }) };
  Object.assign(h.ctx, { setImmediate, isRemoteMode: () => false, _remoteBridgeState: {}, remoteServer: server,
    jtcatPopoutWin: { isDestroyed: () => false, webContents: { send: (ch, d) => out.window.push([ch, d]) } } });
  vm.runInContext(['function broadcastFullAutoCqState(', 'function jtcatTxStatePush(', 'function broadcastSpotTarget('].map(fnSrc).join('\n'), h.ctx);
  return out;
}

test('the real TX state is told as it is: txOn and txOff to the devices, the button to the window, once for each change', async () => {
  const h = harness(), out = told(h);
  h.ctx.jtcatFullAutoCq = false;
  const last = () => { const d = out.devices.filter((x) => !x.spot).at(-1); return [d.txOn, d.txOff, out.window.filter((x) => x[0] === 'jtcat-tx-on').at(-1)[1].on]; };
  const push = async () => { h.ctx.jtcatTxStatePush(); await settle(); await settle(); };
  await push();
  assert.deepStrictEqual(last(), [false, false, false]);
  h.engine._txEnabled = true; await push();
  assert.deepStrictEqual(last(), [true, false, true]);
  const n = out.devices.length;
  await push(); await push();
  assert.strictEqual(out.devices.length, n, 'no change, nothing sent');
  h.ctx.hold.txSwitch(false); await settle(); await settle();
  assert.deepStrictEqual(last(), [false, true, false]);
  h.ctx.hold.txSwitch(true); await settle(); await settle();
  assert.deepStrictEqual(last(), [true, false, true]);
  h.engine._txEnabled = false;
  h.ctx.jtcatSpotTarget = { call: 'N8PFK', mode: 'FT8', status: 'armed' };
  vm.runInContext('broadcastSpotTarget()', h.ctx); await settle(); await settle();
  assert.deepStrictEqual(last(), [true, false, true], 'an armed spot will be called');
});

test('the TX state push never causes itself: ECHOCAT off, on, and a server that throws (#2220)', async () => {
  for (const kind of ['no server', 'server', 'throws']) {
    const h = harness(), out = told(h);
    h.ctx.jtcatFullAutoCq = false;
    const real = h.ctx.remoteServer;
    if (kind === 'no server') h.ctx.remoteServer = null;
    if (kind === 'throws') real.broadcastJtcatUltracatState = () => { throw new Error('gone'); };
    let scheduled = 0;
    h.ctx.setImmediate = (fn) => { if (++scheduled < 200) setImmediate(fn); };
    const spin = async () => { for (let i = 0; i < 40; i++) await settle(); };
    for (const change of [() => { h.engine._txEnabled = true; }, () => { h.engine._txEnabled = false; h.ctx.wsprBeaconArmed = () => true; }, () => { h.ctx.wsprBeaconArmed = () => false; }]) {
      change();
      scheduled = 0; out.window.length = 0;
      h.ctx.jtcatTxStatePush();
      await spin();
      assert.strictEqual(scheduled, 1, kind);
      assert.strictEqual(out.window.length, 1, kind + ': the window is told');
    }
    if (kind !== 'throws') for (const press of [false, true]) { // from the top: one press, a handful of pushes
      scheduled = 0;
      h.ctx.hold.txSwitch(press); await spin();
      assert.ok(scheduled <= 3, kind + ': ' + scheduled);
    }
    if (kind === 'no server') { // ECHOCAT switched on later: a device that joins is told
      h.ctx.remoteServer = real;
      const joined = spaceSrc("remoteServer.on('client-connected'", 'noteOwnerPhoneApp(platform);');
      assert.ok(joined.includes("broadcastFullAutoCqState(undefined, { devices: true });"));
      vm.runInContext('broadcastFullAutoCqState(undefined, { devices: true })', h.ctx);
      assert.strictEqual(out.devices.at(-1).txOn, true);
    }
  }
});

test('a Run refused here tells this window; a TX change at the same moment still reaches the devices', async () => {
  const h = harness(), out = told(h);
  h.ctx.jtcatFullAutoCq = false;
  h.engine._txEnabled = true;
  vm.runInContext("broadcastFullAutoCqState(undefined, { here: 'no', code: 'x' })", h.ctx);
  assert.strictEqual(out.devices.length, 0);
  await settle(); await settle();
  assert.strictEqual(out.devices.at(-1).txOn, true);
});

test('each thing that will send by itself shows TX on: an armed spot, the JS8 heartbeat, the WSPR beacon, a watched RR73', () => {
  const h = harness();
  h.ctx.jtcatFullAutoCq = false;
  const shown = () => h.ctx.hold.txShown();
  assert.strictEqual(shown(), false);
  for (const [on, off] of [[{ jtcatSpotTarget: {} }, { jtcatSpotTarget: null }], [{ js8HbEnabled: true }, { js8HbEnabled: false }], [{ wsprBeaconArmed: () => true }, { wsprBeaconArmed: () => false }],
    [{ _jtcatRr73Watch: { popout: {} } }, { _jtcatRr73Watch: {} }], [{ _jtcatRr73Watch: { remote: {} } }, { _jtcatRr73Watch: {} }]]) {
    Object.assign(h.ctx, on); assert.strictEqual(shown(), true, Object.keys(on)[0]);
    Object.assign(h.ctx, off); assert.strictEqual(shown(), false);
  }
});

test('Cancel, in the window and on a device, and Skip that gives up: no CQ follows, though Run is on', async () => {
  const SKIP = ["remoteServer.on('jtcat-skip-phase'", "ipcMain.on('jtcat-popout-skip-phase'"];
  for (const from of ["remoteServer.on('jtcat-cancel-qso'", "ipcMain.on('jtcat-popout-cancel-qso'", ...SKIP]) {
    const h = harness(), remote = from.startsWith('remote');
    Object.assign(h.ctx, { JtcatSpotTarget: require('../lib/jtcat-spot-target'), jtcatHaltTxNow() {}, remoteJtcatMyCall: () => ME, jtcatUnconfirmedFor: () => null, _jtcatUnconfirmed: {} });
    h.ctx.jtcatFullAutoCqOwner = remote ? 'popout' : 'remote';
    h.ctx.hold.txSwitch(false); h.ctx.hold.operatorStarts(true);
    const q = { mode: 'reply', phase: 'reply', call: 'N8PFK', myCall: ME, txRetries: 0 };
    if (remote) h.ctx.remoteJtcatQso = q; else h.ctx.setQso(q);
    await h.ctx.cycle([], 'P0');
    await press(h, from, {});
    assert.deepStrictEqual([h.ctx.getQso(), h.ctx.remoteJtcatQso], [null, null], from);
    h.tx.length = 0;
    for (let i = 1; i < 5; i++) { await h.ctx.cycle([], 'P' + i); await settle(); }
    assert.deepStrictEqual([h.built, h.tx, h.engine._txEnabled, h.ctx.jtcatFullAutoCq], [[], [], false, true], from);
  }
});

test('the "not called" notice is not kept for a device that joins after TX is on', async () => {
  const h = harness(), out = told(h);
  h.ctx.jtcatSpotTarget = { call: 'N8PFK', mode: 'FT8', status: 'armed' };
  h.ctx.hold.txSwitch(false); h.ctx.hold.spotWaits('N8PFK');
  const kept = () => out.devices.filter((x) => x.spot).at(-1).spot.notice;
  assert.ok(kept());
  h.ctx.hold.txSwitch(true);
  assert.strictEqual(kept(), undefined);
});

test('another shack\'s TX state is forgotten when that session starts or ends; ECHOCAT Web shows why a spot waits', () => {
  assert.strictEqual(main.split('_remoteBridgeState.txOn = null;').length, 3);
  assert.ok(/_remoteBridgeState\.txOn = null; _remoteBridgeState\.aprs = false;[^\n]*\n    if \(aprsWin/.test(main), 'a new session');
  assert.ok(/remoteShackLocation = null;[\s\S]{0,400}_remoteBridgeState\.txOn = null; jtcatTxStatePush\(\);/.test(main), 'its end, and the button follows');
  const line = /case 'jtcat-spot-target': (.*?) break;/.exec(readSrc(path.join(ROOT, 'renderer', 'remote.js')))[1];
  const shown = [];
  const hear = new Function('msg', 'showToast', line);
  for (const m of [{ status: 'armed', notice: 'TX is off' }, { status: 'armed' }, { status: 'cleared', notice: 'x' }]) hear(m, (t) => shown.push(t));
  assert.deepStrictEqual(shown, ['TX is off']);
});

test('a spot armed with TX off: the devices hear why it is not called, in the spot message they show', () => {
  const h = harness(), out = told(h);
  h.ctx.jtcatSpotTarget = { call: 'N8PFK', mode: 'FT8', status: 'armed' };
  h.ctx.hold.txSwitch(false);
  h.ctx.hold.spotWaits('N8PFK'); h.ctx.hold.spotWaits('N8PFK');
  const spots = out.devices.filter((x) => x.spot).map((x) => x.spot);
  assert.deepStrictEqual(spots.map((x) => [x.call, x.status, x.notice]), [['N8PFK', 'armed', 'TX is off: N8PFK is not called until you turn TX on.']]);
  const js8 = [];
  h.ctx.remoteServer.sendToClient = (m) => js8.push(m);
  h.ctx.hold.holdsBack('the JS8 heartbeat'); h.ctx.hold.holdsBack('the WSPR beacon');
  assert.deepStrictEqual(js8.map((m) => [m.type, m.ok, /JS8 heartbeat/.test(m.error)]), [['js8-send-result', false, true]]);
});

test('Call now with TX off wins over a contact or a Run that only waits; with TX on it does not', () => {
  const from = main.indexOf('  function spotTargetCallNow(source) {');
  const code = main.slice(from, main.indexOf('\n  }\n', from) + 5);
  for (const [held, run] of [[true, false], [true, true], [false, false], [false, true]]) {
    const h = harness(), fired = [], notices = [];
    Object.assign(h.ctx, { fireSpotTarget: (p) => { fired.push(p); return true; }, broadcastSpotTarget: (x) => { if (x.notice) notices.push(x.notice); }, jtcatFullAutoCq: run,
      jtcatSpotTarget: { call: 'N8PFK', status: 'armed', lastHeard: { df: 900, slot: 'odd', snr: -5 } } });
    h.ctx.setQso(run ? null : { mode: 'reply', phase: 'r+report', call: 'K1ABC', myCall: ME });
    vm.runInContext(code + 'this.callNow = spotTargetCallNow;', h.ctx);
    if (held) h.ctx.hold.txSwitch(false);
    notices.length = 0;
    h.ctx.callNow('');
    assert.deepStrictEqual([fired.length, h.ctx.jtcatSpotTarget.status, notices.length], held ? [1, 'engaged', 0] : [0, 'armed', 1]);
    if (held) assert.ok(!fired[0].auto, 'the operator\'s own call: it lifts the hold');
  }
});

test('Hunt\'s own fallback start, and the same Hunt sent again during it, do not lift TX off', async () => {
  const h = harness();
  Object.assign(h.ctx, { JtcatRunRefusal: require('../lib/jtcat-run-refusal'), jtcatModeHopEnabled: () => false, jtcatQuietPick: () => ({ hz: 1500 }), jtcatSessionLimitStart() {}, JtcatQuietFreq: { describePick: () => '' },
    _jtcatSpottedHuntLogged: new Set(), jtcatHuntQuietPeriods: 0, jtcatFullAutoCq: false });
  h.ctx.JtcatSessionLimit.noteStop = () => {};
  h.engine.setTxFreq = () => {};
  vm.runInContext(fnSrc('async function startFullAutoCq(') + fnSrc('function setJtcatHuntMode('), h.ctx);
  h.ctx.hold.txSwitch(false);
  await vm.runInContext("startFullAutoCq('popout', '', { auto: true })", h.ctx);
  assert.deepStrictEqual([h.ctx.hold.txHeld(), h.engine._txEnabled], [true, false]);
  Object.assign(h.ctx, { jtcatHuntFallbackMode: 'pota', jtcatAutoCqMode: 'off', jtcatFullAutoCq: true });
  vm.runInContext("setJtcatHuntMode('pota', 'remote')", h.ctx);
  assert.strictEqual(h.ctx.hold.txHeld(), true);
  vm.runInContext("setJtcatHuntMode('sota', 'remote')", h.ctx);
  assert.strictEqual(h.ctx.hold.txHeld(), false, 'another Hunt is the operator\'s choice');
});

test('the WSPR beacon says "listening" for a slot it will not send in because TX is off', () => {
  for (const off of [true, false]) {
    const h = harness(), said = [];
    Object.assign(h.ctx, { jtcatWsprBeaconArmedAt: h.clock.t, wsprBeaconRunMin: () => 0, _wsprOwedTuneHoldUntil: 0, _jtcatWsprAnnouncedSlot: -1, StationClock: { now: () => h.clock.t }, wsprBeaconStateExtra: () => ({}),
      jtcatWsprScheduler: { enabled: true, txPct: 20, decideSlot: () => true, tick: () => null }, remoteServer: { broadcastJtcatWsprBeaconState: (s) => said.push(s.slotTx) } });
    h.engine._mode = 'WSPR';
    vm.runInContext(fnSrc('function wsprBeaconTick('), h.ctx);
    if (off) h.ctx.hold.txSwitch(false);
    vm.runInContext('wsprBeaconTick()', h.ctx);
    assert.deepStrictEqual(said, [!off]);
  }
});

test('the owner\'s choice comes back after a pass, and no spot armed before or during it is called after', () => {
  for (const ownerOff of [true, false]) {
    const h = harness(), cleared = [];
    Object.assign(h.ctx, { passEnforcement: { identity: () => ({ call: 'N8PFK', source: 'guest' }), getSessionStatus: () => ({}) }, js8Threads: {}, js8DropTx() {}, Js8Threads: class { setMyCall() {} }, js8Station: {}, js8Engine: () => null,
      disconnectAprsGate() {}, connectAprsGate() {}, passLeaseReconnectReporters() {}, passLeaseTellWindows() {}, currentTxDrive: () => null, _lastPowerReadback: null, js8PushThreads() {}, _currentTxPower: 5, passLease: null,
      JtcatSpotTarget: require('../lib/jtcat-spot-target'), jtcatFullAutoCq: false, setJtcatHuntMode() {} });
    h.ctx.broadcastSpotTarget = (x) => cleared.push(x.call);
    vm.runInContext(['function clearSpotTarget(', 'function passLeaseBegin(', 'function passLeaseEnd('].map(fnSrc).join('\n'), h.ctx);
    if (ownerOff) h.ctx.hold.txSwitch(false);
    h.ctx.jtcatSpotTarget = { call: 'K1ABC', status: 'armed' };
    vm.runInContext('passLeaseBegin()', h.ctx);
    assert.strictEqual(h.ctx.jtcatSpotTarget, null);
    h.ctx.hold.txSwitch(ownerOff); // the other choice
    h.ctx.jtcatSpotTarget = { call: 'K9XYZ', status: 'armed' };
    vm.runInContext('passLeaseEnd()', h.ctx);
    assert.deepStrictEqual([h.ctx.hold.txHeld(), h.ctx.jtcatSpotTarget, cleared], [ownerOff, null, ['K1ABC', 'K9XYZ']]);
    if (ownerOff) assert.strictEqual(h.engine._txEnabled, false);
  }
});

test('ECHOCAT Web: its TX button shows the shack\'s state and toggles that, also after a reconnect', () => {
  const web = readSrc(path.join(ROOT, 'renderer', 'remote.js'));
  const from = web.indexOf('  function ft8ShowTx(on) {'), to = web.indexOf('\n  });\n', from) + 7;
  const sent = [], btn = { cls: {}, attrs: {}, classList: { toggle: (c, on) => { btn.cls[c] = on; } }, setAttribute: (k, v) => { btn.attrs[k] = v; }, addEventListener: (e, fn) => { btn.click = fn; } };
  const page = vm.createContext({ ft8TxBtn: btn, ft8Send: (m) => sent.push(m), String });
  const line = /case 'jtcat-ultracat-state': (.*?) break;/.exec(web)[1];
  vm.runInContext('let ft8TxEnabled = false;' + web.slice(from, to) + `this.hear = (msg) => { ${line} };`, page);
  page.hear({ txOn: true }); // somebody tapped a station; nothing was pressed here
  assert.deepStrictEqual([btn.cls.active, btn.attrs['aria-pressed']], [true, 'true']);
  btn.click();
  assert.strictEqual(JSON.stringify(sent.splice(0)), JSON.stringify([{ type: 'jtcat-cancel-qso' }, { type: 'jtcat-enable-tx', enabled: false }]), 'a press to stop never sends TX on');
  page.hear({ txOn: false, txOff: true }); // the answer, or the replay at connect
  assert.strictEqual(btn.cls.active, false);
  btn.click();
  assert.strictEqual(JSON.stringify(sent), JSON.stringify([{ type: 'jtcat-enable-tx', enabled: true }]));
  assert.ok(!/ft8TxEnabled = true/.test(web) && !/ft8TxBtn\.classList\.add\('active'\)/.test(web), 'no guess anywhere');
  const { RemoteServer } = require('../lib/remote-server');
  const server = new RemoteServer();
  server.broadcastJtcatUltracatState({ txOn: true });
  assert.strictEqual(server._jtcatUltracatState.txOn, true, 'kept for a device that joins later');
});

test('wiring (#2220): every engine gets the gate, every decode path the tick, and the operator\'s replies and sends lift it', () => {
  assert.strictEqual(main.split('jtcatManager.setTxHold(jtcatTxHold);').length, main.split('new JtcatManager()').length, 'one engine and several');
  assert.strictEqual(main.split('jtcatTxHold.tick(data.results); if (').length, 3);
  for (const call of ["(call, 'remote')", "(data.call, 'popout')"]) {
    assert.ok(main.includes(`if (!data.auto) jtcatTxHold.operatorStarts(true); /* not the spot watcher */ await jtcatSupersedeQsos${call};`), call);
  }
  for (const from of ["remoteServer.on('jtcat-psk-send'", "ipcMain.on('jtcat-psk-send'", "ipcMain.on('jtcat-jtty-send'"]) {
    assert.ok(spaceSrc(from, '\n  });\n').includes('jtcatTxHold.operatorStarts(true); ft8Engine._txEnabled = true;'), from);
  }
  assert.ok(spaceSrc("remoteServer.on('js8-send',", '\n  });\n').includes('jtcatTxHold.operatorStarts(true);'));
  assert.ok(fnSrc('function setWsprBeacon(').includes('if (!wsprBeaconArmed()) jtcatTxHold.operatorStarts(true);'));
  assert.ok(/!jtcatSwrLatchBlocksHunt\(\) && !jtcatTxHold\.txHeld\(\)\) \{[\s\S]{0,500}jtcatTryAnswerDirectCaller\(/.test(main), 'Hunt: callers and CQs');
  assert.ok(!/_txEnabled = enabled/.test(main), 'no button goes round it');
});

(async () => {
  for (const run of pending) await run();
  console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
  if (failures.length) { console.log('FAILED: ' + failures.join('; ')); process.exit(1); }
})();
