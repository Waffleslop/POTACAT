'use strict';
/**
 * Are two callsigns the same station? One rule for "is the station I hear the
 * one that is spotted at that park" (#1391): Hunt, the worked-before check,
 * JTCAT and WSJT-X logging, the Stations view's Park column and the re-spot.
 *
 * It used to be the base call alone. With several W1AW/<digit><state> stations
 * on the air at once, a contact with W1AW/4AL was logged at the parks of three
 * others, and one W1AW/ station at a park made Hunt call every W1AW/ station.
 *
 * Same base call, and then what else the call says:
 *   - /P, /M, /MM, /AM, /QRP, /QRPP, /LH, /R and /A say how a station
 *     operates, not which one it is. K1ABC and K1ABC/P are one station.
 *   - Anything else names a place: 4AL, KH6, VE3, 7. Two different places are
 *     two stations.
 *   - One call with a place and one without (K1ABC/4, K1ABC) are one station,
 *     since the short form is often what gets spotted. Except where many
 *     stations share the call at once: W1AW, and any call signed with a call
 *     area and its state, as ARRL's America250 stations are. Those match only
 *     when the place is the same.
 *
 * Pure. test/same-station-test.js.
 */

const JtcatParser = require('../renderer/jtcat-parser'); // dual-mode, pure
const { usAreaState } = require('./us-state-zones');

const NOT_A_PLACE = new Set(['P', 'M', 'MM', 'AM', 'QRP', 'QRPP', 'LH', 'R', 'A']);
/** Calls that many stations sign at the same time. */
const SHARED_CALLS = new Set(['W1AW']);

/** { base, place } of a call: "<W1AW/4AL>" -> { base: 'W1AW', place: '4AL' }. */
function identityOf(call) {
  const base = JtcatParser.normalizeCall(typeof call === 'string' ? call.trim() : '');
  if (!base) return { base: '', place: '' };
  const parts = call.trim().toUpperCase().replace(/[<>]/g, '').split('/').filter(Boolean);
  const at = parts.indexOf(base);
  const place = parts.filter((p, i) => i !== at && !NOT_A_PLACE.has(p)).sort().join('/');
  return { base, place };
}

function sameStation(a, b) {
  const x = identityOf(a);
  const y = identityOf(b);
  if (!x.base || x.base !== y.base) return false;
  if (x.place === y.place) return true;
  if (x.place && y.place) return false;
  return !SHARED_CALLS.has(x.base) && !usAreaState(x.place || y.place);
}

/**
 * May several stations be signing this very call at once? W1AW/2NJ is every
 * operator New Jersey has on the air, one to a band and mode: a W1AW/2NJ on
 * 40 m FT8 need not be the one spotted at a park on 20 m SSB.
 */
function isSharedCall(call) {
  const { base, place } = identityOf(call);
  return SHARED_CALLS.has(base) || !!usAreaState(place);
}

module.exports = { sameStation, isSharedCall, identityOf };
