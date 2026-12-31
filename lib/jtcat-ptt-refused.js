'use strict';
/**
 * A JTCAT transmission (FT8, FT4, JS8, PSK, JTTY, WSPR) whose key-down was
 * refused sends no tones. This is the one line that says why, for the log
 * and the JTCAT window. The refusal itself has already been said where it
 * was decided (the Guest Pass to the guest's device, the licence class and
 * the SWR guard in their own notices); this names it again beside the
 * message that did not go out.
 *
 * Pure: main.js passes what it knows.
 */

const RECENT_MS = 500;
const GENERIC = 'the key-down was refused (the reason is in the CAT log)';

/**
 * @param {object} o
 * @param {boolean} o.passJustBlocked  the Guest Pass refused a key-down just now
 * @param {string} [o.passWhy]         what the pass said
 * @param {{why:string, at:number}|null} [o.own]  the latest licence-class refusal
 * @param {number} [o.now]
 * @returns {string}
 */
function reason(o) {
  const now = (o && o.now) || Date.now();
  if (o && o.passJustBlocked) return o.passWhy ? `Guest Pass: ${o.passWhy}` : 'the Guest Pass does not allow this transmission';
  if (o && o.own && o.own.why && now - o.own.at < RECENT_MS) return o.own.why;
  return GENERIC;
}

module.exports = { reason, GENERIC, RECENT_MS };
