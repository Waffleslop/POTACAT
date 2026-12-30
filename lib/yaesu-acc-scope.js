'use strict';
/**
 * A Yaesu's own band scope, read from its rear ACC jack by a home-made
 * ESP32-S3 board and sent to this computer over USB serial (#1397).
 * EXPERIMENTAL: written from published descriptions, not yet seen with a
 * board here. An unofficial board, not a Yaesu product.
 *
 * Two open projects publish the format their firmware sends. The code here is
 * our own, from their descriptions; none of theirs is copied. What each fact
 * rests on, and what is unproven, is in docs/yaesu-acc-scope.md.
 *
 *   'ya'  Yaesu ACC Spectrum, MM5AGM (github.com/mm5agm/Yaesu_ACC_Spectrum,
 *         docs/protocol.md "Packets"):
 *           59 41 | type 'F' frame, 'T' status text | flags (bit 0: cut short)
 *           | length u16 LE | sequence u16 LE | payload
 *         No checksum. A packet is sent whole or not at all.
 *   'hub' FTDX10_WF_HUB, SLTPLAN (github.com/SLTPLAN/FTDX10_WF_HUB, README_EN
 *         "Frame Format"):
 *           66 CC FF | length u16 BE | XOR of the payload | payload
 *
 * Both carry the same payload: the 4096 bytes the radio clocks out, about 25
 * times a second. Bytes 0..849 are the spectrum, inverted, as on the FT-710's
 * USB bridge and the SCU-LAN10.
 *
 * The board is only listened to. Nothing here ever writes to its port: a
 * single byte can change the MM5AGM board's settings and restart it.
 */

const { EventEmitter } = require('events');
const { isFrameAligned } = require('./yaesu-scope');
const { toScopeFrame } = require('./sculan10-scope');
const { SPAN_HZ_BY_CODE, formatHz, formatSpan } = require('./scope-axis');

const FRAME_BYTES = 4096;
const ROW_POINTS = 850;
const FORMATS = Object.freeze({
  ya: { name: 'Yaesu ACC Spectrum (MM5AGM)', header: 8, maxPayload: 8192 },   // its firmware's buffer
  hub: { name: 'FTDX10_WF_HUB (SLTPLAN)', header: 6, maxPayload: 4600 },      // its MAX_PAYLOAD_LEN
});
const SUPPORTED_TEXT = 'POTACAT knows two kinds of board firmware: Yaesu ACC Spectrum (MM5AGM) and FTDX10_WF_HUB (SLTPLAN).';
const TYPE_FRAME = 0x46;   // 'F'
const TYPE_TEXT = 0x54;    // 'T'
const STATUS_PREFIX = 'ACC pipe:';
const MAX_TEXT = 1024;     // the status line is about 250 bytes
const TAIL_ZERO = 64;      // of the 994 zero bytes that end every published frame
const RELOCK_BYTES = 65536; // a locked format is given up after this much of nothing
const SAMPLE_BYTES = 400;  // of what could not be read, kept to name the problem

// The span on the radio's screen is the middle 791 of the 850 points, with
// point 425 on the centre (MM5AGM docs/protocol.md "Where each row sits":
// measured at every span on an FTDX101MP; the FTDX10's own screen agreed).
const SPAN_POINTS = 791;
const SPAN_FROM = 425 - (SPAN_POINTS - 1) / 2;

// ─── The byte stream ─────────────────────────────────────────────────────────

/** Whether a 4096-byte body can be one whole frame: the end of it is padding.
 *  A frame with bytes lost on the way ends in the next packet instead, which
 *  is the only way to tell in the format without a checksum. */
function tailIsPadding(body) {
  if (isFrameAligned(body)) return true;   // the FT-710's FF 01 EE 01 padding, should a radio send it here
  for (let i = body.length - TAIL_ZERO; i < body.length; i++) if (body[i] !== 0) return false;
  return true;
}

/**
 * Reads either firmware's stream in chunks of any size. It learns which one is
 * speaking from the first packet that checks out, then looks only for that
 * one until RELOCK_BYTES go by without a packet (a board that was reflashed).
 *
 * Events: 'format' (id), 'frame' ({ format, body, seq }), 'status' (text).
 * Counters: bytes, frames, damaged (bad checksum or torn), odd (a whole packet
 * of another length: the firmware forwards short reads too), missed (sequence
 * gaps, MM5AGM only), skipped (bytes outside any packet).
 */
class AccBoardParser extends EventEmitter {
  constructor() { super(); this.reset(); }

  reset() {
    this._buf = Buffer.alloc(0);
    this._sinceGood = 0;
    this._lastSeq = null;
    this._sample = Buffer.alloc(0);
    this.format = null;
    this.bytes = 0; this.frames = 0; this.damaged = 0; this.odd = 0; this.missed = 0; this.skipped = 0;
    this.statusText = '';
  }

  /** The last bytes that belonged to no packet, to name what is speaking. */
  get unread() { return this._sample; }

  feed(chunk) {
    if (!chunk || !chunk.length) return;
    this.bytes += chunk.length;
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : Buffer.from(chunk);
    let at = 0;
    for (;;) {
      const start = this._findHeader(at);
      if (start < 0) {
        // Keep what could be the start of a header; the rest is noise.
        const keep = Math.max(at, this._buf.length - 2);
        this._skip(at, keep);
        at = keep;
        break;
      }
      this._skip(at, start);
      at = start;
      const used = this._packetAt(at);
      if (used === 0) break;              // not all here yet: at most one packet is held
      if (used < 0) { this._skip(at, at - used); at -= used; } else at += used;
    }
    this._buf = at ? Buffer.from(this._buf.subarray(at)) : this._buf;
  }

  _skip(from, to) {
    if (to <= from) return;
    this.skipped += to - from;
    this._sinceGood += to - from;
    this._sample = Buffer.concat([this._sample, this._buf.subarray(from, to)]).subarray(-SAMPLE_BYTES);
    if (this.format && this._sinceGood > RELOCK_BYTES) { this.format = null; this._lastSeq = null; }
  }

  _findHeader(from) {
    const b = this._buf;
    for (let i = from; i + 2 < b.length; i++) {
      if (this.format !== 'hub' && b[i] === 0x59 && b[i + 1] === 0x41 && (b[i + 2] === TYPE_FRAME || b[i + 2] === TYPE_TEXT)) return i;
      if (this.format !== 'ya' && b[i] === 0x66 && b[i + 1] === 0xCC && b[i + 2] === 0xFF) return i;
    }
    return -1;
  }

  /** The packet at i: bytes used, 0 = wait for more, negative = not a packet, skip that many. */
  _packetAt(i) {
    const b = this._buf;
    const id = b[i] === 0x59 ? 'ya' : 'hub';
    const f = FORMATS[id];
    if (b.length - i < f.header) return 0;
    const len = id === 'ya' ? b.readUInt16LE(i + 4) : b.readUInt16BE(i + 3);
    if (len > f.maxPayload || (id === 'hub' && len === 0)) return -1;
    if (id === 'ya' && b[i + 2] === TYPE_TEXT && len > MAX_TEXT) return -1;
    if (b.length - i < f.header + len) return 0;
    const body = b.subarray(i + f.header, i + f.header + len);

    if (id === 'hub') {
      let x = 0;
      for (let k = 0; k < len; k++) x ^= body[k];
      if (x !== b[i + 5]) { this.damaged++; return -3; }
      this._good(id);
      if (len === FRAME_BYTES) this._frame(id, body, null); else this.odd++;
      return f.header + len;
    }

    if (b[i + 2] === TYPE_TEXT) {
      const text = body.toString('latin1');
      if (!text.startsWith(STATUS_PREFIX)) return -3;
      this._good(id);
      this._sequence(b.readUInt16LE(i + 6));
      this.statusText = text;
      this.emit('status', text);
      return f.header + len;
    }
    // A frame of another length has nothing to check it by, so it cannot
    // choose the format; once the format is known it is a short read.
    if (len !== FRAME_BYTES) {
      if (this.format !== 'ya') return -3;
      const next = i + f.header + len;
      if (b.length < next + 2) return 0;
      if (b[next] !== 0x59 || b[next + 1] !== 0x41) { this.damaged++; return -3; }
      this.odd++;
      this._sequence(b.readUInt16LE(i + 6));
      return f.header + len;
    }
    if ((b[i + 3] & 1) || !tailIsPadding(body)) { this.damaged++; return -3; }
    const seq = b.readUInt16LE(i + 6);
    this._good(id);
    this._sequence(seq);
    this._frame(id, body, seq);
    return f.header + len;
  }

  _good(id) {
    this._sinceGood = 0;
    if (this.format === id) return;
    this.format = id;
    this._lastSeq = null;
    this.emit('format', id);
  }

  _sequence(seq) {
    if (this._lastSeq != null) this.missed += (seq - this._lastSeq - 1) & 0xFFFF;
    this._lastSeq = seq;
  }

  _frame(id, body, seq) {
    this.frames++;
    this.emit('frame', { format: id, body: Buffer.from(body), seq });
  }
}

// ─── The frame ───────────────────────────────────────────────────────────────

/**
 * One body as the frame every scope surface draws: the points inside the
 * radio's span (see SPAN_POINTS), stretched to 850, 0 weakest .. 255 strongest.
 * So the ends of the picture are the ends of the span, and a click lands where
 * the scale says without a rule of its own for this source.
 */
function decodeRow(body, seq = 0) {
  const levels = new Uint8Array(SPAN_POINTS);
  for (let i = 0; i < SPAN_POINTS; i++) levels[i] = 255 - body[SPAN_FROM + i];
  return toScopeFrame(levels, { seq });
}

/**
 * What the frame itself says about its tuning, for the log only: the first
 * frame of a session is checked against CAT by whoever reads the report. The
 * axis comes from CAT, as for every other Yaesu scope. Offsets from MM5AGM
 * docs/protocol.md, "Where each row sits" and "The FTDX10".
 * @returns {{ layout, vfoHz, spanHz, placement } | null}
 */
function readTuning(body) {
  if (!body || body.length !== FRAME_BYTES) return null;
  const plausible = (hz) => hz >= 30e3 && hz <= 75e6;
  const make = (layout, vfoHz, spanByte, places) => ({
    layout, vfoHz, spanHz: SPAN_HZ_BY_CODE[spanByte & 0x0F] || null, placement: places[spanByte >> 6] || null,
  });
  const dx101 = body.readUInt32BE(3068);
  if (plausible(dx101)) return make('FTDX101', dx101, body[3062], ['cursor', 'center', 'fix']);
  const dx10 = body.readUInt32BE(3038);
  if (plausible(dx10) && body.readUInt32BE(3042) === dx10) return make('FTDX10', dx10, body[3030], ['center', 'cursor', 'fix']);
  return null;
}

/** One log line about a first frame. */
function describeFrame(f) {
  const row = Array.from(f.body.subarray(0, ROW_POINTS)).sort((a, b) => a - b);
  const t = readTuning(f.body);
  return `${FORMATS[f.format].name}, ${f.body.length} bytes; spectrum raw min/median/max ${row[0]}/${row[425]}/${row[849]}; `
    + (t ? `the frame says ${t.layout} layout, ${formatHz(t.vfoHz)}, span ${t.spanHz ? formatSpan(t.spanHz) : 'unknown'}, ${(t.placement || 'unknown mode').toUpperCase()}`
      : 'no tuning found where the published layouts have it');
}

/** The numbers in the MM5AGM status line that say whether the radio is sending. */
function parseStatus(text) {
  const s = String(text || '');
  if (!s.startsWith(STATUS_PREFIX)) return null;
  const num = (re) => { const m = s.match(re); return m ? Number(m[1]) : null; };
  const edges = s.includes('edges/s') ? s.slice(s.indexOf('edges/s')) : '';
  const edge = (n) => { const m = edges.match(new RegExp(`\\b${n} (\\d+)`)); return m ? Number(m[1]) : null; };
  return {
    version: (s.match(/version ([\d.]+)/) || [])[1] || null,
    mode: num(/SPI mode (\d)/),
    frames: num(/\bframes (\d+)/),
    cs: edge('CS'), clock: edge('CLOCK'), data: edge('DATA2'),
  };
}

// ─── What to tell the operator ───────────────────────────────────────────────

const CHECK_WIRING = 'Check that the radio is on, that the ACC plug is pushed right in, and the wires between the plug and the board.';

function diag(key, info = {}) {
  const port = info.port || 'the board\'s port';
  switch (key) {
    case 'no-port': return { key: 'acc-no-port', severity: 'blocker', headline: 'Choose the board\'s COM port',
      detail: 'The band scope from the ACC jack is on for this radio, but no COM port is chosen for the board.',
      action: 'Settings > Radio, Edit the radio, Band scope from an ESP32 board.' };
    case 'port-conflict': return { key: 'acc-port-conflict', severity: 'blocker', headline: 'That COM port belongs to the radio',
      detail: info.detail || '', action: 'Settings > Radio, Edit the radio, Band scope from an ESP32 board.' };
    case 'missing': return { key: 'acc-port-missing', severity: 'error', headline: `The board is not there (${port})`,
      detail: 'Check the USB cable between the board and this computer. If the board came back with another COM port number, choose it in Settings > Radio.',
      action: 'POTACAT keeps trying.' };
    case 'busy': return { key: 'acc-port-busy', severity: 'error', headline: `Another program has ${port} open`,
      detail: 'Only one program can read the board at a time. Close the other one.', action: 'POTACAT keeps trying.' };
    case 'open-failed': return { key: 'acc-port-error', severity: 'error', headline: `Could not open ${port}`,
      detail: info.detail || '', action: 'POTACAT keeps trying.' };
    case 'lost': return { key: 'acc-lost', severity: 'error', headline: 'The board was unplugged or restarted',
      detail: `${port} closed.`, action: 'The picture comes back by itself when the board does.' };
    case 'radio-quiet': return { key: 'acc-radio-quiet', severity: 'error', headline: 'The board works, but the radio is not sending its scope',
      detail: CHECK_WIRING, action: 'The picture comes back by itself when the data does.' };
    case 'damaged': return { key: 'acc-damaged', severity: 'error', headline: 'Scope data arrives, but it is damaged',
      detail: 'Every frame failed its check. Look at the wires between the ACC plug and the board: keep them short, and check the ground.',
      action: 'Try another USB cable or socket as well.' };
    case 'log-socket': return { key: 'acc-log-socket', severity: 'error', headline: `${port} is the board's message port, not its data port`,
      detail: 'Many of these boards have two USB sockets, and the scope data comes from the other one, marked USB.',
      action: 'Move the cable to the socket marked USB, then choose its COM port in Settings > Radio.' };
    case 'unknown': return { key: 'acc-unknown', severity: 'error', headline: 'The board sends something POTACAT cannot read',
      detail: SUPPORTED_TEXT + ' Other firmware, DX10 Console among them, does not work here.',
      action: 'Check which firmware is on the board, and that this is the board\'s port.' };
    default: return { key: 'acc-silent', severity: 'error', headline: `Nothing arrives from the board on ${port}`,
      detail: CHECK_WIRING + ' ' + SUPPORTED_TEXT,
      action: 'If the board has two USB sockets, use the one marked USB.' };
  }
}

/** Which of those fits a stream with no frames in it. */
function silenceKey(parser, quietBytes) {
  if (quietBytes) return parser.statusText || parser.frames ? 'radio-quiet' : 'silent';
  if (parser.format === 'ya' && !parser.damaged) return 'radio-quiet';   // status lines, no frames
  if (parser.damaged || parser.format) return 'damaged';
  const s = parser.unread.toString('latin1');
  if (s.includes(STATUS_PREFIX) || /\[(WiFi|UDP|SPI|USB|CMD|OK)\]|FTDX10 Adapter/.test(s)) return 'log-socket';
  return 'unknown';
}

/** An open error as a diag key: node-serialport's words on the three systems. */
function openErrorKey(err) {
  const m = String((err && err.message) || err || '');
  if (/file not found|no such file|ENOENT|ENXIO|ENODEV|cannot find/i.test(m)) return 'missing';
  if (/access (is )?denied|cannot lock|temporarily unavailable|EBUSY|resource busy/i.test(m)) return 'busy';
  return 'open-failed';
}

// ─── The port ────────────────────────────────────────────────────────────────

const RETRY_MS = Object.freeze([2000, 4000, 8000, 15000, 30000]);
const FIRST_FRAME_MS = 7000;   // the MM5AGM status line comes every 5 s: wait for one before judging
const SILENT_MS = 6000;        // after frames have flowed
const TX_GRACE_MS = 5000;      // whether the radio pauses its scope in transmit is not known
const TICK_MS = 1000;

/**
 * How the board's port is opened. DTR and RTS are the ESP32-S3's reset and
 * boot lines: a sequence on them restarts the chip or leaves it in its
 * bootloader. Both low is the resting state and what MM5AGM's document asks
 * for ("Open it with DTR and RTS low"). hupcl:false and rtscts:false make
 * node-serialport open the port that way on Windows, with no edge at all, and
 * leave the lines alone at close. 115200 is ignored by the board's own USB
 * and is what its message port runs at.
 */
function serialOptions(port) {
  return { path: port, baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', autoOpen: false, hupcl: false, rtscts: false, xon: false, xoff: false };
}

/**
 * Owns the board's COM port while somebody watches. Never writes to it.
 *
 * deps: createPort(options) -> a SerialPort-like object (open, set, close,
 * 'data' / 'close' / 'error'); isTransmitting(); now, setTimeout,
 * clearTimeout, setInterval, clearInterval for tests.
 *
 * Events: 'frame' (the 850-point frame for the shared fan-out), 'first'
 * ({ format, body, text } once per opening), 'diag' (a card for the operator),
 * 'waiting' (the port is open, no picture yet), 'log' (text).
 */
class AccScopeSource extends EventEmitter {
  constructor({ port, fps = 20 }, deps = {}) {
    super();
    this.port = port;
    this.fps = Math.max(1, Math.min(60, Number(fps) || 20));
    this._createPort = deps.createPort;
    this._tx = deps.isTransmitting || (() => false);
    this._now = deps.now || Date.now;
    this._t = {
      setTimeout: deps.setTimeout || setTimeout, clearTimeout: deps.clearTimeout || clearTimeout,
      setInterval: deps.setInterval || setInterval, clearInterval: deps.clearInterval || clearInterval,
    };
    this.parser = new AccBoardParser();
    this.parser.on('format', (id) => this.emit('log', `the board speaks the ${FORMATS[id].name} format`));
    this.parser.on('status', (t) => this._onStatus(t));
    this.parser.on('frame', (f) => this._onFrame(f));
    this._sp = null;
    this._openedAt = 0;
    this._stopped = true;
    this._retryAt = 0;
    this._retryTimer = null;
    this._tick = null;
    this._seq = 0;
  }

  /** @param {Promise} [after] the previous source's close, so a restart never meets its own port */
  start(after) {
    if (!this._stopped) return;
    this._stopped = false;
    this._tick = this._t.setInterval(() => this._judge(), TICK_MS);
    Promise.resolve(after).catch(() => {}).then(() => this._open());
  }

  /** Resolves once the port is closed. */
  stop() {
    this._stopped = true;
    if (this._retryTimer) { this._t.clearTimeout(this._retryTimer); this._retryTimer = null; }
    if (this._tick) { this._t.clearInterval(this._tick); this._tick = null; }
    return this._closePort();
  }

  _closePort() {
    const sp = this._sp;
    this._sp = null;
    if (!sp) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => resolve();
      sp.closeWhenOpen = done;                       // still opening: closed by its open callback
      if (!sp.isOpen) { if (!sp.opening) done(); return; }
      try { sp.close(done); } catch { done(); }
    });
  }

  _open() {
    if (this._stopped || this._sp) return;
    this._openedAt = 0;
    let sp;
    try { sp = this._createPort(serialOptions(this.port)); } catch (err) { this._openFailed(err); return; }
    this._sp = sp;
    sp.on('error', (err) => { if (this._sp === sp) this.emit('log', `${this.port}: ${err && err.message ? err.message : err}`); });
    sp.on('data', (chunk) => { if (this._sp === sp) { this._lastByteAt = this._now(); this.parser.feed(chunk); } });
    sp.on('close', () => { if (this._sp === sp) { this._sp = null; this._lost(); } });
    sp.open((err) => {
      if (this._sp !== sp) {                          // stopped while it opened
        const done = sp.closeWhenOpen || (() => {});
        if (err) { done(); return; }
        try { sp.close(done); } catch { done(); }
        return;
      }
      if (err) { this._sp = null; this._openFailed(err); return; }
      // Linux and macOS raise both lines as the port opens; put them down
      // together (one call, so never RTS without DTR, which is the reset).
      try { sp.set({ dtr: false, rts: false }, () => {}); } catch { /* a driver without modem lines */ }
      this.parser.reset();
      this._openedAt = this._now();
      this._lastByteAt = 0;
      this._lastFrameAt = 0;
      this._nextDue = 0;
      this._firstSent = false;
      this._diagKey = null;
      this._statusLogged = false;
      this.emit('log', `${this.port} open, listening`);
      this.emit('waiting');
    });
  }

  _openFailed(err) {
    const key = openErrorKey(err);
    this._retry(diag(key, { port: this.port, detail: String((err && err.message) || err || '') }), String((err && err.message) || err));
  }

  _lost() {
    if (this._stopped) return;
    this._retry(diag('lost', { port: this.port }), 'the port closed');
  }

  _retry(d, why) {
    if (this._stopped) return;
    const ms = RETRY_MS[Math.min(this._retryAt, RETRY_MS.length - 1)];
    this._retryAt++;
    // The same failure again is not news.
    if (this._diagKey !== d.key) this.emit('log', `${this.port}: ${why}; trying again in ${ms / 1000} s, then less often`);
    this._diagKey = d.key;
    this.emit('diag', d);
    this._retryTimer = this._t.setTimeout(() => { this._retryTimer = null; this._open(); }, ms);
  }

  _onStatus(text) {
    if (this._statusLogged) return;
    this._statusLogged = true;
    this.emit('log', 'board status: ' + text.replace(/[^\x20-\x7e]/g, ' ').replace(/, wifi .*?(?=, edges\/s|$)/, ''));
  }

  _onFrame(f) {
    const now = this._now();
    this._lastFrameAt = now;
    this._diagKey = null;
    this._retryAt = 0;
    if (!this._firstSent) {
      this._firstSent = true;
      this.emit('first', { ...f, text: describeFrame(f) });
    }
    // The board sends 25 a second; the window's Frame rate setting caps it, as
    // on the FT-710. The due time moves by whole steps, so 25 becomes 20 and
    // not every other frame.
    const step = 1000 / this.fps;
    if (now < this._nextDue - 5) return;
    this._nextDue = now - this._nextDue > step ? now + step : this._nextDue + step;
    this.emit('frame', decodeRow(f.body, ++this._seq));
  }

  /** Once a second: is a picture arriving, and if not, what is wrong? */
  _judge() {
    if (this._stopped || !this._sp || !this._openedAt) return;
    const now = this._now();
    if (this._tx()) { this._lastTxAt = now; return; }
    const since = Math.max(this._lastFrameAt || this._openedAt, this._lastTxAt ? this._lastTxAt + TX_GRACE_MS : 0);
    if (now - since < (this._lastFrameAt ? SILENT_MS : FIRST_FRAME_MS)) return;
    const quiet = !this._lastByteAt || now - this._lastByteAt >= SILENT_MS;
    const key = silenceKey(this.parser, quiet);
    const d = diag(key, { port: this.port });
    if (this._diagKey === d.key) return;
    this._diagKey = d.key;
    const p = this.parser;
    const st = parseStatus(p.statusText);
    this.emit('log', `no scope frames for ${Math.round((now - (this._lastFrameAt || this._openedAt)) / 1000)} s: ${d.headline} (bytes ${p.bytes}, frames ${p.frames}, damaged ${p.damaged}, other lengths ${p.odd}, unread ${p.skipped}`
      + (st && st.cs != null ? `; the board counts CS ${st.cs}, CLOCK ${st.clock}, DATA2 ${st.data} a second, 25 / 819200 / thousands is right` : '') + ')'
      + (key === 'unknown' ? ` first unread bytes: ${p.unread.subarray(0, 32).toString('hex')}` : ''));
    this.emit('diag', d);
  }
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

/** A packet as either firmware's description has it (tests and simulators). */
function buildPacket(format, payload, { type = 'F', flags = 0, seq = 0 } = {}) {
  const body = Buffer.from(payload);
  if (format === 'ya') {
    const h = Buffer.from([0x59, 0x41, type.charCodeAt(0), flags, 0, 0, 0, 0]);
    h.writeUInt16LE(body.length, 4);
    h.writeUInt16LE(seq & 0xFFFF, 6);
    return Buffer.concat([h, body]);
  }
  const h = Buffer.from([0x66, 0xCC, 0xFF, 0, 0, 0]);
  h.writeUInt16BE(body.length, 3);
  let x = 0;
  for (const v of body) x ^= v;
  h[5] = x;
  return Buffer.concat([h, body]);
}

/** An FTDX10 frame as MM5AGM docs/protocol.md "The FTDX10" lays it out. `levels`: 850, 0..255. */
function buildFtdx10Body(levels, { vfoHz = 14074000, spanCode = 4, placement = 0 } = {}) {
  const b = Buffer.alloc(FRAME_BYTES, 0);
  for (let i = 0; i < ROW_POINTS; i++) b[i] = 255 - (levels ? levels[i] : 0);
  b[3030] = (placement << 6) | spanCode;
  b.writeUInt32BE(vfoHz, 3038);
  b.writeUInt32BE(vfoHz, 3042);
  return b;
}

module.exports = {
  FRAME_BYTES, ROW_POINTS, SPAN_POINTS, SPAN_FROM, FORMATS, RELOCK_BYTES, RETRY_MS, FIRST_FRAME_MS, SILENT_MS, TX_GRACE_MS,
  AccBoardParser, AccScopeSource, decodeRow, readTuning, describeFrame, parseStatus,
  diag, silenceKey, openErrorKey, serialOptions, buildPacket, buildFtdx10Body,
};
