'use strict';

// Idle receive (WSPR, PSK31, JTTY) runs in the JTCAT window. When the operator
// changes that window's mode to something else, the window is theirs from that
// moment: idle ends before the mode changes, the window is no longer "the one
// idle opened", and the idle teardown neither closes it nor switches its mode
// back. Without this the session lived on, and the operator's first transmit
// ended it: the teardown closed the window it thought it owned, which stopped
// the engine and cut the transmission (K3SBP 2026-12-15, WSPR window switched
// to FT8, reply to RA6MQ cancelled 0.13 s in).
//
// Opening JTCAT from the main window already hands the window over
// (main.js 'jtcat-popout-open', #1051); this is the same rule for the mode
// list inside the window.

/**
 * @param {object} o
 * @param {boolean} o.idleActive   an idle JTCAT session (WSPR/PSK31/JTTY) is running
 * @param {string}  o.idleMode     that session's mode ('WSPR', 'PSK31', 'JTTY')
 * @param {string}  o.mode         the mode the window asked for
 * @param {*}       [o.internal]   set only by POTACAT's own emits (the teardown's hand-back)
 * @returns {boolean} true when the operator is taking the window
 */
function operatorTakesWindow(o) {
  if (!o || !o.idleActive || o.internal) return false;
  const mode = String(o.mode || '').toUpperCase();
  if (!mode) return false;
  // Idle putting its own mode into the window (an already-open window told
  // to show JTTY) is not the operator.
  return mode !== String(o.idleMode || '').toUpperCase();
}

module.exports = { operatorTakesWindow };
