'use strict';
/**
 * The question "what is your supply voltage?" to an Icom (CI-V 15 15, #763).
 *
 * A CI-V refusal (FA) does not say which command it refuses. So this question
 * goes out only when no other command is waiting for its answer, and an FA is
 * taken as its refusal only when nothing else was sent since. Any other FA is
 * left to the rest of the codec: never blamed on this question, never hidden.
 *
 * It sees the frames as they reach the wire, so it works the same with and
 * without CivPacer.
 */
const ANSWER_MS = 1000; // a command unanswered this long is not waited for
const WAIT_MS = 450;    // no quiet moment in this time: skipped until the next poll that asks
const MAX_SILENT = 5;   // asked this often in a connection without one answer: not asked again
const MAX_REFUSED = 3;  // refused this often in a row: not asked again

class CivSupplyVoltage {
  /** @param {{ask: function, log: function, isPaced: function}} deps — ask() writes the 15 15 frame. */
  constructor({ ask, log, isPaced }) {
    this._ask = ask; this._log = log; this._isPaced = isPaced;
    this.reset();
  }

  /** A new connection: nothing known about this radio yet. */
  reset() {
    this._others = [];   // when each other unanswered command went out
    this._askedAt = 0;   // this question is out, since then
    this._wantUntil = 0;
    this._may = null;
    this._silent = 0;
    this._refused = 0;
    this._seen = false;
    this._stopped = false;
  }

  /** Ask at the next quiet moment, if `may()` still allows it then. false = this radio is not asked. */
  want(may) {
    if (!this._stopped && !this._seen && this._silent >= MAX_SILENT) this._stop('no answer');
    if (this._stopped) return false;
    this._wantUntil = Date.now() + WAIT_MS;
    this._may = may || null;
    this.tryNow();
    return true;
  }

  tryNow() {
    const now = Date.now();
    if (!this._wantUntil) return;
    if (now > this._wantUntil) { this._wantUntil = 0; return; }
    if (this._waiting(now) || (this._askedAt && now - this._askedAt < ANSWER_MS)) return;
    this._wantUntil = 0;
    if (!this._may || this._may()) this._ask();
  }

  /** A frame goes out. */
  sent(buf) {
    const now = Date.now();
    if (buf.length === 7 && buf[4] === 0x15 && buf[5] === 0x15) { this._askedAt = now; this._silent++; return; }
    // Paced: the next command goes out only when the last one is done with.
    if (this._isPaced()) this._others = [];
    this._others.push(now);
  }

  /** A frame from the radio to us. True when it is the refusal of this question. */
  received(frame) {
    const now = Date.now();
    if (frame[4] === 0x27 && frame[5] === 0x00) return false; // the scope's own stream answers nothing
    const mine = this._askedAt && now - this._askedAt < ANSWER_MS;
    if (frame[4] === 0x15 && frame[5] === 0x15) {
      this._askedAt = 0; this._silent = 0; this._refused = 0; this._seen = true;
      return false;
    }
    if (frame[4] === 0xFA && mine && !this._waiting(now)) {
      this._askedAt = 0;
      if (++this._refused >= MAX_REFUSED) this._stop('refused');
      return true;
    }
    this._others.shift();
    return false;
  }

  _waiting(now) {
    while (this._others.length && now - this._others[0] >= ANSWER_MS) this._others.shift();
    return this._others.length > 0;
  }

  _stop(why) {
    this._stopped = true;
    this._log(`supply voltage (15 15): ${why} from this radio — not asked again until the next connection`);
  }
}

module.exports = { CivSupplyVoltage };
