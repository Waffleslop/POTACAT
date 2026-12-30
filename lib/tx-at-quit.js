// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// Closing POTACAT while it has a radio keyed (#1446).
//
// Quitting sent the release and tore the link down in the same breath. Two
// links lost it: a sound-card (CM108) PTT is driven by the main window, which
// is already gone when the window's X was pressed, and a rigctld POTACAT
// started was killed before it had passed `T 0` on. The radio stayed keyed.
//
// So the release goes out first, POTACAT waits until the link says it was
// done (a short limit), and only then closes. Nothing keyed: no wait at all.
// What a radio did with a command that WAS delivered is not known here.
'use strict';

const WAIT_MS = 1500;   // the longest a close is held up
const SETTLE_MS = 150;  // after a release with no answer of its own (serial, Flex): let the bytes leave
const STEP_MS = 25;

/**
 * The sound card's PTT pin: what was last sent to the window and what it
 * answered. The pin keeps its level after POTACAT is gone.
 */
function createPinState() {
  let sent = null;      // the last state sent
  let answered = true;  // ...and whether the window has reported it done
  return {
    sent(state) { sent = !!state; answered = false; },
    result(r) {
      if (!r) return;
      if (r.ok && !!r.state === sent) answered = true;
      // No sound card there (unplugged): it holds nothing.
      else if (!r.ok && /^no CM108/.test(String(r.error || ''))) { sent = false; answered = true; }
    },
    /** The pin may be keyed: on, or an off nobody has confirmed. */
    mayBeKeyed() { return sent === true || (sent === false && !answered); },
    failed(r) { return !!(r && !r.ok && !r.state && sent === false && !answered); },
  };
}

/** A `T 0` rigctld has not answered yet. */
function rigctldReleasePending(codec) {
  return !!(codec && typeof codec.pttReleasePending === 'function' && codec.pttReleasePending());
}

/**
 * @param {object} io
 * @param {() => boolean} io.release  release transmit on every route when something is keyed; true when it was
 * @param {() => string[]} io.unconfirmed  the links that have not confirmed a release yet, in words
 * @param {(line: string) => void} [io.log]
 * @param {(links: string[]) => (Promise|void)} [io.warn]  the release was not confirmed in time
 */
function createTxAtQuit(io) {
  let closing = false;
  let gaveUp = false; // not confirmed in time: said once, never held up again
  const log = io.log || (() => {});

  /**
   * Call before anything is torn down. True: the close is held up and `then`
   * runs when the radio is let go (never more than WAIT_MS, plus the warning).
   * False: nothing to wait for, carry on.
   */
  function hold(then) {
    if (closing) return true;
    if (gaveUp) return false;
    let released = false;
    try { released = !!io.release(); } catch { /* the wait below still runs */ }
    let left = io.unconfirmed();
    if (!released && !left.length) return false;
    closing = true;
    const started = Date.now();
    log(`[PTT] POTACAT is closing: transmit released${left.length ? `, waiting for ${left.join(' and ')} to confirm it` : ''}`);
    const done = () => { closing = false; then(); };
    const step = () => {
      const held = Date.now() - started;
      left = io.unconfirmed();
      if (!left.length && held >= SETTLE_MS) { log(`[PTT] The release was done after ${held} ms`); done(); return; }
      if (held < WAIT_MS) { setTimeout(step, STEP_MS); return; }
      gaveUp = true;
      log(`[PTT] WARNING: ${left.join(' and ')} did not confirm the release in ${WAIT_MS} ms; the radio may still be transmitting`);
      Promise.resolve().then(() => (io.warn ? io.warn(left) : null)).catch(() => {}).then(done);
    };
    setTimeout(step, STEP_MS);
    return true;
  }

  return {
    hold,
    /** Run `fn` once the radio is let go: at once when nothing is keyed. */
    before(fn) { if (!hold(fn)) fn(); },
    /** True while a close is waiting: no new key-down may start. */
    get closing() { return closing; },
  };
}

module.exports = { createTxAtQuit, createPinState, rigctldReleasePending, WAIT_MS, SETTLE_MS };
