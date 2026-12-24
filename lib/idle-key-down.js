// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// Idle Mode and the key-downs that do not go through the one PTT dispatcher:
// CW text, the CW paddle and key, and a TCI rig's own overs (#1354). A PTT
// already ended Idle Mode before it keyed; these three kept it running, so it
// could retune the radio while the operator was sending.
//
// Two rules, both decided here and carried out by main.js:
//
//   1. beforeKey: Idle Mode ends BEFORE the key-down, on the same call stack.
//      Anything it still has on the air (or armed to go on the air, a WSPR
//      beacon) is stopped first, so the two are never transmitting together.
//      Nothing here keys.
//   2. mayUnkey: ending Idle Mode closes the window it opened. That window's
//      stop arrives a moment later and always sent a PTT release, which would
//      have cut the CW or the TCI over that had just started. For a few
//      seconds after an ending like this, a stop releases PTT only if a PTT
//      of POTACAT's, or a JTCAT over, is really up.

'use strict';

const LATE_STOP_MS = 5000; // the window's close comes back within this, on a slow computer too

/**
 * @param {object} o
 * @param {() => boolean} o.idleActive     an idle session is running
 * @param {() => boolean} o.idleOnAir      JTCAT is transmitting, or a WSPR beacon is armed
 * @param {(why: string) => void} o.haltIdleTx  stop that transmission and disarm the beacon, now
 * @param {(why: string) => void} o.endIdle     end the session; the radio stays where it is
 * @param {() => boolean} o.pttUp          a PTT from the dispatcher, or a JTCAT over, is up
 * @param {() => number} [o.now]
 */
function createIdleKeyDown({ idleActive, idleOnAir, haltIdleTx, endIdle, pttUp, now = Date.now }) {
  let endedAt = null;
  return {
    /** Call before a key-down. True when an idle session was ended. Never throws: the operator's keying goes on. */
    beforeKey(why) {
      if (!idleActive()) return false;
      endedAt = now();
      if (idleOnAir()) { try { haltIdleTx(why); } catch { /* the end below still runs */ } }
      try { endIdle(why); } catch { /* same */ }
      return true;
    },
    /** May a window or engine stop send its PTT release? */
    mayUnkey() {
      if (endedAt === null || now() - endedAt > LATE_STOP_MS) return true;
      return !!pttUp();
    },
  };
}

module.exports = { createIdleKeyDown, LATE_STOP_MS };
