'use strict';
// JTCAT: send our RR73 (or 73) again when the other station repeats the
// message we closed the QSO on (#1243). Off unless the operator turns on
// settings.jtcatResendRr73 ("Send RR73 again when the other station repeats
// its report"): it is an automatic transmission.
//
// The miss it covers: we send RR73 to answer their R-report, the QSO closes,
// but they never decoded the RR73 (fading, QRM, or a late start), so they send
// the same R-report again. WSJT-X answers that repeat with RR73 again; JTCAT
// used to sit silent and the operator had to double-click. Calling CQ, the
// closing message is their R-report (or their report); hunting it is their
// R-report (we opened with a report) or their RR73/RRR (we answered with 73).
// A repeated plain 73 needs nothing back and never triggers.
//
// Two places use it, so the rule is the same in both:
//  - the courtesy leg in lib/jtcat-state-machine.js, when their repeat lands
//    in the cycle the leg would have closed (resendInLeg);
//  - main.js after the QSO has closed: armWatch when the done QSO is cleared,
//    then watchStep on each decode cycle until it resends, expires or is
//    cancelled. WATCH_PERIODS decode cycles = their next 2 transmissions.
// At most MAX_RESENDS per QSO. The QSO object is reused, so q._logged keeps
// txLogsQso from logging it again; lib/jtcat-relog-guard.js is the backstop.
//
// Pure: no Electron, no engine. main owns the watch slots and the clock.

const JtcatParser = require('../renderer/jtcat-parser');

const MAX_RESENDS = 2;
const WATCH_PERIODS = 4;

function _tokens(text) {
  return String(text || '').toUpperCase().replace(/[<>]/g, '').trim().split(/\s+/).filter(Boolean);
}

/** The part of their message after the two calls: "R-05", "RR73", "-12". */
function closingPayload(text) {
  const t = _tokens(text);
  return t.length >= 3 ? t.slice(2).join(' ') : '';
}

/** A closing message whose repeat means "I did not copy your RR73/73". */
function payloadQualifies(p) {
  return /^R?[+-]\d{2}$/.test(p || '') || p === 'RR73' || p === 'RRR';
}

/** Our courtesy message: RR73 or 73 to this QSO's station. */
function _courtesyIsFinal(q) {
  const t = _tokens(q.txMsg);
  return t.length === 3 && (t[2] === 'RR73' || t[2] === '73')
    && t[0] === _tokens(q.call)[0] && t[1] === _tokens(q.myCall)[0];
}

/** Could this QSO's courtesy message be sent again (setting aside the count)? */
function eligible(q) {
  return !!q && !q.fd && !q.hound && !!q.call && !!q.myCall
    && payloadQualifies(q._closeOn) && _courtesyIsFinal(q);
}

function canResend(q, enabled) {
  return !!enabled && eligible(q) && (q._rr73Resends || 0) < MAX_RESENDS;
}

/** Their decode repeating the exact message we closed on, or null. */
function findRepeat(q, results) {
  if (!q || !Array.isArray(results)) return null;
  const me = _tokens(q.myCall)[0];
  const them = _tokens(q.call)[0];
  return results.find((d) => {
    const text = String((d && d.text) || '');
    if (text.indexOf(';') >= 0) return false;
    const t = _tokens(text);
    return t.length >= 3 && t[0] === me && t[1] === them && t.slice(2).join(' ') === q._closeOn;
  }) || null;
}

/** Another station calling us directly this cycle ("MYCALL OTHER ..."), or null. */
function otherCaller(q, results) {
  if (!q || !Array.isArray(results)) return null;
  const me = _tokens(q.myCall)[0];
  const them = _tokens(q.call)[0];
  return results.find((d) => {
    const t = _tokens(d && d.text);
    return t.length >= 2 && t[0] === me && t[1] !== them && t[1] !== me
      && JtcatParser.looksLikeCallsign(t[1]);
  }) || null;
}

/**
 * The courtesy leg would close now (our RR73/73 went out and the TX ended).
 * If their repeat is in this cycle, mark the QSO to send the courtesy message
 * again and return the decode; else null.
 * @param {object} o  { enabled, txOn, answersCallers }
 *   answersCallers: something would answer a new station calling us (Answer
 *   stations that call me with Hunt or Run on); then a new caller wins.
 */
function resendInLeg(q, results, o) {
  o = o || {};
  if (o.txOn === false || !canResend(q, o.enabled)) return null;
  const rep = findRepeat(q, results);
  if (!rep) return null;
  if (o.answersCallers && otherCaller(q, results)) return null;
  q._rr73Resends = (q._rr73Resends || 0) + 1;
  q._txSentMsg = null;   // the leg now waits for the resend to go out
  q._courtesyWaits = 0;
  return rep;
}

/**
 * A closed QSO to keep watching, or null when it cannot be resent (setting
 * off, Field Day, hound, Skip's 73, out of resends, or the courtesy message
 * never actually went out).
 * @param {object} o { enabled, band, mode }
 */
function armWatch(q, o) {
  o = o || {};
  if (!canResend(q, o.enabled)) return null;
  if (q._txSentMsg !== q.txMsg) return null;
  return {
    q,
    periodsLeft: WATCH_PERIODS,
    band: String(o.band || '').toUpperCase(),
    mode: String(o.mode || '').toUpperCase(),
    slot: q._closeSlot || null,
  };
}

/**
 * One decode cycle of a watch.
 * @param {object} w   from armWatch
 * @param {object} c   { results, current, runShellOk, enabled, autoSeq,
 *                       band, mode, answersCallers }
 *   current: the QSO now on that surface (null when idle).
 *   runShellOk: Run owns the surface, so its fresh CQ may be interrupted.
 * @returns {{action:'resend'|'wait'|'expire'|'cancel', reason?:string, decode?:object}}
 */
function watchStep(w, c) {
  c = c || {};
  if (!w || !w.q) return { action: 'cancel', reason: 'nothing to watch' };
  if (!c.enabled) return { action: 'cancel', reason: 'setting off' };
  if (c.autoSeq === false) return { action: 'cancel', reason: 'auto-sequence off' };
  const band = String(c.band || '').toUpperCase();
  const mode = String(c.mode || '').toUpperCase();
  if ((w.band && band && band !== w.band) || (w.mode && mode && mode !== w.mode)) {
    return { action: 'cancel', reason: 'band or mode changed' };
  }
  const cur = c.current;
  if (cur && cur !== w.q) {
    const freshCq = cur.mode === 'cq' && cur.phase === 'cq' && !cur.call;
    if (!(freshCq && c.runShellOk)) return { action: 'cancel', reason: 'a new QSO started' };
  }
  if (!canResend(w.q, true)) return { action: 'cancel', reason: 'no resends left' };
  const rep = findRepeat(w.q, c.results);
  if (rep) {
    if (c.answersCallers && otherCaller(w.q, c.results)) {
      return { action: 'cancel', reason: 'another station is calling you' };
    }
    return { action: 'resend', decode: rep };
  }
  w.periodsLeft -= 1;
  if (w.periodsLeft <= 0) return { action: 'expire' };
  return { action: 'wait' };
}

/** Put a watched QSO back on its courtesy leg for one more send. */
function reopen(q) {
  q._rr73Resends = (q._rr73Resends || 0) + 1;
  q.phase = q.mode === 'cq' ? 'cq-rr73' : '73';
  q._txSentMsg = null;
  q._courtesyWaits = 0;
  q.txRetries = 0;
  return q;
}

/** The session-log line for a resend. */
function resendLogLine(q, decode) {
  const what = _tokens(q.txMsg)[2] || 'RR73';
  const n = q._rr73Resends || 0;
  return `[JTCAT] ${q.call} repeated "${closingPayload(decode && decode.text)}": they did not copy our ${what}. `
    + `Sending it again (${n} of ${MAX_RESENDS}); the QSO is already logged and is not logged again.`;
}

module.exports = {
  MAX_RESENDS,
  WATCH_PERIODS,
  closingPayload,
  payloadQualifies,
  eligible,
  canResend,
  findRepeat,
  otherCaller,
  resendInLeg,
  armWatch,
  watchStep,
  reopen,
  resendLogLine,
};
