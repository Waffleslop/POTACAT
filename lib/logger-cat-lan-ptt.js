'use strict';
/**
 * Logger CAT keying on the Yaesu SCU-LAN10 route (#770).
 *
 * An outside program (WSJT-X, fldigi, JS8Call, GTTY through Hamlib's TS-2000)
 * sends TX;/RX; to Logger CAT. On the SCU-LAN10 its transmit audio has one way
 * to the radio: the VFO window's PTT microphone (a virtual cable). So a
 * key-down here is never a key-down of its own; it presses the VFO window's
 * PTT, and everything that stops that button stops this.
 *
 * The rules (Casey, #770):
 *  1. Same path as the VFO button: `press(on)` is the window's pttStart /
 *     pttStop. This module never keys the radio itself.
 *  2. Hard transmit timeout: `maxMs()` after the key-down it releases and logs
 *     why. Further key-downs from that program are refused until it sends PTT
 *     off, so a program stuck in TX cannot key straight back.
 *  3. Release on disconnect: when the connection that keyed closes, release
 *     at once (another program's connection closing does not).
 *  4. Off by default: unless `enabled()` is true, every key-down is refused.
 *
 * Every release (PTT off, time limit, disconnect, stop) goes two ways: the
 * window's pttStop (`press(false)`, to close its mic) AND `releaseRadio()`
 * in the main process, so a hung or reloading window can never hold the
 * radio keyed.
 *
 * A key-down is only "on the air" once the main process says it took
 * (`took()`): until then it is pending, and the program is told it is not
 * transmitting. `refused(why)` ends a pending key-down (the SWR guard, the
 * operator already holding PTT, a busy LAN, a licence refusal); a key-down
 * that neither takes nor is refused within PENDING_MS is let go. `lost(why)`
 * is the radio's voice stream ending under it (the 1 s no-mic rule, the
 * stuck-TX limit): whoever ended the stream has unkeyed, so it only forgets
 * and tidies the window.
 *
 * hooks: enabled() → bool; press(on) → false when there is no VFO window
 * (a key-down is then refused); releaseRadio() → unkeys in the main process;
 * log(line); maxMs() → ms; setTimer/clearTimer for tests.
 */
const PENDING_MS = 5000;

class LoggerCatLanPtt {
  constructor(hooks) {
    this.h = { setTimer: setTimeout, clearTimer: clearTimeout, releaseRadio: () => {}, ...hooks };
    this.owner = null;        // the connection that keyed
    this.onAir = false;       // the key-down took (main said so)
    this.timer = null;        // the hard transmit limit
    this.pendingTimer = null; // a key-down that has not taken yet
    this.timedOut = null;     // the connection whose key-down hit the limit, until it sends PTT off
  }

  /** A program holds Logger CAT's PTT (pending or on the air). */
  get active() { return this.owner !== null; }
  /** On the air for the program: what Logger CAT reports. */
  get keyed() { return this.owner !== null && this.onAir; }
  /** Pressed, not yet taken or refused. */
  get pending() { return this.owner !== null && !this.onAir; }

  /** TX;/RX; from `client`. Returns whether the radio is on the air for it now. */
  key(on, client) {
    if (!on) {
      if (this.timedOut === client) this.timedOut = null;
      if (this.owner === null) return false;
      if (this.owner !== client) {
        this.h.log('[PTT] Logger CAT: PTT off from another program ignored — the program that keyed still holds PTT');
        return false;
      }
      this._release(null);
      return false;
    }
    if (!this.h.enabled()) {
      this.h.log('[PTT] Logger CAT TX refused — keying by an outside program on the Yaesu LAN is off. Turn it on in Settings > Tuning');
      return false;
    }
    if (this.timedOut === client) {
      this.h.log('[PTT] Logger CAT TX refused — this program hit the transmit time limit and has not sent PTT off yet');
      return false;
    }
    if (this.owner !== null) {
      if (this.owner === client) return this.onAir;   // a repeated key-down
      this.h.log('[PTT] Logger CAT TX refused — another program is transmitting');
      return false;
    }
    if (this.h.press(true) === false) {
      this.h.log('[PTT] Logger CAT TX refused — open the VFO window: on the Yaesu LAN it sends its PTT microphone, and that is the only way the program\'s audio reaches the radio');
      return false;
    }
    this.owner = client;
    this.onAir = false;
    this.pendingTimer = this.h.setTimer(() => {
      this.pendingTimer = null;
      if (this.pending) this._release(`the VFO window did not key within ${PENDING_MS / 1000} s — not keyed`);
    }, PENDING_MS);
    const ms = this.h.maxMs();
    this.timer = this.h.setTimer(() => {
      this.timer = null;
      const who = this.owner;
      this._release(`on air longer than ${Math.round(ms / 1000)} s (PTT Safety Timeout) — PTT released`);
      this.timedOut = who;
    }, ms);
    return false; // on the air only once took()
  }

  /** The main process keyed the radio for the pending key-down. */
  took() {
    if (!this.pending) return false;
    this.onAir = true;
    if (this.pendingTimer) { this.h.clearTimer(this.pendingTimer); this.pendingTimer = null; }
    return true;
  }

  /**
   * The pending key-down was refused. `tidy`: also press the window's
   * pttStop (its mic is open for this press). Not when the window refused
   * before pressing: its PTT may be the operator's own.
   */
  refused(why, { tidy = true } = {}) {
    if (!this.pending) return;
    this._forget();
    this.h.log(`[PTT] Logger CAT TX refused — ${why}`);
    if (tidy) { try { this.h.press(false); } catch {} }
  }

  /** The radio's voice stream ended under the program; whoever ended it unkeyed. */
  lost(why) {
    if (this.owner === null) return;
    this._forget();
    this.h.log(`[PTT] Logger CAT: the transmission ended (${why}) — Logger CAT PTT released`);
    try { this.h.press(false); } catch {}
  }

  /** A Logger CAT connection closed. */
  disconnect(client) {
    if (this.timedOut === client) this.timedOut = null;
    if (this.owner === client) this._release('the program disconnected while transmitting — PTT released');
  }

  /** Logger CAT stopped, the VFO window closed, the setting turned off, the app quits. */
  stop(why) {
    this.timedOut = null;
    if (this.owner !== null) this._release(`${why} — PTT released`);
  }

  _forget() {
    if (this.timer) { this.h.clearTimer(this.timer); this.timer = null; }
    if (this.pendingTimer) { this.h.clearTimer(this.pendingTimer); this.pendingTimer = null; }
    this.owner = null;
    this.onAir = false;
  }

  _release(why) {
    this._forget(); // first: a release that comes back through lost() finds nobody
    if (why) this.h.log(`[PTT] Logger CAT: ${why}`);
    try { this.h.press(false); } catch {}
    try { this.h.releaseRadio(); } catch {}
  }
}

module.exports = { LoggerCatLanPtt, PENDING_MS };
