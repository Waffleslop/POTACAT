'use strict';

// JTCAT Spot Target: when a finished QSO ends the target, and when the
// watcher must not call (#518).
//
// Clicking an FT8/FT4 spot arms a target ('armed'); the watcher in main.js
// calls the station on their next CQ or tail-end RR73 and marks it 'engaged'.
// If the operator answered that station himself (double-click or Hunt) before
// the watcher fired, the target stayed 'armed'. The QSO finished and was
// logged, but the done-blocks only cleared an 'engaged' target, so the
// watcher then called the station again with the grid on their next CQ, as
// if the QSO had never happened, until the 10-minute expiry.
//
// Two rules close it:
//   1. Any finished QSO (done, Skip, Cancel) with the target's call clears the
//      target, whatever its status.
//   2. The watcher refuses to call a station that is already worked (the
//      session, the Log QSO review hold, or the log per worked-before policy).
//
// And one for whom it calls (#1430): only the station that was clicked. The
// comparison used to be the base call alone, so with a W1AW/2NJ spot clicked
// the watcher answered a CQ from W1AW/8OH. lib/same-station.js decides:
// K1ABC/P is K1ABC, W1AW/8OH is not W1AW/2NJ.
//
// Pure: main owns the target, the worked check and the log line.

const JtcatParser = require('../renderer/jtcat-parser');
const { sameStation, identityOf } = require('./same-station');

/** Is `call` (as decoded) the station this target was set for? */
function isTarget(target, call) {
  return !!(target && call) && sameStation(target.call, call);
}

/** The opening to call the target on, or null: { trigger: 'cq' | 'tail', call }
 *  when this decode is the target's own CQ or its last message to another. */
function openingFor(target, text, myCall) {
  const hit = target ? JtcatParser.classifySpotTargetTrigger(text, target.call, myCall) : null;
  return hit && isTarget(target, hit.call) ? hit : null;
}

/** Does a QSO with `qsoCall` that just finished (done, Skip or Cancel) end
 *  this spot target? True when the calls are the same station, whatever the
 *  target's status ('armed' or 'engaged'). A QSO held under the bare call also
 *  ends it: a Hound calls W1AW/2NJ as W1AW. */
function qsoEndClearsTarget(target, qsoCall) {
  if (!target || !target.call || !qsoCall) return false;
  const q = identityOf(qsoCall);
  return isTarget(target, qsoCall) || (!!q.base && !q.place && q.base === identityOf(target.call).base);
}

/** Must the watcher refuse to call this target? `isWorked(call)` is main's
 *  jtcatIsWorkedCall on the current band and mode. */
function watcherRefusesWorked(target, isWorked) {
  if (!target || !target.call || typeof isWorked !== 'function') return false;
  return !!isWorked(target.call);
}

/** The one CAT log line for a refusal. */
function refusalLogLine(call, band, mode) {
  const where = [band, mode].filter(Boolean).join(' ');
  return `[JTCAT] Spot target ${call} already worked${where ? ' on ' + where : ''}: not calling again`;
}

module.exports = { isTarget, openingFor, qsoEndClearsTarget, watcherRefusesWorked, refusalLogLine };
