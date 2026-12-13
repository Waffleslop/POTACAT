'use strict';
/**
 * Poll pacing for a link that answers in order (rigctld, #1285).
 *
 * The rig poll runs on a timer: frequency every 0.5 s, mode, PTT, S-meter and
 * more with it. rigctld answers one command at a time, in the order it got
 * them, so a radio slower than the timer builds a queue inside rigctld, and a
 * tune from a spot click waits behind every poll still in it (an FT-847 moved
 * 15-20 s after the click). The next poll now goes out only when the last
 * one is answered: the poll runs at the radio's own pace and a user command
 * waits behind one poll at most.
 *
 * A reply that never comes must not stop polling: when nothing has been
 * written or heard for REPLY_WAIT_MS, or the oldest unanswered command is
 * MAX_WAIT_MS old, the poll goes out anyway.
 */

// No reply bytes and no new command for this long while something is
// unanswered: the answer is lost. A slow radio answers each command well
// inside this (an FT-847 through Hamlib takes a few hundred ms).
const REPLY_WAIT_MS = 2000;
// The longest a poll waits behind one unanswered command, however busy the
// link looks.
const MAX_WAIT_MS = 10000;

/**
 * May the next poll go out now?
 * @param {object} s
 * @param {number} s.now
 * @param {number} s.unanswered     commands sent and not yet answered
 * @param {number} [s.lastWriteMs]  when the newest unanswered command was sent
 * @param {number} [s.oldestWriteMs] when the oldest unanswered command was sent
 * @param {number} [s.lastReplyMs]  when the link last delivered any reply bytes
 * @returns {'send'|'wait'|'timeout'} 'timeout' = send, the last answer is lost
 */
function pollPaceDecision({ now, unanswered, lastWriteMs = 0, oldestWriteMs = 0, lastReplyMs = 0, waitMs = REPLY_WAIT_MS, maxWaitMs = MAX_WAIT_MS }) {
  if (!(unanswered > 0)) return 'send';
  if (oldestWriteMs && now - oldestWriteMs >= maxWaitMs) return 'timeout';
  const lastActivity = Math.max(lastWriteMs || 0, lastReplyMs || 0);
  if (now - lastActivity < waitMs) return 'wait';
  return 'timeout';
}

module.exports = { pollPaceDecision, REPLY_WAIT_MS, MAX_WAIT_MS };
