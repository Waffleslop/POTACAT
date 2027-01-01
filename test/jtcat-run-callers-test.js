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
    jtcatChimeTxStopped() {}, jtcatAutoCqOwner: 'popout', _jtcatTxPushes: 0, setImmediate() {},
    isRemoteMode: () => false, jtcatSwrLatchBlocksHunt: () => false, jtcatHuntStatus: { txOn() {}, txOff() {} },
    broadcastFullAutoCqState() {}, broadcastAutoCqState() {},
    // Hunt's own view of the band (the CQ filters have their own tests)
    JtcatSnrFloor: { floorFor: () => null, passes: () => true }, jtcatAutoSkip: new HuntFilters.AutoSkip(),
    jtcatHomeContinent: () => 'NA', jtcatHuntProgramMatch: () => true, jtcatModeHopDefersCqFallback: () => false,
    matchesAutoCqFilter: (t, m) => SM.matchesHuntFilter(t, m),
    parseCqMessage: (t) => require('../renderer/jtcat-parser').parseCq(t),
    // the session limit (#1068) is off here: Run may always start something new
    JtcatSessionLimit: { mayStartNew: () => true, noteStop() {} }, _jtcatSessionLimit: {}, jtcatSessionLimitStop() {},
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
    'function jtcatResendRr73On(', 'function jtcatResendYieldsToCallers(',
    'function jtcatWorkableCallers(', 'function stopFullAutoCq(', 'async function jtcatResumeRunCq(', 'function jtcatHuntCqFallbackTick(',
    'function jtcatHuntFallbackHeld(', 'function jtcatHuntFallbackResume(',
  ].map(fnSrc).join('\n') + main.slice(main.indexOf("const jtcatHuntCallers = require("), main.indexOf("// The JTCAT window's TX button follows"))
    .replace('./lib/', '../lib/');
  vm.runInContext(`var popoutJtcatQso = null, remoteJtcatQso = null, jtcatAutoCqMode = 'off';
var jtcatFullAutoCq = true, jtcatFullAutoCqOwner = 'popout', jtcatFullAutoCqModifier = '';
var jtcatHuntFallbackMode = '', jtcatHuntQuietPeriods = 0;
var jtcatFullAutoCqUnanswered = 0, jtcatFullAutoCqPaused = false, jtcatFullAutoCqLastActivity = 0;
var jtcatAutoCqWorkedSession = new Set();
${fns}
this.cycle = async function (texts, periodKey) {
  const results = texts.map(([text, db]) => ({ text, db, df: 1500, slot: 'odd' }));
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
this.hunt = jtcatHuntCallers;
this.resume = jtcatResumeRunCq; this.fallbackTick = jtcatHuntCqFallbackTick; this.workable = jtcatWorkableCallers;`, ctx);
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

// --- Hunt's own fallback Run (#1320) ------------------------------------------
// Hunt was on, nobody was calling CQ, so Hunt calls CQ itself.
function fallback(over) {
  const h = harness(Object.assign({ jtcatHuntCqFallback: true }, over));
  h.ctx.jtcatHuntFallbackMode = 'all';
  return h;
}
const doneWith = (call) => ({ mode: 'cq', phase: 'done', call, myCall: ME, myGrid: 'EM12', txRetries: 0 });

test('fallback Run: a station the operator cancelled is not answered; in a Run the operator started it is', async () => {
  for (const waitingToo of [false, true]) {
    const h = fallback();
    h.ctx.hunt.drop('N8PFK');
    h.ctx.setQso(await h.ctx.jtcatBuildCqQso());
    await h.ctx.cycle([['W5XY N8PFK EM79', -2]].concat(waitingToo ? [['W5XY KD0AA EN34', -20]] : []), 'P1');
    assert.strictEqual(h.ctx.getQso().call, waitingToo ? 'KD0AA' : null, 'never the cancelled one');
    assert.ok(!h.engine.msg.includes('N8PFK') && !h.tx.some((m) => m.includes('N8PFK')));
  }
  // After a QSO: the CQ goes out, not an answer to them.
  const after = fallback();
  after.ctx.hunt.drop('N8PFK');
  after.ctx.setQso(doneWith('K1ABC'));
  await after.ctx.cycle([['W5XY N8PFK EM79', -2]], 'P1');
  assert.deepStrictEqual(after.built, ['CQ']);
  // With the queue off the state machine picks, and skips them the same.
  const plain = fallback({ jtcatAnswerCallers: false });
  plain.ctx.hunt.drop('N8PFK');
  plain.ctx.setQso(await plain.ctx.jtcatBuildCqQso());
  await plain.ctx.cycle([['W5XY N8PFK EM79', -2]], 'P1');
  assert.strictEqual(plain.ctx.getQso().call, null);

  const own = harness();
  own.ctx.hunt.drop('N8PFK');
  own.ctx.setQso(await own.ctx.jtcatBuildCqQso());
  await own.ctx.cycle([['W5XY N8PFK EM79', -2]], 'P1');
  assert.strictEqual(own.ctx.getQso().call, 'N8PFK', 'the operator\'s own Run answers everybody');
});

test('fallback Run: a cancelled station calling CQ is not a reason to go back to Hunt, nor for Hunt to wait', () => {
  const cq = (call) => [{ text: `CQ ${call} EM79`, db: -5, slot: 'odd' }];
  const h = fallback();
  h.ctx.hunt.drop('N8PFK');
  h.ctx.fallbackTick(cq('N8PFK'), 'FT8');
  assert.strictEqual(h.ctx.jtcatHuntFallbackMode, 'all', 'still filling in');
  h.ctx.fallbackTick(cq('KD0AA'), 'FT8');
  assert.strictEqual(h.ctx.jtcatHuntFallbackMode, '', 'somebody else: back to Hunt');
  assert.strictEqual(h.ctx.jtcatAutoCqMode, 'all');
  assert.strictEqual(h.ctx.workable(cq('N8PFK'), ME, {}).length, 0, 'Hunt does not pick them');
  const own = harness();
  own.ctx.hunt.drop('N8PFK');
  assert.strictEqual(own.ctx.workable(cq('N8PFK'), ME, {}).length, 1, 'a Run the operator started counts them');
});

test('TX off holds the fallback Run: no CQ after a QSO, none on resuming from a pause; Hunt waits', async () => {
  const held = (h) => {
    assert.deepStrictEqual(h.built, [], 'no CQ built');
    assert.strictEqual(h.engine._txEnabled, false, 'TX stays off');
    assert.strictEqual(h.ctx.jtcatHuntFallbackMode, '');
    assert.strictEqual(h.ctx.jtcatFullAutoCq, false);
    assert.strictEqual(h.ctx.jtcatAutoCqMode, 'all', 'Hunt is on again, and waits for TX');
    assert.strictEqual(h.ctx.getQso(), null);
  };
  const h = fallback();
  h.ctx.setQso(doneWith('K1ABC'));
  h.ctx.hunt.txSwitch(false);
  await h.ctx.cycle([['W5XY N8PFK EM79', -2]], 'P1');
  held(h);
  const p = fallback();
  p.ctx.jtcatFullAutoCqPaused = true;
  p.ctx.hunt.txSwitch(false);
  await p.ctx.resume(2);
  held(p);
  assert.ok(!p.catLog.some((l) => /RESUMING/.test(l)));
  // TX on: as before.
  const on = fallback();
  on.ctx.setQso(doneWith('K1ABC'));
  await on.ctx.cycle([], 'P1');
  assert.deepStrictEqual(on.built, ['CQ']);
});

test('TX off: Hunt does not fall back to calling CQ; TX on again, it does', () => {
  const h = harness({ jtcatHuntCqFallback: true });
  let period = 0, started = 0;
  Object.assign(h.ctx, { jtcatFullAutoCq: false, jtcatAutoCqMode: 'all', _jtcatHuntQuietPeriod: '', JTCAT_HUNT_FALLBACK_PERIODS: 3,
    jtcatPeriodUtc: () => ++period, jtcatHuntFallbackStart: () => { started++; } });
  h.ctx.hunt.txSwitch(false);
  for (let i = 0; i < 8; i++) h.ctx.fallbackTick([], 'FT8');
  assert.strictEqual(started, 0);
  h.ctx.hunt.txSwitch(true);
  for (let i = 0; i < 3; i++) h.ctx.fallbackTick([], 'FT8');
  assert.strictEqual(started, 1);
});

test('TX off in the fallback\'s CQ, pressed on the window or the phone: Hunt waits, and the window is told', () => {
  for (const [from, to] of [["ipcMain.on('jtcat-enable-tx'", '\n  });\n'], ["remoteServer.on('jtcat-enable-tx'", '\n  });\n']]) {
    const h = fallback();
    let push = 0, handler = null;
    const on = { on: (ch, fn) => { handler = fn; } };
    Object.assign(h.ctx, { ipcMain: on, remoteServer: on, jtcatNoteOperatorAtRadio() {}, jtcatRr73WatchClear() {}, jtcatTxStatePush: () => { push++; }, jtcatHuntCallers: h.ctx.hunt });
    const a = main.indexOf(from);
    vm.runInContext(main.slice(a, main.indexOf(to, a) + to.length), h.ctx);
    const press = (v) => (from.startsWith('ipc') ? handler({}, v) : handler({ enabled: v }));
    h.ctx.setQso({ mode: 'cq', phase: 'cq', call: null, myCall: ME });
    h.engine._txEnabled = true;
    press(false);
    assert.strictEqual(h.ctx.jtcatHuntFallbackMode, '');
    assert.strictEqual(h.ctx.jtcatAutoCqMode, 'all');
    assert.strictEqual(h.ctx.getQso(), null);
    assert.strictEqual(h.engine._txEnabled, false);
    assert.strictEqual(push, 1);
    press(true);
    assert.strictEqual(push, 2);
    assert.strictEqual(h.ctx.hunt.txHeld(), false);
    // In a fallback contact: the cycle's own tick leaves it after a minute.
    const real = Date.now; // the lib keeps this process's clock
    let late = 0;
    Date.now = () => real() + late;
    let g;
    try { g = fallback(); } finally { Date.now = real; }
    g.ctx.setQso({ mode: 'cq', phase: 'cq-report', call: 'N8PFK', myCall: ME, _auto: true });
    g.ctx.hunt.txSwitch(false);
    g.ctx.fallbackTick([], 'FT8');
    assert.strictEqual(g.ctx.getQso().call, 'N8PFK');
    late = 61000;
    g.ctx.settings.jtcatHuntCqFallback = false; // "Hunt calls CQ" switched off meanwhile
    g.ctx.fallbackTick([], 'FT8');
    assert.strictEqual(g.ctx.getQso(), null);
  }
});

test('TX off while the fallback\'s CQ is on the air: the message ends by itself, PTT and tones together; no CQ after it', async () => {
  const h = fallback();
  let cut = 0;
  h.engine.txComplete = () => { cut++; h.engine._txActive = false; };
  h.ctx.setQso({ mode: 'cq', phase: 'cq', call: null, myCall: ME, _auto: true });
  Object.assign(h.engine, { _txEnabled: true, _txActive: true });
  h.ctx.hunt.txSwitch(false);
  h.ctx.fallbackTick([], 'FT8');
  await h.ctx.resume(2);
  assert.strictEqual(cut, 0, 'PTT is not released under the tones');
  assert.strictEqual(h.engine._txActive, true);
  assert.strictEqual(await h.ctx.rearmCq('popout'), false);
  assert.strictEqual(cut, 0);
  assert.deepStrictEqual(h.built, []);
  h.engine._txActive = false; // the end of the message
  h.ctx.fallbackTick([], 'FT8');
  assert.strictEqual(cut, 0);
  assert.strictEqual(h.ctx.jtcatHuntFallbackMode, '');
  assert.strictEqual(h.ctx.jtcatAutoCqMode, 'all');
  assert.strictEqual(h.ctx.getQso(), null);
});

test('TX off for minutes with the operator\'s own contact in the fallback Run: it stays with its message, then Hunt is free', async () => {
  for (const where of ['popoutJtcatQso', 'remoteJtcatQso']) {
    const real = Date.now;
    let late = 0;
    Date.now = () => real() + late;
    let h;
    try { h = fallback(); } finally { Date.now = real; }
    vm.runInContext(`${where} = { mode: 'reply', phase: 'reply', call: 'N8PFK', myCall: 'W5XY', txRetries: 0 }`, h.ctx);
    h.engine.msg = 'N8PFK W5XY EM12';
    h.ctx.hunt.txSwitch(false);
    for (let i = 0; i < 10; i++) { late += 15000; h.ctx.fallbackTick([], 'FT8'); }
    assert.strictEqual(vm.runInContext(`${where}.call`, h.ctx), 'N8PFK');
    assert.strictEqual(h.engine.msg, 'N8PFK W5XY EM12');
    // It ends: the window's surface re-arms Run, the phone's is cleared.
    if (where === 'popoutJtcatQso') { vm.runInContext("popoutJtcatQso.phase = 'done'", h.ctx); await h.ctx.rearmCq('popout'); }
    else { vm.runInContext('remoteJtcatQso = null', h.ctx); h.ctx.fallbackTick([], 'FT8'); }
    assert.strictEqual(h.ctx.getQso(), null);
    assert.strictEqual(h.ctx.jtcatAutoCqMode, 'all');
    assert.deepStrictEqual(h.built, []);
  }
});

test('the CQ and the answer of a fallback Run are marked as not the operator\'s; in a Run of the operator\'s they are not', async () => {
  for (const auto of [true, false]) {
    const h = auto ? fallback() : harness();
    Object.assign(h.ctx, { myGrid: 'EM12', buildCqTxMsg: () => 'CQ W5XY EM12', jtcatCqSlot() {}, StationClock: { now: () => 0 } });
    vm.runInContext(fnSrc('async function jtcatBuildCqQso('), h.ctx);
    assert.strictEqual((await vm.runInContext("jtcatBuildCqQso('')", h.ctx))._auto, auto, 'CQ');
    h.ctx.setQso(doneWith('K1ABC'));
    for (const p of ['P1', 'P2']) { vm.runInContext(`jtcatRunCallersTick([{ text: 'W5XY N8PFK EM79', db: -5, df: 1500, slot: 'odd' }])`, h.ctx); h.clock.t += 30000; }
    await h.ctx.rearmCq('popout');
    assert.strictEqual(h.ctx.getQso().call, 'N8PFK');
    assert.strictEqual(h.ctx.getQso()._auto, auto, 'answer');
  }
  assert.ok(/_auto: true \}; \/\/ Hunt chose it/.test(fnSrc('async function jtcatTryAnswerDirectCaller(')));
});

test('stopped while the next CQ is encoded (Halt, TX off): no CQ is left behind, and Hunt is not switched on by it', async () => {
  const slow = (h, during) => { h.ctx.jtcatBuildCqQso = async () => { h.engine._txEnabled = true; during(); return { mode: 'cq', phase: 'cq', call: null, txMsg: 'CQ W5XY EM12' }; }; };
  const h = fallback();
  h.ctx.setQso(doneWith('K1ABC'));
  slow(h, () => h.ctx.hunt.txSwitch(false));
  assert.strictEqual(await h.ctx.rearmCq('popout'), false);
  assert.strictEqual(h.ctx.getQso(), null);
  assert.strictEqual(h.engine._txEnabled, false);
  // The first CQ of the fallback, the same; and a Halt there leaves Hunt off.
  for (const how of ['tx', 'halt']) {
    const s = harness({ jtcatHuntCqFallback: true });
    Object.assign(s.ctx, { JtcatRunRefusal: require('../lib/jtcat-run-refusal'), jtcatModeHopEnabled: () => false, clearSpotTarget() {}, jtcatQuietPick: () => ({ hz: 1500 }),
      jtcatSessionLimitStart() {}, JtcatQuietFreq: { describePick: () => '' }, JTCAT_HUNT_FALLBACK_PERIODS: 3, jtcatFullAutoCq: false, jtcatAutoCqMode: 'all' });
    s.engine.setTxFreq = () => {};
    vm.runInContext(fnSrc('async function startFullAutoCq(') + fnSrc('async function jtcatHuntFallbackStart('), s.ctx);
    slow(s, () => { if (how === 'tx') s.ctx.hunt.txSwitch(false); else { s.ctx.jtcatHuntFallbackMode = ''; vm.runInContext("stopFullAutoCq('Halt')", s.ctx); } });
    await vm.runInContext('jtcatHuntFallbackStart()', s.ctx);
    assert.strictEqual(s.ctx.getQso(), null, how);
    assert.strictEqual(s.engine._txEnabled, false);
    assert.strictEqual(s.ctx.jtcatAutoCqMode, how === 'tx' ? 'all' : 'off');
  }
});

test('Field Day in the fallback Run: a cancelled or Never answer station is not answered, a worked one is, as before', async () => {
  const run = async (set) => {
    const h = fallback();
    set(h);
    h.ctx.setQso({ mode: 'cq', phase: 'cq', call: null, fd: true, myExch: '2A STX', myCall: ME, txMsg: 'CQ FD W5XY EM12', txRetries: 0 });
    vm.runInContext("processPopoutJtcatQso([{ text: 'W5XY N8PFK 3A OH', db: -5, df: 900, slot: 'odd' }, { text: 'W5XY KD0AA 1D MN', db: -15, df: 1500, slot: 'odd' }])", h.ctx);
    return h.ctx.getQso().call;
  };
  assert.strictEqual(await run(() => {}), 'N8PFK');
  assert.strictEqual(await run((h) => h.ctx.hunt.drop('N8PFK')), 'KD0AA');
  assert.strictEqual(await run((h) => { h.ctx.jtcatIgnoreList = () => ['N8PFK']; }), 'KD0AA');
  assert.strictEqual(await run((h) => h.ctx.workedSet.add('N8PFK')), 'N8PFK');
});

test('a late answer waits for main.js\'s own limits: the SWR guard, the session limit, and when callers are answered at all', () => {
  const late = (set) => {
    const h = harness();
    Object.assign(h.ctx, { jtcatFullAutoCq: false, jtcatAutoCqMode: 'all' });
    h.engine._txEnabled = true;
    h.ctx.setQso({ mode: 'reply', phase: 'reply', call: 'K2BBB', _hunt: true });
    h.ctx.hunt.gaveUp({ call: 'K1AAA', _hunt: true }, h.engine);
    h.ctx.hunt.tick([{ text: 'W5XY K1AAA -07', db: -11, df: 1500, slot: 'odd' }]);
    set(h);
    return h.ctx.hunt.lateAnswer();
  };
  assert.strictEqual(late(() => {}), true);
  assert.strictEqual(late((h) => { h.ctx.jtcatSwrLatchBlocksHunt = () => true; }), false, 'SWR guard');
  assert.strictEqual(late((h) => { h.ctx.JtcatSessionLimit.mayStartNew = () => false; }), false, 'session limit');
  assert.strictEqual(late((h) => { h.ctx.settings.jtcatAnswerCallers = false; }), false, 'setting off');
  assert.strictEqual(late((h) => { h.ctx.settings.jtcatHoundMode = true; }), false, 'hound');
  assert.strictEqual(late((h) => { h.engine._autoSeq = false; }), false, 'Auto-Seq off');
  assert.strictEqual(late((h) => { h.ctx.jtcatFdContext = () => ({ myExch: '2A STX' }); }), false, 'Field Day');
});

test('TX off in Hunt: no RR73 resend and no spot target call; without Hunt they are as before', () => {
  const resend = (held) => {
    const h = harness({ jtcatResendRr73: true });
    Object.assign(h.ctx, { jtcatFullAutoCq: false, jtcatAutoCqMode: 'all', jtcatHuntCallers: h.ctx.hunt, remoteJtcatSetTxMsg() {} });
    h.ctx.settings.jtcatAnswerCallers = false; // a caller would win over the resend
    const a = main.indexOf("const JtcatRr73Resend = require("), b = main.indexOf('function popoutJtcatOnDone(', a);
    vm.runInContext(main.slice(a, b).replace('./lib/', '../lib/') + '\nthis.arm = jtcatRr73WatchOnDone; this.watchTick = jtcatRr73WatchTick; this.watch = _jtcatRr73Watch;', h.ctx);
    const q = { mode: 'cq', phase: 'done', call: 'K1ABC', myCall: ME, txMsg: 'K1ABC W5XY RR73', _txSentMsg: 'K1ABC W5XY RR73', _closeOn: 'R-07', _closeSlot: 'even', _logged: true, txRetries: 0 };
    const rep = [{ text: 'W5XY K1ABC R-07', db: -5, df: 1500, slot: 'odd' }];
    return { h, q, rep };
  };
  let r = resend();
  assert.strictEqual(r.h.ctx.arm('popout', r.q, rep(r), r.h.engine), true, 'TX on: sent again');
  r = resend();
  r.h.ctx.hunt.txSwitch(false);
  assert.strictEqual(r.h.ctx.arm('popout', r.q, rep(r), r.h.engine), false);
  assert.strictEqual(r.h.ctx.watch.popout, null, 'nor watched: it would go out when TX comes on');
  assert.strictEqual(r.h.engine._txEnabled, false);
  // Armed before TX went off.
  r = resend();
  r.h.ctx.arm('popout', r.q, null, r.h.engine);
  assert.ok(r.h.ctx.watch.popout);
  r.h.ctx.hunt.txSwitch(false);
  assert.strictEqual(r.h.ctx.watchTick('popout', rep(r), r.h.engine), false);
  assert.strictEqual(r.h.engine._txEnabled, false);
  assert.ok(/tgt\.status === 'armed' && !popoutJtcatQso && !remoteJtcatQso && !jtcatFullAutoCq && !jtcatHuntCallers\.quiet\(\)\) \{/.test(main), 'the spot target watcher');
  function rep(x) { return x.rep; }
});

test('wiring (#1320): TX off holds Hunt before callers and CQs; Cancel and Skip drop the station on both surfaces', () => {
  assert.ok(/if \(jtcatAutoCqMode !== 'off' && !popoutJtcatQso && !remoteJtcatQso\) \{[\s\S]{0,200}if \([^\n]* && !jtcatHuntCallers\.txHeld\(\)\) \{[\s\S]{0,500}jtcatTryAnswerDirectCaller\([\s\S]{0,300}jtcatWorkableCallers\(/.test(main));
  assert.strictEqual(main.split('jtcatHuntCallers.txSwitch(enabled);').length, 3);
  for (const s of ['remote', 'popout']) {
    assert.ok(main.includes(`jtcatHuntCallers.drop(${s}JtcatQso && ${s}JtcatQso.call);`), s + ' Cancel');
    assert.ok(main.includes(`${s}JtcatQso = null; jtcatHuntCallers.drop(q.call);`), s + ' Skip');
  }
  assert.ok(fnSrc('async function jtcatSupersedeQsos(').includes('jtcatHuntCallers.operatorStarts(newCall);'));
  assert.ok(fnSrc('function jtcatHandleRetryStall(').includes('jtcatHuntCallers.gaveUp(qso, o.engine);'));
  assert.ok(/!wasHunting\) jtcatHuntCallers\.started\(\);/.test(fnSrc('function setJtcatHuntMode(')));
  // Hunt's own call is marked as Hunt's: without it no late answer is ever gone back to.
  assert.ok(/jtcatHuntStatusWorking\(best\.call\);[\s\S]{0,1800}const qso = \{[^}]*_hunt: true/.test(main));
  // Hunt off forgets who called.
  assert.ok(/if \(m === 'off'\) \{\n {4}jtcatAutoCqWorkedSession\.clear\(\);\n {4}jtcatHuntCallers\.clear\(\);/.test(fnSrc('function setJtcatHuntMode(')));
  // The operator's own starts lift TX off: a CQ on both surfaces, Run (never the fallback).
  assert.strictEqual(main.split('ft8Engine._txEnabled = true; jtcatHuntCallers.operatorStarts();').length, 3);
  assert.ok(/if \(!auto\) jtcatHuntCallers\.operatorStarts\(\);/.test(fnSrc('async function startFullAutoCq(')));
  // The window's TX button is told after each change it cannot see in the engine.
  assert.strictEqual(main.split("jtcatManager.on('tx-enabled', jtcatTxStatePush)").length, 3, 'single-band and multi-slice');
  assert.ok(/jtcatHuntStatusClear\(\);\s*jtcatTxStatePush\(\);/.test(fnSrc('function broadcastAutoCqState(')), 'Hunt on or off');
  assert.ok(fnSrc('function stopJtcat(').includes('jtcatTxStatePush();'));
  assert.ok(/send\('jtcat-full-auto-cq-state', state\); jtcatTxStatePush\(\);/.test(fnSrc('function broadcastFullAutoCqState(')), 'Run on, off or paused');
  assert.ok(/send\('jtcat-auto-cq-state', jtcatAutoCqStatePayload\(\)\); jtcatTxStatePush\(\);/.test(main), 'a window just opened');
  const feed = main.indexOf('jtcatHuntCallers.tick(data.results || []);');
  const done = main.indexOf("if (remoteJtcatQso && remoteJtcatQso.phase === 'done') {", feed);
  const late = main.indexOf('jtcatHuntCallers.beforePick(data.mode);', done);
  assert.ok(feed > 0 && done > feed && late > done && late < main.indexOf('jtcatTryAnswerDirectCaller(results, myCall, myGrid);', late), 'fed before the QSO is cleared');
  const web = readSrc(path.join(ROOT, 'renderer', 'remote.js'));
  assert.ok(/ft8Send\(\{ type: 'jtcat-cancel-qso' \}\); ft8Send\(\{ type: 'jtcat-enable-tx', enabled: false \}\);/.test(web), 'the web page\'s TX button');
});

test('vm: Send 73 makes the QSO the operator\'s, and the 73 is put on its slot with TX on', () => {
  for (const mark of ['_hunt', '_auto']) {
    const ctx = { _jtcatStateMachine: require('../lib/jtcat-state-machine'), sendCatLog() {} };
    vm.createContext(ctx);
    vm.runInContext(fnSrc('function jtcatSendStashed73('), ctx);
    const q = { mode: 'reply', phase: 'r+report', call: 'N8PFK', myCall: 'W5XY', report: '-05', sentReport: '-10', txRetries: 9, [mark]: true };
    const eng = { _txEnabled: false, setTxSlot(s) { this.slot = s; } };
    let sent = '';
    assert.strictEqual(ctx.jtcatSendStashed73({ q, slot: 'odd' }, eng, (m) => { sent = m; }), true);
    assert.match(sent, /^N8PFK W5XY (RR)?73$/);
    assert.deepStrictEqual([q._hunt || q._auto, q.txRetries, eng.slot, eng._txEnabled], [false, 0, 'odd', true]);
  }
});

(async () => {
  for (const run of pending) await run();
  console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
  if (failures.length) { console.log('FAILED: ' + failures.join('; ')); process.exit(1); }
})();
