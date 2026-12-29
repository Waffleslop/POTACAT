// Iambic CW Keyer — state machine for MIDI paddle input
// Modes: iambicA, iambicB, ultimatic, straight
//
// Ultimatic (W6SRY): with both paddles held, the one closed LAST repeats
// (iambic alternates instead); let it go and the one still held takes over.
// Nothing follows a release of both (no Iambic B extra element). A tap of the
// other paddle during an element or its space is remembered and sent next, as
// in iambic. Two closures in the same millisecond: dah counts as last. Plain
// Ultimatic only, no dit or dah priority (Casey, 2026-12-14). The same rules,
// as paddle timelines, are test/fixtures/keyer-cases.json; every keyer copy
// (this one, ECHOCAT Web's, the phone's) runs them.
// Emits 'key' events with { down: bool, timestamp: number (16-bit ms) }

const { EventEmitter } = require('events');
const { setPreciseTimeout, clearPreciseTimeout } = require('./precise-timer');

const IDLE = 0;
const TONE_PLAYING = 1;
const IES = 2; // inter-element space

class IambicKeyer extends EventEmitter {
  /**
   * @param {object} [o]
   * @param {(fn: Function, ms: number) => any} [o.setTimer]   times the elements
   * @param {(h: any) => void} [o.clearTimer]
   */
  constructor(o = {}) {
    super();
    // Elements and spaces run on precise timers: setTimeout can be 15 ms late
    // on Windows (lib/precise-timer.js). The safeties below stay on setTimeout.
    this._setTimer = o.setTimer || setPreciseTimeout;
    this._clearTimer = o.clearTimer || clearPreciseTimeout;
    this._wpm = 20;
    this._mode = 'iambicB'; // 'iambicA', 'iambicB', 'ultimatic', 'straight'
    this._lastPressed = null; // Ultimatic: 'dit' | 'dah', the paddle that closed last
    this._swapPaddles = false;
    this._state = IDLE;
    this._toneTimer = null;
    this._iesTimer = null;
    this._safetyTimer = null;
    this._maxStreakTimer = null; // caps any single keying streak so a hung state machine can't leave the radio keyed

    // Paddle states (live)
    this._ditPressed = false;
    this._dahPressed = false;

    // Latches — set when opposite paddle pressed during element
    this._ditLatch = false;
    this._dahLatch = false;

    // What element is currently playing (true = dit, false = dah)
    this._currentIsDit = false;

    // Both-held-at-start flag for Mode B squeeze detection
    this._bothAtStart = false;

    // Timestamp tracking — accumulated from sequence start for jitter-free timing
    this._sequenceStart = 0;
    this._elapsedMs = 0;
  }

  get ditMs() { return Math.round(1200 / this._wpm); }
  get dahMs() { return this.ditMs * 3; }

  setWpm(wpm) {
    this._wpm = Math.max(5, Math.min(50, wpm));
  }

  setMode(mode) {
    if (IambicKeyer.MODES.includes(mode)) {
      this._mode = mode;
      if (this._state !== IDLE) this.stop();
    }
  }

  setSwapPaddles(swap) {
    this._swapPaddles = !!swap;
  }

  // --- Paddle input from IPC ---

  paddleDit(pressed) {
    if (this._swapPaddles) {
      this._handleDah(pressed);
    } else {
      this._handleDit(pressed);
    }
  }

  paddleDah(pressed) {
    if (this._swapPaddles) {
      this._handleDit(pressed);
    } else {
      this._handleDah(pressed);
    }
  }

  // Sub-frame paddle blips on Android Bluetooth MIDI / TinyMIDI bridges are
  // shorter than any human paddle press (typical ghost is 1-3 ms; an 80 WPM
  // dit is 15 ms). If a "press" is followed by a "release" within this many
  // milliseconds, retroactively clear the iambic latch — the user wasn't
  // squeezing, the bridge fluttered. Reported by KM4CFT 2026-04-23: holding
  // dah alone produced "N" (dah-dit) instead of "T" (single dah) because a
  // ghost dit press latched the next element.
  static GHOST_THRESHOLD_MS = 12;

  static MODES = ['iambicA', 'iambicB', 'ultimatic', 'straight'];

  // A contact that bounces as it closes (down, up, down within a few ms)
  // pressed again while its own element was sounding and latched one more of
  // the same element: a dot tap sent "..", a dash tap "--", in iambic A and B
  // alike (LZ3AW 2026-10-01). A press this soon after the same contact's
  // release is that bounce, not a new press; 15 ms is a whole dot at 80 WPM.
  // Same rule in the ECHOCAT web keyer (renderer/remote.js).
  static BOUNCE_MS = 15;

  // Edge-only: a repeat of the state we already have is not a new press.
  // The ECHOCAT paddle watchdog keepalive re-sends a held contact every
  // 400 ms; handled as a press mid-element it set the latch and the radio
  // sent one element more than the operator did (LZ3AW, 1.10.24).
  _handleDit(pressed) {
    pressed = !!pressed;
    if (pressed === this._ditPressed) return;
    this._ditPressed = pressed;
    if (this._mode === 'straight') {
      // Straight key: raw passthrough, no element generation
      this._emitKey(pressed);
      return;
    }
    if (pressed) {
      if (Date.now() - (this._ditReleaseAt || -1e9) < IambicKeyer.BOUNCE_MS) return;
      // Same-millisecond closures: dah counts as last (the tie rule).
      if (!(this._dahPressed && this._dahPressStart === Date.now())) this._lastPressed = 'dit';
      this._ditPressStart = Date.now();
      if (this._state === IDLE) {
        this._sequenceStart = Date.now();
        this._elapsedMs = 0;
        this._startElement(true);
      } else {
        // Latch dit for pickup after current element
        this._ditLatch = true;
      }
    } else {
      this._ditReleaseAt = Date.now();
      // Retroactive ghost-press cancel — see GHOST_THRESHOLD_MS comment.
      const heldMs = Date.now() - (this._ditPressStart || 0);
      if (this._ditLatch && heldMs < IambicKeyer.GHOST_THRESHOLD_MS && this._state !== IDLE) {
        this._ditLatch = false;
      }
    }
  }

  _handleDah(pressed) {
    pressed = !!pressed;
    if (pressed === this._dahPressed) return;
    this._dahPressed = pressed;
    if (this._mode === 'straight') {
      // In straight mode, dah paddle does nothing (or could be secondary key)
      return;
    }
    if (pressed) {
      if (Date.now() - (this._dahReleaseAt || -1e9) < IambicKeyer.BOUNCE_MS) return;
      this._lastPressed = 'dah';
      this._dahPressStart = Date.now();
      if (this._state === IDLE) {
        this._sequenceStart = Date.now();
        this._elapsedMs = 0;
        this._startElement(false);
      } else {
        // Latch dah for pickup after current element
        this._dahLatch = true;
      }
    } else {
      this._dahReleaseAt = Date.now();
      const heldMs = Date.now() - (this._dahPressStart || 0);
      if (this._dahLatch && heldMs < IambicKeyer.GHOST_THRESHOLD_MS && this._state !== IDLE) {
        this._dahLatch = false;
      }
    }
  }

  // --- Element generation ---

  _startElement(isDit) {
    this._state = TONE_PLAYING;
    this._currentIsDit = isDit;
    this._bothAtStart = this._ditPressed && this._dahPressed;

    // Clear latches at start of new element
    this._ditLatch = false;
    this._dahLatch = false;

    const duration = isDit ? this.ditMs : this.dahMs;

    // Key down
    this._emitKey(true);

    // Schedule tone end
    this._clearTimers();
    this._toneTimer = this._setTimer(() => this._onToneEnd(), duration);
    this._startSafety();
  }

  _onToneEnd() {
    this._toneTimer = null;
    // Key up
    const duration = this._currentIsDit ? this.ditMs : this.dahMs;
    this._elapsedMs += duration;
    this._emitKey(false);

    // Inter-element space
    this._state = IES;
    this._iesTimer = this._setTimer(() => this._onIesEnd(), this.ditMs);
  }

  _onIesEnd() {
    this._iesTimer = null;
    this._elapsedMs += this.ditMs;

    if (this._mode === 'ultimatic') {
      const next = IambicKeyer.ultimaticNext({
        dit: this._ditPressed, dah: this._dahPressed,
        ditLatch: this._ditLatch, dahLatch: this._dahLatch,
        last: this._lastPressed,
      });
      if (!next) { this._state = IDLE; this._clearSafety(); return; }
      this._startElement(next.isDit);
      // Both tapped in one element: the first goes now, the last one next.
      if (next.carry === 'dit') this._ditLatch = true;
      else if (next.carry === 'dah') this._dahLatch = true;
      return;
    }

    // Decide next element by priority:
    const oppositeLatch = this._currentIsDit ? this._dahLatch : this._ditLatch;
    const oppositePressed = this._currentIsDit ? this._dahPressed : this._ditPressed;
    const sameLatch = this._currentIsDit ? this._ditLatch : this._dahLatch;
    const samePressed = this._currentIsDit ? this._ditPressed : this._dahPressed;

    // 1. Alternation: opposite paddle latched or currently pressed
    if (oppositeLatch || oppositePressed) {
      this._startElement(!this._currentIsDit);
      return;
    }

    // 2. Repetition: same paddle still pressed
    if (sameLatch || samePressed) {
      this._startElement(this._currentIsDit);
      return;
    }

    // 3. Mode B squeeze: both paddles were held at element start, both now released
    if (this._mode === 'iambicB' && this._bothAtStart &&
        !this._ditPressed && !this._dahPressed) {
      // Send one more alternating element
      this._bothAtStart = false; // prevent infinite loop
      this._startElement(!this._currentIsDit);
      return;
    }

    // 4. Nothing pending — return to idle
    this._state = IDLE;
    this._clearSafety();
  }

  /**
   * Ultimatic's next element, from the paddles now and the presses remembered
   * since the last element began. Pure; ECHOCAT Web mirrors it.
   * @returns {{isDit:boolean, held?:'dit'|'dah', carry?:'dit'|'dah'}|null}
   *   held: the paddle whose hold chose it (not a remembered tap);
   *   carry: a remembered tap still to send after this one.
   */
  static ultimaticNext({ dit, dah, ditLatch, dahLatch, last }) {
    const lastIsDit = last === 'dit';
    // 1. Both held: the one closed last repeats.
    if (dit && dah) return { isDit: lastIsDit, held: lastIsDit ? 'dit' : 'dah' };
    // 2. One held, the other tapped meanwhile: the tap first, then the held one.
    if (dit) return dahLatch ? { isDit: false } : { isDit: true, held: 'dit' };
    if (dah) return ditLatch ? { isDit: true } : { isDit: false, held: 'dah' };
    // 3. Nothing held: remembered taps, the earlier one first.
    if (ditLatch && dahLatch) return lastIsDit ? { isDit: false, carry: 'dit' } : { isDit: true, carry: 'dah' };
    if (ditLatch) return { isDit: true };
    if (dahLatch) return { isDit: false };
    return null;
  }

  // --- Key event emission ---

  _emitKey(down) {
    // 16-bit ms timestamp for SmartSDR (wraps at 0xFFFF)
    const timestamp = (this._sequenceStart + this._elapsedMs) & 0xFFFF;
    this.emit('key', { down, timestamp });
  }

  // --- Stop / cleanup ---

  stop() {
    this._clearTimers();
    this._clearSafety();
    this._ditPressed = false;
    this._dahPressed = false;
    this._ditLatch = false;
    this._dahLatch = false;
    if (this._state !== IDLE) {
      this._state = IDLE;
      // Ensure key up
      this._emitKey(false);
    }
  }

  _clearTimers() {
    if (this._toneTimer) { this._clearTimer(this._toneTimer); this._toneTimer = null; }
    if (this._iesTimer) { this._clearTimer(this._iesTimer); this._iesTimer = null; }
  }

  _startSafety() {
    // Only the SHORT timer restarts per element. The long one must span the
    // whole streak: _clearSafety() here reset it on every element, so a
    // repeating paddle never reached 10 s and the radio stayed keyed until
    // STOP (LZ3AW, 1.10.25). It is cleared on return to IDLE and in stop().
    if (this._safetyTimer) { clearTimeout(this._safetyTimer); this._safetyTimer = null; }
    // Two safeties:
    //   1. Short (1 s) — catches a state-machine hang mid-element.
    //   2. Long (10 s) — catches a run-away streak (keyer keeps generating
    //      elements because paddle flags never cleared). 10 s at 20 WPM is
    //      ~30 dit-units, way longer than any legitimate character or "vvv"
    //      test. If we ever hit this, something upstream dropped keyups.
    this._safetyTimer = setTimeout(() => {
      if (this._state !== IDLE) this.stop();
    }, 1000);
    if (!this._maxStreakTimer) {
      this._maxStreakTimer = setTimeout(() => {
        this._maxStreakTimer = null;
        if (this._state !== IDLE) this.stop();
      }, 10_000);
    }
  }

  _clearSafety() {
    if (this._safetyTimer) { clearTimeout(this._safetyTimer); this._safetyTimer = null; }
    if (this._maxStreakTimer) { clearTimeout(this._maxStreakTimer); this._maxStreakTimer = null; }
  }
}

module.exports = { IambicKeyer };
