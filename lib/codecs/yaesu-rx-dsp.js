'use strict';
/**
 * Contour, manual notch and IF shift on a Yaesu (#570, #324), and the filter
 * width read back. One of these belongs to a KenwoodCodec whose model has an
 * `rxDsp` block (lib/rig-models.js); a radio without the block is asked and
 * sent nothing.
 *
 * Commands, each from that model's own CAT reference (page = the PDF's):
 *            FT-710   FTDX10   FTDX101  FT-991A  FT-991   FT-891   FTX-1
 *            2306-C   2308-F   2308-L   1711-D   1612-D0  1909-C   2508-C
 *   CO       p.9      p.9      p.9      p.6      p.6      p.7      p.9
 *   BP       p.8      p.8      p.8      p.6      p.6      p.6      p.8
 *   IS       p.15     p.15     p.15     p.11     p.11     p.11     p.18
 *   EX menu  p.13     p.13     p.12     p.9      p.9      p.9      p.13
 *   ID       p.14     p.14     p.15     p.11     p.11     p.11     p.18
 * CO00/CO01 contour on/off and 10-3200 Hz; BP00/BP01 manual notch on/off and
 * 10-3200 Hz in 10 Hz steps; IS +/-1200 Hz (FT-991 +/-1000) in 20 Hz steps,
 * in three forms:
 *   'fixed'  IS0 0 sign nnnn   (P2 fixed)
 *   'plain'  IS0 sign nnnn     (no P2)
 *   'onoff'  IS0 P2 sign nnnn  (P2 0 off, 1 on)
 * CO02/CO03 are the APF, which is not here.
 *
 * The contour's level and width and the notch's width are menu items (EX), and
 * the same menu number is another setting on another radio: the FT-991A's 112,
 * contour level, is SSB TX BPF on the FT-991, which shares its model row. So
 * the radio is asked which one it is (ID;, read only), and commandsFor() has a
 * menu command only for an ID the model's block names. Until the answer, and
 * for any other radio, there is none to ask or send, whoever wants it. After a
 * short silence (DOUBT_MS) it is asked again, and menu commands wait for that
 * answer: another radio may be on the same port. When the controller calls the
 * link down, everything about the radio is forgotten.
 *
 * Nothing goes out while the radio is known to transmit: a change made then is
 * sent after it, and no question is asked. A key-down at the radio itself is
 * known from the controller's TX; poll, so up to about a second late.
 */
const { FIELDS, BY_KEY, normalize } = require('../rx-dsp');

// Contour, manual notch and IF shift (#570, #324): the models whose own CAT
// reference has CO, BP and IS. Each such row also has an `rxDsp` block: the
// form of its IS command and, for each radio the row serves, by its answer to
// ID;, the EX menu numbers for contour level, contour width and notch width
// (pages above). A menu number of one radio is another
// setting on the next, a transmit one on the FT-991, so no menu command goes to
// a radio whose ID is not in its row's list (lib/rig-models.js).
const YAESU_RX_DSP_CAPS = { contour: true, manualNotch: true, ifShift: true };
// FTDX101D and FTDX101MP: one CAT reference (2308-L), one menu list.
const YAESU_FTDX101_DSP_MENUS = { contourLevel: '030202', contourWidth: '030203', notchWidth: '030205' };

// At most one set this often however fast a slider moves; the last value wins.
const SEND_MS = 150;
// This long after the last set the radio is asked what it took. Until then its
// answers are to questions from before the set.
const SETTLE_MS = 400;
// Questions in a row without an answer before the value is taken as unknown
// (a mode without that control). It is then asked for on every 4th round.
const MISSES = 3;
// Nothing heard for this long (the poll gets answers every second): menu
// commands wait until the radio has said again which one it is.
const DOUBT_MS = 3000;
const pad = (n, w) => String(Math.abs(n)).padStart(w, '0');
const signed = (n, w) => (n < 0 ? '-' : '+') + pad(n, w);
const EX_KEYS = ['contourLevel', 'contourWidth', 'notchWide'];

/**
 * What to send and how to read the answer, for each control this radio has.
 * `id` is its answer to ID; (null = not known). Without a menu list for that
 * very ID the EX_KEYS are left out, and the shift keeps to the range every
 * radio of the row has.
 */
function commandsFor(spec, id = null) {
  const own = id && Object.prototype.hasOwnProperty.call(spec.byId, id) ? spec.byId[id] : null;
  const onOff = (q, w) => ({ ask: q, set: (v) => q + pad(v ? 1 : 0, w), read: (s) => (/^0*[01]$/.test(s) ? Number(s) === 1 : null) });
  const digits = (q, w, scale = 1) => ({ ask: q, set: (v) => q + pad(v / scale, w), read: (s) => (/^\d+$/.test(s) ? Number(s) * scale : null) });
  const signedRead = (s) => (/^[+-]\d+$/.test(s) ? Number(s) || 0 : null);
  const shift = {
    fixed: { set: (v) => 'IS00' + signed(v, 4), read: (s) => signedRead(s.slice(1)) },
    plain: { set: (v) => 'IS0' + signed(v, 4), read: signedRead },
    onoff: { set: (v) => 'IS0' + (v ? 1 : 0) + signed(v, 4), read: (s) => (s[0] === '0' ? 0 : signedRead(s.slice(1))) },
  }[spec.shift];
  const max = Math.min(...(own ? [own] : Object.values(spec.byId)).map((r) => r.shiftMax || BY_KEY.ifShift.max));
  const ex = own ? {
    contourLevel: { ask: 'EX' + own.contourLevel, set: (v) => 'EX' + own.contourLevel + signed(v, 2), read: signedRead },
    contourWidth: digits('EX' + own.contourWidth, 2),
    notchWide: onOff('EX' + own.notchWidth, 1),
  } : {};
  return {
    contour: onOff('CO00', 4),
    contourHz: digits('CO01', 4),
    notch: onOff('BP00', 3),
    notchHz: digits('BP01', 3, 10),
    ifShift: { ask: 'IS0', max, ...shift },
    ...ex,
  };
}

class YaesuRxDsp {
  /**
   * @param {object} spec  the model's rxDsp block
   * @param {{write: (cmd: string) => void, emit: (patch: object) => void, keyed: () => boolean, width?: {ask: string, read: (msg: string) => void}}} io
   */
  constructor(spec, io) {
    this._io = io;
    this._spec = spec;
    this._round = ['contour', 'notch', 'ifShift', ...(io.width ? ['width'] : [])];
    this._timer = null;
    this.reset();
  }

  /** The link closed: nothing waits, nothing is known. */
  reset() {
    clearTimeout(this._timer);
    this._timer = null;
    this._id = null; // the next radio on this link may be another one
    this._heard = 0;
    this._doubt = false;
    this._cmds = commandsFor(this._spec);
    this._known = {};
    this._waiting = new Map(); // key -> value not sent yet
    this._lastSet = 0;
    this._checkAt = new Map(); // key -> when to ask what the radio took
    this._misses = {};
    this._queue = ['id', ...FIELDS.map((f) => f.key), ...(this._io.width ? ['width'] : [])].filter((k) => this._canAsk(k)); // everything once
    this._catchUp = true;
    this._rounds = 0;
  }

  /** The link went silent for long: as reset(), and the menu values are taken down. */
  forget() {
    for (const key of EX_KEYS) if (this._known[key] != null) this._io.emit({ [key]: null });
    this.reset();
  }

  /** Is it still the radio that gave the ID? */
  _doubted() {
    if (this._id && Date.now() - this._heard > DOUBT_MS) this._doubt = true;
    return this._doubt;
  }

  _canAsk(key) { return !!this._cmds[key] || key === 'width' || (key === 'id' && !this._id); }

  /** The radio said which one it is: its own menu items, if the model's block has them. */
  _identify(id) {
    this._misses.id = 0;
    this._doubt = false;
    if (id === this._id) return;
    for (const key of EX_KEYS) { // from another ID on this link: that radio's
      this._waiting.delete(key);
      this._checkAt.delete(key);
      if (this._known[key] != null) { this._known[key] = null; this._io.emit({ [key]: null }); }
    }
    this._id = id;
    this._cmds = commandsFor(this._spec, id);
    const own = EX_KEYS.filter((k) => this._cmds[k]);
    this._queue = [...this._queue.filter((k) => this._canAsk(k) && !own.includes(k)), ...own];
    if (own.length) this._catchUp = true;
  }

  /** False when it is not a value this control takes, or this radio is not known to have the control. */
  set(key, value) {
    const c = this._cmds[key];
    let v = c ? normalize(key, value) : null;
    if (v === null) return false;
    if (c.max) v = Math.max(-c.max, Math.min(c.max, v));
    this._waiting.delete(key); // the newest goes last, so another control is not kept waiting
    this._waiting.set(key, v);
    this._pump();
    return true;
  }

  _pump() {
    clearTimeout(this._timer);
    this._timer = null;
    if (this._io.keyed()) return; // poll() goes on when the radio receives
    const now = Date.now();
    const held = (key) => EX_KEYS.includes(key) && this._doubted();
    const next = [...this._waiting].find(([key]) => !held(key));
    if (next) {
      const wait = this._lastSet + SEND_MS - now;
      if (wait > 0) { this._later(wait); return; }
      const [key, v] = next;
      this._waiting.delete(key);
      this._lastSet = now;
      this._checkAt.set(key, now + SETTLE_MS);
      this._io.write(this._cmds[key].set(v) + ';');
      this._take(key, v);
    } else {
      for (const [key, at] of this._checkAt) {
        if (at > now) continue;
        this._checkAt.delete(key);
        if (held(key)) this._queue.push(key); else this._ask(key);
      }
    }
    if (this._waiting.size) this._later(SEND_MS);
    else if (this._checkAt.size) this._later(Math.max(1, Math.min(...this._checkAt.values()) - now));
  }

  _later(ms) {
    this._timer = setTimeout(() => { this._timer = null; this._pump(); }, ms);
    if (this._timer.unref) this._timer.unref();
  }

  _ask(key) {
    this._misses[key] = (this._misses[key] || 0) + 1;
    if (this._misses[key] > MISSES && this._known[key] != null) { this._known[key] = null; this._io.emit({ [key]: null }); }
    this._io.write((key === 'id' ? 'ID' : key === 'width' ? this._io.width.ask : this._cmds[key].ask) + ';');
  }

  /**
   * One question, from the controller's poll loop between its bursts (two while
   * there is catching up to do). The on/off states, the shift and the width go
   * round; a contour's or notch's own settings are asked for only while it is on.
   */
  poll() {
    if (this._io.keyed()) return;
    this._pump();
    if (this._doubted()) { // first which radio it is
      if ((this._misses.id || 0) < MISSES) { this._ask('id'); return; }
      this.forget(); // it answers other things, not this
    }
    for (let n = this._catchUp ? 2 : 1; n > 0; n--) {
      if (!this._queue.length) { this._catchUp = false; this._refill(); }
      const key = this._queue.shift();
      if (key && !this._waiting.has(key) && !this._checkAt.has(key)) this._ask(key);
    }
  }

  _refill() {
    this._rounds++;
    this._queue = ['id', ...this._round, ...FIELDS.filter((f) => f.with && this._known[f.with] === true).map((f) => f.key)]
      .filter((k) => this._canAsk(k) && ((this._misses[k] || 0) < MISSES || this._rounds % 4 === 0));
  }

  _take(key, v) {
    const turnedOn = v === true && this._known[key] === false;
    this._known[key] = v;
    this._io.emit({ [key]: v });
    if (!turnedOn) return;
    // Switched on at the radio or here: its position is wanted now.
    const own = FIELDS.filter((f) => f.with === key && this._cmds[f.key]).map((f) => f.key);
    this._queue = [...own, ...this._queue.filter((k) => !own.includes(k))];
    this._catchUp = true;
  }

  /** A message without its ';'. True when it was one of ours. */
  parse(msg) {
    if (Date.now() - this._heard > DOUBT_MS) { // answering (again): the unanswered questions of the silence do not count
      this._doubted();
      this._misses = {};
      if (!this._id) this._queue = ['id', ...this._queue.filter((k) => k !== 'id')];
    }
    this._heard = Date.now();
    const id = /^ID(\d{4})$/.exec(msg);
    if (id) { this._identify(id[1]); return true; }
    const w = this._io.width;
    if (w && msg.startsWith(w.ask)) { this._misses.width = 0; w.read(msg); return true; }
    for (const [key, c] of Object.entries(this._cmds)) {
      if (!msg.startsWith(c.ask)) continue;
      const v = c.read(msg.slice(c.ask.length));
      if (v === null) return true;
      this._misses[key] = 0;
      if (!this._waiting.has(key) && !this._checkAt.has(key)) this._take(key, v);
      return true;
    }
    return false;
  }
}

module.exports = { YAESU_RX_DSP_CAPS, YAESU_FTDX101_DSP_MENUS, YaesuRxDsp, commandsFor, EX_KEYS, SEND_MS, SETTLE_MS, MISSES, DOUBT_MS };
