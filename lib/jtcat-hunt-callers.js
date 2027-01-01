'use strict';
/**
 * Hunt's waiting callers (#323, #1320) and the operator's TX off.
 *
 * With "Answer stations that call me" on, Hunt keeps its own queue
 * (lib/jtcat-run-callers.js RunCallerQueue): who called us while Hunt was busy
 * with somebody else, answered in the order they called; and a station Hunt
 * gave up on that answers late is gone back to, once.
 *
 * Two things here only ever hold a transmission back:
 * - A station the operator cancelled or skipped is never picked by Hunt again
 *   until Hunt is switched off and on, or the operator calls it. That holds
 *   while Hunt's own fallback Run fills in too; in a Run the operator started,
 *   every station may be answered (skips).
 * - After TX off by the operator, Hunt starts nothing, because every start turns
 *   TX on (txHeld). Only the operator lifts that: the TX button, or starting
 *   Hunt, Run, a CQ or a reply. An engine whose TX is on is no proof of it: a
 *   final 73 or a resend turns it on too. A fallback Run ends (leaveHeld): Hunt
 *   is back, and waits. What Hunt or the fallback started itself is left after a
 *   minute, so it cannot go out much later; the operator's own pick never is.
 *
 * Nothing here transmits. main.js hands over what it reads and does (`shack`):
 *   engines()                every engine that could transmit, the one Hunt uses first
 *   qso(surface)             the QSO of 'popout' or 'remote', or null; _auto or _hunt on it: not the operator's pick
 *   hunting()                Hunt is on (not while the fallback Run fills in)
 *   fillingIn()              Hunt's own fallback Run is on
 *   runOn()                  Run is on, whoever started it
 *   answers()                "Answer stations that call me" applies now
 *   myCall(), bandMode(engine), sessionKey(call, band, mode), windowMs()
 *   blocked(call, band, mode) worked before, Never answer, waiting in the Log QSO window
 *   slotOk(slot), mayStart() the TX slot lock; the SWR guard and the session limit
 *   letGo(surface)           drop that surface's QSO and tell it
 *   backToHunt()             end the fallback Run, with its QSO, and be Hunt again
 *   status, log              lib/jtcat-hunt-status.js; the CAT log
 */
const JtcatParser = require('../renderer/jtcat-parser');
const RunCallers = require('./jtcat-run-callers');

/** The operator's TX off, and what it holds back. */
function createTxHold(shack, now, queue) {
  let txOff = false; // the operator turned TX off (not: a QSO ended)
  let txOffAt = 0;

  /** TX off by the operator, and nothing started by them since. */
  function txHeld() { return txOff; }

  /** Nothing automatic goes out: TX is off, and what is on is Hunt or its fallback Run. */
  function quiet() { return txOff && (shack.hunting() || shack.fillingIn()); }

  /** The operator's TX button, on any surface. Off reaches every slice. */
  function txSwitch(on) {
    if (on) operatorStarts();
    else {
      if (!txOff) txOffAt = now();
      txOff = true;
      queue.clear({ keepDropped: true }); // nobody who called is answered later
    }
    for (const e of on ? [shack.engines()[0]] : shack.engines()) if (e) e._txEnabled = !!on;
    if (on) return;
    leaveHeld();
    if (shack.hunting()) shack.status.txOff();
  }

  /** The operator started a CQ, a Run, or a call to this station: TX is theirs again. */
  function operatorStarts(call) {
    txOff = false;
    shack.status.txOn();
    if (call) queue.undrop(call);
  }

  /**
   * TX is off: leave what Hunt started by itself. Each decode cycle, and at TX off.
   * - Its fallback Run ends and Hunt waits: the CQ would sit there, take a
   *   caller, and go out whenever TX comes on.
   * - A contact under way is kept for as long as a caller is, in case TX comes
   *   on again at once.
   * - The operator's own pick is left alone, on any surface. Until it is over
   *   the fallback Run stays on (ending it would empty the engine's message),
   *   silent, because rearmCq asks first.
   * - Never during an over: the message goes out to its end with PTT on, as it
   *   does for any TX off.
   * over: the surface whose QSO just ended, when Run asks before its next CQ.
   */
  function leaveHeld(over) {
    const filling = shack.fillingIn();
    if (!txOff || !(filling || shack.hunting()) || shack.engines().some((e) => e && e._txActive)) return;
    const on = ['popout', 'remote'].map((surface) => ({ surface, q: shack.qso(surface) })).filter((x) => x.q && x.surface !== over);
    if (on.some((x) => x.q.phase === 'done')) return; // the cycle that closes it marks it worked, and comes back here
    const own = on.some((x) => x.q.call && !x.q._auto && !x.q._hunt);
    const auto = on.filter((x) => !x.q.call || x.q._auto || x.q._hunt);
    const late = now() - txOffAt >= shack.windowMs();
    const go = auto.filter((x) => (x.q.call ? late : filling));
    for (const { surface, q } of go) {
      if (q.call) shack.log(`[JTCAT] TX stayed off: left the contact with ${q.call}, ${q._logged ? 'already logged' : 'not logged'}`);
      shack.letGo(surface);
    }
    if (own) { if (over) shack.letGo(over); return; }
    if (filling && go.length === auto.length) { shack.backToHunt(); shack.status.txOff(); }
    if (!filling && go.length) for (const e of shack.engines()) e.setTxMessage('');
  }

  /** What the TX button shows: TX is on, or Hunt will turn it on by itself. */
  function txShown() {
    return shack.engines().some((e) => e && e._txEnabled) || ((shack.hunting() || shack.fillingIn()) && !txHeld());
  }

  return { txHeld, quiet, txSwitch, txShown, operatorStarts, leaveHeld };
}

function createHuntCallers(shack, clock) {
  const now = clock || Date.now;
  const queue = new RunCallers.RunCallerQueue();
  const hold = createTxHold(shack, now, queue);

  const engine = () => shack.engines()[0] || null;
  const serves = () => shack.hunting() && shack.answers();
  const mayGoBack = (call, bm) => queue.mayGoBack(shack.sessionKey(call, bm.band, bm.mode));

  /** Hunt was switched on: that asks for TX, and forgets earlier cancels. */
  function started() { queue.clear(); hold.operatorStarts(); }

  /** Cancelled or skipped by the operator, and not in a Run of their own. */
  function skips(call) {
    return queue.isDropped(call) && (!shack.runOn() || shack.fillingIn());
  }

  /** Feed one decode cycle. The station of a QSO in progress is not waiting:
   *  its own machine is listening to it. */
  function tick(results) {
    // TX off: nobody who called is remembered until TX is on again, or a
    // caller would turn it back on later.
    if (hold.txHeld() || !serves()) { queue.clear({ keepDropped: true }); return; }
    const myCall = shack.myCall();
    if (!myCall) return;
    const { band, mode } = shack.bandMode(engine());
    queue.note(results, myCall, now(), band + '|' + mode, shack.windowMs());
    for (const q of [shack.qso('popout'), shack.qso('remote')]) {
      if (!q || !q.call) continue;
      queue.forget(q.call);
      if (q.phase === 'done') queue.noteCompleted(shack.sessionKey(q.call, band, mode));
    }
  }

  /** The waiting station Hunt answers next, or null. */
  function pick() {
    if (!serves() || !engine()) return null;
    const bm = shack.bandMode(engine());
    return queue.pick({
      nowMs: now(),
      windowMs: shack.windowMs(),
      scope: bm.band + '|' + bm.mode,
      confirmedOnly: true,
      isBlocked: (call) => (shack.blocked(call, bm.band, bm.mode) ? 'not answered' : ''),
      slotOk: shack.slotOk,
      rank: (list) => RunCallers.huntOrder(list, (call) => mayGoBack(call, bm)),
    }).best;
  }

  /**
   * Who Hunt answers in this decode cycle, or null: whoever has waited longest,
   * called now or during the last QSO (#323). Nobody in the queue (Field Day, a
   * decode the queue does not keep): the strongest of this cycle.
   *
   * A decode calls us when call1 is our call. That excludes CQs and our OWN
   * echoes (whose call1 is the other station, never us: the N3VD echo guard),
   * with no order-blind "contains both calls" ambiguity. Call2 must be a real
   * callsign the worked-before policy does not block (this band and mode, "Call
   * a station again after N days", the park rule). A bare "anywhere in the log,
   * ever" test here skipped a station worked days ago on a 1-day setting. A
   * station only tried this session (an abandon) is NOT skipped: that is the
   * callback we want to catch.
   * @returns {{ call: string, decode: object, results: object[] } | null}
   *   results: what the QSO's state machine is handed: this caller's decode and no
   *   other, because it answers the first one that calls us.
   */
  function next(results, myCall) {
    const bm = shack.bandMode(engine());
    const waiting = pick();
    let found = null;
    if (waiting) {
      const decode = RunCallers.answerDecode(waiting, myCall);
      found = { call: waiting.call, decode, results: [decode] };
    } else {
      const level = (d) => (d.db == null ? -999 : d.db);
      const best = results
        .map((d) => ({ d, parts: (d.text || '').toUpperCase().replace(/[<>]/g, '').trim().split(/\s+/) }))
        .filter(({ d, parts }) => parts.length >= 2 && parts[0] === myCall && parts[1] !== myCall
          && !/^(RR73|RRR|73)$/.test(parts[2] || '') // the end of a contact, not a call
          && JtcatParser.looksLikeCallsign(parts[1]) && !skips(parts[1]) && !shack.blocked(parts[1], bm.band, bm.mode)
          // A caller in our own locked slot can't be worked without moving.
          && shack.slotOk(d.slot))
        .sort((a, b) => level(b.d) - level(a.d))[0];
      if (!best) return null;
      found = { call: best.parts[1], decode: best.d, results: [best.d] };
    }
    queue.forget(found.call);
    // Gone back to once: not again after a second give-up (#1320).
    if (mayGoBack(found.call, bm)) queue.noteGoneBack(shack.sessionKey(found.call, bm.band, bm.mode));
    return found;
  }

  /** Hunt gave up on a station it chose itself: it goes back if they answer late. */
  function gaveUp(qso, eng) {
    if (!qso || !qso._hunt || !qso.call) return;
    const bm = shack.bandMode(eng || engine());
    queue.noteAbandoned(shack.sessionKey(qso.call, bm.band, bm.mode));
  }

  /** #1320: a station Hunt gave up on answers while Hunt is calling another
   *  that has not replied. Drop that call; the Hunt block answers the waiting
   *  station in the same cycle. Once per station given up on. */
  function lateAnswer() {
    const popout = shack.qso('popout'), remote = shack.qso('remote');
    const qso = popout || remote, eng = engine();
    if (!qso || (popout && remote) || !eng || !serves() || !shack.mayStart()) return false;
    const best = pick();
    const bm = shack.bandMode(eng);
    if (!RunCallers.lateAnswer({
      qso, best, txEnabled: eng._txEnabled, txActive: eng._txActive, isRetry: (call) => mayGoBack(call, bm),
    })) return false;
    shack.log(`[JTCAT Hunt] ${best.call} is answering late: leaving ${qso.call}, who has not replied`);
    eng._txEnabled = false;
    eng.setTxMessage('');
    shack.letGo(popout ? 'popout' : 'remote');
    return true;
  }

  /** Each decode cycle, before Hunt picks: say why it is quiet, go back to a late answer. */
  function beforePick(mode) {
    if (shack.hunting() && hold.txHeld()) shack.status.txOff();
    if (mode !== 'MSK144') lateAnswer(); // Hunt does not run in MSK144 (#685)
  }

  return {
    ...hold, started, skips, tick, next, gaveUp, lateAnswer, beforePick,
    drop: (call) => queue.drop(call),
    clear: () => queue.clear(),
  };
}

module.exports = { createHuntCallers };
