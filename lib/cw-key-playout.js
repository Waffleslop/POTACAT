'use strict';
// Replays a remote client's CW keying at the shack with the timing the
// operator HEARD, through a small jitter buffer.
//
// Why: ECHOCAT Web runs an iambic keyer in the browser for sidetone, and until
// 2026-09-29 the shack ran a SECOND keyer from the paddle contacts forwarded
// over the network. The two produce the same CW only if every contact edge
// arrives with the same spacing it was made with. Over the internet it does
// not: a dit tap whose release is delayed by jitter becomes two dits at the
// shack, an opposite-paddle press that arrives late misses the element it was
// meant to latch into — the operator hears perfect sidetone while the radio
// sends something else (LZ3AW TS-480, 400 km away: "errors ... especially
// with the dots"). Now the client's keyer is the only keyer: it sends each
// element with its ideal start time and length (`cw-key`), and this plays
// them out at exactly that spacing, a fixed delay behind.
//
// Timing model: a streak (keying with no gap longer than idleGapMs) is
// anchored when its first message arrives: shack time = client `at` + offset,
// offset = now + bufferMs - at. Every later message in the streak keeps the
// same offset, so network jitter up to bufferMs disappears. A message that
// arrives later than its slot is played at once, the offset slides by the
// lateness (so the REST of the streak keeps its spacing), and the buffer
// grows for later streaks. Elements are never shortened, merged or dropped.
//
// Sidetone and air agree (#244, 2026-11-19): ECHOCAT Web sends an element
// when its sidetone starts (lib/cw-sidetone-commit.js), so it never withdraws
// one on the wire. A cancelling key-up is a stop: in time, it cuts at its own
// point, where the client's tone stopped; late, it keys up on arrival. A
// withdrawal from an older client (its `at` before the element's start) that
// arrives after the element began here is played out whole.
//
// Safety: an iambic element carries its own length, so its key-up is
// scheduled when it arrives and cannot be lost. A straight-key down has no
// end until its up arrives: maxDownMs forces the key up (and the server's
// paddle watchdog, fed by hold keepalives, catches a dead client sooner).
//
// Diagnostic (#244, 2026-11-17): each fired edge records how late its timer
// ran (fire time minus scheduled time), and main.js reports how long each
// key-port line change took to complete. When the key has been idle for
// idleGapMs, ONE summary line per over goes to the log
// (formatPlayoutSummary). Measuring only: the edge path reads one clock
// before keying and does its bookkeeping after; no edge is moved.

const { setPreciseTimeout, clearPreciseTimeout } = require('./precise-timer');

const MIN_ELEMENT_MS = 5; // the shortest key-down ever sent

class CwKeyPlayout {
  /**
   * @param {object} o
   * @param {(evt: {down: boolean, timestamp: number}) => void} o.output  keys the radio
   * @param {() => number} [o.now]
   * @param {(fn: Function, ms: number) => any} [o.setTimer]
   * @param {(h: any) => void} [o.clearTimer]
   * @param {number} [o.bufferMs]    starting jitter buffer
   * @param {number} [o.maxBufferMs]
   * @param {number} [o.idleGapMs]   a gap this long starts a new streak (re-anchor)
   * @param {number} [o.maxDownMs]   longest key-down a straight key may hold
   * @param {(line: string) => void} [o.log]
   */
  constructor(o) {
    this._output = o.output;
    this._now = o.now || (() => Date.now());
    this._setTimer = o.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this._clearTimer = o.clearTimer || ((h) => clearTimeout(h));
    // Key edges run on precise timers: setTimeout can be 15 ms late on Windows
    // (lib/precise-timer.js). The max-down safety and the log line do not.
    this._setEdge = o.setTimer || setPreciseTimeout;
    this._clearEdge = o.clearTimer || clearPreciseTimeout;
    this._baseBufferMs = o.bufferMs != null ? o.bufferMs : 120;
    this._bufferMs = this._baseBufferMs;
    this._maxBufferMs = o.maxBufferMs != null ? o.maxBufferMs : 600;
    this._idleGapMs = o.idleGapMs != null ? o.idleGapMs : 1500;
    this._maxDownMs = o.maxDownMs != null ? o.maxDownMs : 3000;
    this._log = o.log || (() => {});
    this._offset = null;
    this._lastMsgAt = 0;       // shack time of the last message
    this._lastUpAt = 0;        // shack time of the last scheduled key-up
    this._events = [];         // { at, down, h }
    this._down = false;        // what the radio is being told right now
    this._keyedAt = 0;         // scheduled start of the key-down now on the air
    this._straightDown = false; // a straight-key down is pending its up
    this._maxDownTimer = null;
    this._lateInStreak = 0;
    this._worstLateMs = 0;
    this._overLateMs = [];     // per fired edge this over: fire time - scheduled time
    this._overLineSetMs = [];  // per key-line change this over: time the set took
    this._lastFiredAt = 0;
    this._overTimer = null;
  }

  get bufferMs() { return this._bufferMs; }
  /** A straight-key down is waiting for its up (the server watches these). */
  get straightDown() { return this._straightDown; }
  get busy() { return this._down || this._events.length > 0; }

  /**
   * One cw-key message.
   * @param {{at: number, down: boolean, ms?: number, cancel?: boolean}} msg
   *   at: the client's time for this edge (ms, any monotonic origin)
   *   down + ms: an iambic element of that length starting at `at`
   *   down, no ms: a straight-key press; its up arrives separately
   *   !down: key up at `at`; with cancel, also drop anything scheduled after it
   */
  push(msg) {
    const at = Number(msg && msg.at);
    if (!Number.isFinite(at)) return;
    const now = this._now();
    this._fireThrough(now);
    if (this._offset == null || (!this.busy && now - this._lastMsgAt > this._idleGapMs)) {
      this._startStreak(now, at);
    }
    this._lastMsgAt = now;
    let playAt = at + this._offset;
    // A cancelling key-up that arrives after its own time (#244). The same
    // rule as the page (lib/cw-sidetone-commit.js): an element is committed
    // once it sounds, and only a stop cuts one.
    if (!msg.down && msg.cancel && playAt < now) {
      if (this._down && playAt >= this._keyedAt) {
        // A stop that cut the element now on the air part-way at the client
        // (STOP, a mode change, paddle keying lost): its tone stopped there,
        // so this one stops now, the nearest the shack can still get, and
        // never plays out in full. Nothing after it is keyed.
        this._dropAfter(now);
        this._straightDown = false;
        this._clearMaxDown();
        this._key(false);
        this._lastUpAt = now;
        this._log(`[CW] paddle stream: a stop reached the shack ${Math.round(now - playAt)} ms after its cut point; keyed up on arrival`);
        return;
      }
      // A withdrawal of an element that has since begun here (an older
      // client withdraws on the wire): the element is on the air, so it plays
      // out whole (never cut into a blip), and the timing of the rest of the
      // streak is not moved for it.
      const keyedUntil = this._down ? this._nextUpAt(now) : now;
      this._dropAfter(keyedUntil);
      this._log(`[CW] paddle stream: a withdrawn element reached the shack ${Math.round(now - playAt)} ms after it began; it was sent in full`);
      return;
    }
    if (playAt < now) {
      const late = now - playAt;
      this._offset += late;
      playAt = now;
      this._lateInStreak++;
      if (late > this._worstLateMs) this._worstLateMs = late;
      this._bufferMs = Math.min(this._maxBufferMs, Math.max(this._bufferMs, this._baseBufferMs + late + 20));
    }

    if (msg.down) {
      // Never overlap the previous element: the client spaced them, but a
      // slid offset or a clock hiccup must not merge two into one long one.
      const downAt = Math.max(playAt, this._lastUpAt + 2);
      const ms = Number(msg.ms);
      if (Number.isFinite(ms) && ms > 0) {
        const len = Math.max(MIN_ELEMENT_MS, Math.min(1000, ms));
        this._schedule(downAt, true);
        this._schedule(downAt + len, false);
        this._lastUpAt = downAt + len;
      } else {
        this._straightDown = true;
        this._schedule(downAt, true);
        this._lastUpAt = downAt;
        this._armMaxDown(downAt);
      }
      return;
    }

    // Key up.
    if (msg.cancel) {
      // A stop this close to the start of an element still queued: nothing worth
      // sending is left of it, so its key-down goes too. A key line set and
      // cleared at the same instant is not certain to end up clear.
      const sliver = this._events.find((e) => e.down && e.at <= playAt && playAt - e.at < MIN_ELEMENT_MS);
      this._dropAfter(playAt);
      if (sliver) {
        this._clearEdge(sliver.h);
        this._events = this._events.filter((e) => e !== sliver);
      }
    }
    const upAt = Math.max(playAt, this._lastUpAt);
    this._straightDown = false;
    this._clearMaxDown();
    this._schedule(upAt, false);
    this._lastUpAt = upAt;
  }

  /** Stop at once: drop everything scheduled and key the radio up. */
  stop() {
    for (const e of this._events) this._clearEdge(e.h);
    this._events = [];
    this._clearMaxDown();
    this._straightDown = false;
    this._offset = null;
    this._lastUpAt = 0;
    this._key(false);
    this._flushOver();
  }

  /**
   * How long one key-line change took to complete (main.js times the
   * key-port set call). Counted only inside an over this playout is keying.
   */
  noteLineSetMs(ms) {
    if (!this._overLateMs.length || !Number.isFinite(ms)) return;
    this._overLineSetMs.push(ms);
  }

  _startStreak(now, at) {
    if (this._lateInStreak) {
      this._log(`[CW] paddle stream: ${this._lateInStreak} element(s) arrived late over the network (worst ${Math.round(this._worstLateMs)} ms); keying delay now ${Math.round(this._bufferMs)} ms`);
    }
    this._lateInStreak = 0;
    this._worstLateMs = 0;
    // A quiet network earns the buffer back slowly, one streak at a time.
    this._bufferMs = Math.max(this._baseBufferMs, this._bufferMs - 10);
    this._offset = now + this._bufferMs - at;
    this._lastUpAt = 0;
  }

  _schedule(at, down) {
    const ev = { at, down, h: null, fire: null };
    ev.fire = () => {
      const firedAt = this._now();
      const i = this._events.indexOf(ev);
      if (i >= 0) this._events.splice(i, 1);
      if (down && !this._down) this._keyedAt = at;
      this._key(down);
      this._noteEdgeFired(ev, firedAt);
    };
    // Its timer keys whatever is due before it first. Two timers set at different
    // moments can run in the wrong order when their edges are under 1 ms apart:
    // a STOP in the first millisecond of an element keyed up, then down, for good.
    ev.h = this._setEdge(() => this._fireThrough(at), Math.max(0, at - this._now()));
    this._events.push(ev);
  }

  // Key every edge up to time t, in order. push() calls it first, too: after a
  // stall of the main process a message can be read before the edges it came
  // after have fired. A cancel then took "not keyed yet" for "nothing on the
  // air", dropped the key-up of a key-down still waiting, and the radio stayed
  // keyed. The queue is read again for each edge: keying one can call stop().
  // An error from the key output is thrown only after the rest have fired: the
  // key-up behind a key-down that threw may have no timer of its own left.
  _fireThrough(t) {
    let failed = null;
    for (;;) {
      let next = null;
      for (const e of this._events) if (e.at <= t && (!next || e.at < next.at)) next = e;
      if (!next) break;
      this._clearEdge(next.h);
      try { next.fire(); } catch (err) { failed = failed || { err }; }
    }
    if (failed) throw failed.err;
  }

  // When the element keyed now ends: its scheduled key-up.
  _nextUpAt(now) {
    let t = Infinity;
    for (const e of this._events) if (!e.down && e.at >= now && e.at < t) t = e.at;
    return Number.isFinite(t) ? t : now;
  }

  _dropAfter(t) {
    this._events = this._events.filter((e) => {
      if (e.at > t) { this._clearEdge(e.h); return false; }
      return true;
    });
    if (this._lastUpAt > t) this._lastUpAt = t;
  }

  _armMaxDown(downAt) {
    this._clearMaxDown();
    this._maxDownTimer = this._setTimer(() => {
      this._maxDownTimer = null;
      if (!this._straightDown) return;
      this._log(`[CW] paddle stream: a key-down lasted ${this._maxDownMs} ms with no key-up; keyed up`);
      this._straightDown = false;
      // Every edge, a key-down that is overdue included: after a stall this
      // timer can run first, and nothing would end a key-down fired later.
      this._dropAfter(-Infinity);
      this._lastUpAt = this._now();
      this._key(false);
    }, Math.max(0, downAt + this._maxDownMs - this._now()));
  }

  _clearMaxDown() {
    if (this._maxDownTimer) { this._clearTimer(this._maxDownTimer); this._maxDownTimer = null; }
  }

  // Diagnostic bookkeeping, after the edge has been keyed.
  _noteEdgeFired(ev, firedAt) {
    this._overLateMs.push(firedAt - ev.at);
    this._lastFiredAt = firedAt;
    if (!this._overTimer && !this._events.length) this._armOverTimer(this._idleGapMs);
  }

  // The over ends when nothing has fired or been queued for idleGapMs.
  _armOverTimer(ms) {
    this._overTimer = this._setTimer(() => {
      this._overTimer = null;
      const quietFor = this._now() - this._lastFiredAt;
      if (this.busy || quietFor < this._idleGapMs) {
        this._armOverTimer(this.busy ? this._idleGapMs : this._idleGapMs - quietFor);
        return;
      }
      this._flushOver();
    }, Math.max(0, ms));
  }

  _flushOver() {
    if (this._overTimer) { this._clearTimer(this._overTimer); this._overTimer = null; }
    if (!this._overLateMs.length) return;
    const line = formatPlayoutSummary(this._overLateMs, this._overLineSetMs);
    this._overLateMs = [];
    this._overLineSetMs = [];
    this._log(line);
  }

  _key(down) {
    if (down === this._down) return;
    this._down = down;
    this._output({ down, timestamp: this._now() });
  }
}

function median(xs) {
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * The one line per over. lateMs: each edge's fire time minus its scheduled
 * time; lineSetMs: how long each key-port line change took (may be empty).
 */
function formatPlayoutSummary(lateMs, lineSetMs) {
  const late = lateMs.filter(Number.isFinite).map((v) => Math.max(0, v));
  const r = (v) => Math.round(v);
  let line = `[CW] paddle playout, last over: ${late.length} edges, ` +
    `late median ${r(median(late))} ms, max ${r(Math.max(...late))} ms, ` +
    `${late.filter((v) => v > 10).length} over 10 ms`;
  const set = (lineSetMs || []).filter(Number.isFinite);
  if (set.length) {
    line += `; key line set median ${r(median(set))} ms, max ${r(Math.max(...set))} ms`;
  }
  return line;
}

module.exports = { CwKeyPlayout, formatPlayoutSummary };
