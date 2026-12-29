// WSJT-X UDP protocol client
// Implements the QDataStream-based binary protocol from NetworkMessage.hpp
// Reference: https://sourceforge.net/p/wsjt/wsjtx/ci/master/tree/Network/NetworkMessage.hpp

const dgram = require('dgram');
const { EventEmitter } = require('events');
const { parseCq } = require('../renderer/jtcat-parser'); // dual-mode, pure

const MAGIC = 0xADBCCBDA;
const SCHEMA = 3;

// Message types
const MSG = {
  HEARTBEAT: 0,
  STATUS: 1,
  DECODE: 2,
  CLEAR: 3,
  REPLY: 4,
  QSO_LOGGED: 5,
  CLOSE: 6,
  REPLAY: 7,
  HALT_TX: 8,
  FREE_TEXT: 9,
  WSPR_DECODE: 10,
  LOCATION: 11,
  LOGGED_ADIF: 12,
  HIGHLIGHT_CALLSIGN: 13,
  SWITCH_CONFIGURATION: 14,
  CONFIGURE: 15,
};

/** Longest comments string a QSO_LOGGED (type 5) message carries, in UTF-8
 *  bytes. Logger32 (port 2237) loses every field after a comment longer than
 *  50 bytes, so name and dateTimeOn arrive empty and the QSO is dated
 *  30/12/1899 (#520, I3FIY). POTACAT's auto comments ("[POTA US-12601
 *  US-IL,US-WI Hackmatack National Wildlife Refuge]") run past that. The
 *  limit is bytes, not characters: an accented letter in a park name is two
 *  bytes, so 50 characters went out as 51 bytes (#754). Capped for every
 *  receiver; the LOGGED_ADIF (type 12) record keeps the full COMMENT. */
const QSO_LOGGED_COMMENT_MAX = 50;

// --- Binary reader (big-endian QDataStream) ---

class BinaryReader {
  constructor(buf) {
    this.buf = buf;
    this.offset = 0;
  }

  remaining() { return this.buf.length - this.offset; }

  readUInt8() {
    const v = this.buf.readUInt8(this.offset);
    this.offset += 1;
    return v;
  }

  readInt8() {
    const v = this.buf.readInt8(this.offset);
    this.offset += 1;
    return v;
  }

  readUInt16BE() {
    const v = this.buf.readUInt16BE(this.offset);
    this.offset += 2;
    return v;
  }

  readInt32BE() {
    const v = this.buf.readInt32BE(this.offset);
    this.offset += 4;
    return v;
  }

  readUInt32BE() {
    const v = this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    return v;
  }

  readUInt64BE() {
    // Read as two 32-bit halves (no BigInt needed for frequencies < 2^53)
    const hi = this.buf.readUInt32BE(this.offset);
    const lo = this.buf.readUInt32BE(this.offset + 4);
    this.offset += 8;
    return hi * 0x100000000 + lo;
  }

  readInt64BE() {
    const hi = this.buf.readInt32BE(this.offset);
    const lo = this.buf.readUInt32BE(this.offset + 4);
    this.offset += 8;
    return hi * 0x100000000 + lo;
  }

  readDoubleBE() {
    const v = this.buf.readDoubleBE(this.offset);
    this.offset += 8;
    return v;
  }

  readBool() {
    return this.readUInt8() !== 0;
  }

  readUtf8() {
    const len = this.readUInt32BE();
    if (len === 0xFFFFFFFF) return ''; // null string
    if (len === 0) return '';
    const s = this.buf.toString('utf-8', this.offset, this.offset + len);
    this.offset += len;
    return s;
  }

  readQTime() {
    // QTime: quint32 milliseconds since midnight
    const ms = this.readUInt32BE();
    return ms;
  }

  readQDateTime() {
    // QDate: qint64 Julian day number
    const julianDay = this.readInt64BE();
    // QTime: quint32 ms since midnight
    const msOfDay = this.readUInt32BE();
    // Timespec: quint8 (0=local, 1=UTC, 2=offset, 3=timezone)
    const timespec = this.readUInt8();

    // Convert Julian day to JS Date
    // Julian day 2440588 = Jan 1 1970
    const unixDays = julianDay - 2440588;
    const ms = unixDays * 86400000 + msOfDay;
    return new Date(ms);
  }
}

// --- Binary writer (big-endian QDataStream) ---

class BinaryWriter {
  constructor() {
    this.parts = [];
  }

  writeUInt8(v) {
    const b = Buffer.alloc(1);
    b.writeUInt8(v, 0);
    this.parts.push(b);
  }

  writeInt8(v) {
    const b = Buffer.alloc(1);
    b.writeInt8(v, 0);
    this.parts.push(b);
  }

  writeUInt16BE(v) {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(v, 0);
    this.parts.push(b);
  }

  writeInt32BE(v) {
    const b = Buffer.alloc(4);
    b.writeInt32BE(v, 0);
    this.parts.push(b);
  }

  writeUInt32BE(v) {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(v, 0);
    this.parts.push(b);
  }

  writeBool(v) {
    this.writeUInt8(v ? 1 : 0);
  }

  writeUtf8(s) {
    if (s == null) {
      this.writeUInt32BE(0xFFFFFFFF); // null string
      return;
    }
    // Coerce, don't trust: a QSO object reaches this encoder from a dozen log
    // paths that do not agree on types (the Log QSO pop-out sent txPower as a
    // Number), and `Buffer.from(100, 'utf-8')` THROWS — which aborts the whole
    // datagram and loses the QSO, exactly as the WRL sender's escXml did
    // (W9TEF 2026-09-19). One bad type must not cost an operator a contact.
    const strBuf = Buffer.isBuffer(s) ? s : Buffer.from(String(s), 'utf-8');
    this.writeUInt32BE(strBuf.length);
    this.parts.push(strBuf);
  }

  writeQTime(ms) {
    this.writeUInt32BE(ms);
  }

  writeUInt64BE(v) {
    const b = Buffer.alloc(8);
    const hi = Math.floor(v / 0x100000000);
    const lo = v >>> 0;
    b.writeUInt32BE(hi, 0);
    b.writeUInt32BE(lo, 4);
    this.parts.push(b);
  }

  writeInt64BE(v) {
    const b = Buffer.alloc(8);
    const hi = Math.floor(v / 0x100000000);
    const lo = v >>> 0;
    b.writeInt32BE(hi, 0);
    b.writeUInt32BE(lo, 4);
    this.parts.push(b);
  }

  writeDoubleBE(v) {
    const b = Buffer.alloc(8);
    b.writeDoubleBE(v, 0);
    this.parts.push(b);
  }

  writeQDateTime(date) {
    // Never an invalid date on the wire: a NaN becomes Julian day 0, which a
    // Delphi logger shows as 30/12/1899 (ik4idf, Logger32). A bad date is
    // sent as now instead; callers log it (validQDate).
    if (!(date instanceof Date) || !Number.isFinite(date.getTime())) date = new Date();
    // QDate: int64 Julian day number (Julian day 2440588 = Jan 1 1970)
    const unixMs = date.getTime();
    const unixDays = Math.floor(unixMs / 86400000);
    const julianDay = unixDays + 2440588;
    this.writeInt64BE(julianDay);
    // QTime: uint32 milliseconds since midnight UTC
    const msOfDay = unixMs - unixDays * 86400000;
    this.writeUInt32BE(msOfDay);
    // Timespec: 1 = UTC
    this.writeUInt8(1);
  }

  // QColor: colorSpec(int8) + alpha(uint16) + red(uint16) + green(uint16) + blue(uint16) + pad(uint16)
  writeQColor(color) {
    if (!color) {
      // Invalid/null color — colorSpec = -1
      this.writeInt8(-1);
      // Still need the 5 uint16 fields
      this.writeUInt16BE(0);
      this.writeUInt16BE(0);
      this.writeUInt16BE(0);
      this.writeUInt16BE(0);
      this.writeUInt16BE(0);
      return;
    }
    this.writeInt8(1); // colorSpec = 1 (RGB)
    this.writeUInt16BE(color.a != null ? color.a : 0xFFFF); // alpha
    this.writeUInt16BE(color.r != null ? color.r * 257 : 0); // red (0-255 -> 0-65535)
    this.writeUInt16BE(color.g != null ? color.g * 257 : 0); // green
    this.writeUInt16BE(color.b != null ? color.b * 257 : 0); // blue
    this.writeUInt16BE(0); // pad
  }

  toBuffer() {
    return Buffer.concat(this.parts);
  }
}

// --- Message builders ---

function buildHeader(writer, msgType, id) {
  writer.writeUInt32BE(MAGIC);
  writer.writeUInt32BE(SCHEMA);
  writer.writeUInt32BE(msgType);
  writer.writeUtf8(id);
}

function encodeReply(id, decode, modifiers) {
  const w = new BinaryWriter();
  buildHeader(w, MSG.REPLY, id);
  w.writeQTime(decode.time);
  w.writeInt32BE(decode.snr);
  w.writeDoubleBE(decode.deltaTime);
  w.writeUInt32BE(decode.deltaFrequency);
  w.writeUtf8(decode.mode);
  w.writeUtf8(decode.message);
  w.writeBool(decode.lowConfidence || false);
  w.writeUInt8(modifiers || 0);
  return w.toBuffer();
}

function encodeHaltTx(id, autoTxOnly) {
  const w = new BinaryWriter();
  buildHeader(w, MSG.HALT_TX, id);
  w.writeBool(autoTxOnly !== false); // default true
  return w.toBuffer();
}

function encodeHighlightCallsign(id, callsign, bgColor, fgColor, highlightLast) {
  const w = new BinaryWriter();
  buildHeader(w, MSG.HIGHLIGHT_CALLSIGN, id);
  w.writeUtf8(callsign);
  w.writeQColor(bgColor);
  w.writeQColor(fgColor);
  w.writeBool(highlightLast || false);
  return w.toBuffer();
}

function encodeHeartbeat(id, maxSchema) {
  const w = new BinaryWriter();
  buildHeader(w, MSG.HEARTBEAT, id);
  w.writeUInt32BE(maxSchema || SCHEMA);
  w.writeUtf8('POTACAT');
  w.writeUtf8('');
  return w.toBuffer();
}

// --- Message parsers ---

function parseHeartbeat(r) {
  return {
    maxSchema: r.readUInt32BE(),
    version: r.readUtf8(),
    revision: r.remaining() >= 4 ? r.readUtf8() : '',
  };
}

function parseStatus(r) {
  const status = {
    dialFrequency: r.readUInt64BE(),
    mode: r.readUtf8(),
    dxCall: r.readUtf8(),
    report: r.readUtf8(),
    txMode: r.readUtf8(),
    txEnabled: r.readBool(),
    transmitting: r.readBool(),
    decoding: r.readBool(),
    rxDF: r.readInt32BE(),
    txDF: r.readInt32BE(),
    deCall: r.readUtf8(),
    deGrid: r.readUtf8(),
    dxGrid: r.readUtf8(),
    txWatchdog: r.readBool(),
    subMode: r.readUtf8(),
    fastMode: r.readBool(),
  };
  if (r.remaining() >= 1) status.specialOpMode = r.readUInt8();
  if (r.remaining() >= 4) status.frequencyTolerance = r.readUInt32BE();
  if (r.remaining() >= 4) status.trPeriod = r.readUInt32BE();
  if (r.remaining() >= 4) status.configName = r.readUtf8();
  return status;
}

function parseDecode(r) {
  return {
    isNew: r.readBool(),
    time: r.readQTime(),
    snr: r.readInt32BE(),
    deltaTime: r.readDoubleBE(),
    deltaFrequency: r.readUInt32BE(),
    mode: r.readUtf8(),
    message: r.readUtf8(),
    lowConfidence: r.readBool(),
    offAir: r.remaining() >= 1 ? r.readBool() : false,
  };
}

function parseClear(r) {
  return {
    window: r.remaining() >= 1 ? r.readUInt8() : 2,
  };
}

function parseQsoLogged(r) {
  return {
    dateTimeOff: r.readQDateTime(),
    dxCall: r.readUtf8(),
    dxGrid: r.readUtf8(),
    txFrequency: r.readUInt64BE(),
    mode: r.readUtf8(),
    reportSent: r.readUtf8(),
    reportReceived: r.readUtf8(),
    txPower: r.readUtf8(),
    comments: r.readUtf8(),
    name: r.readUtf8(),
    dateTimeOn: r.readQDateTime(),
    operatorCall: r.readUtf8(),
    myCall: r.readUtf8(),
    myGrid: r.readUtf8(),
    exchangeSent: r.remaining() >= 4 ? r.readUtf8() : '',
    exchangeReceived: r.remaining() >= 4 ? r.readUtf8() : '',
  };
}

function parseLoggedAdif(r) {
  return {
    adif: r.readUtf8(),
  };
}

// --- Extract callsign from FT8/FT4 decode message ---
// Messages look like:  "CQ K1ABC FN42"  or  "W2XYZ K1ABC -05"  or  "K1ABC W2XYZ R-12"
function extractCallsigns(message) {
  if (!message) return { dxCall: '', deCall: '' };
  // Compound (Fox/Hound, multi-answer): "K9NW RR73; KI5QQG <P4/WE9V> -04".
  // Two QSOs in one transmission; the SENDER is named only in the second
  // half, hash-bracketed. Reading it as "TO FROM" took "RR73;" for the call
  // and put the DXpedition in European Russia (R = UA) — K3SBP 2026-10-18.
  if (message.indexOf(';') >= 0) {
    const segs = message.split(';').map((s) => s.trim()).filter(Boolean);
    if (segs.length === 2) {
      const sender = (segs[1].split(/\s+/)[1] || '').replace(/^<|>$/g, '');
      return { deCall: segs[0].split(/\s+/)[0] || '', dxCall: sender === '...' ? '' : sender };
    }
  }
  const parts = message.trim().split(/\s+/);

  if (parts[0] === 'CQ') {
    // The shared CQ parser: the first callsign-shaped word after CQ, or ''.
    // Taking the word by position gave "CQ DX EU-OC-A" a country and new-one
    // tags, so it looked like a station worth calling (#1420).
    return { dxCall: parseCq(message).call, deCall: '' };
  }

  // "W2XYZ K1ABC ..." — first is caller, second is being called
  return { deCall: parts[0] || '', dxCall: parts[1] || '' };
}

// --- WsjtxClient class ---

class WsjtxClient extends EventEmitter {
  constructor() {
    super();
    this.socket = null;
    this.connected = false;
    this.wsjtxId = null;        // WSJT-X instance ID (learned from heartbeat)
    this.wsjtxAddr = null;      // Remote address (IP)
    this.wsjtxPort = null;      // Remote port
    this.listenPort = 2237;
    this.heartbeatTimer = null;
    this.heartbeatTimeout = null;
    // When WSJT-X last sent a Heartbeat or Status (ms), 0 = never: the
    // WSJT-X Mode 'heard' decision (lib/wsjtx-mode-notice.js, #547).
    this.lastHeardAt = 0;
    // Why the UDP port could not be opened ({ port, code, message }), or null (#1392).
    this.listenError = null;
    this._highlightedCalls = new Set(); // track what we've highlighted
  }

  connect(port) {
    this.listenPort = port || 2237;
    this.disconnect();

    this.socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    this.socket.on('message', (msg, rinfo) => {
      try {
        this._handleMessage(msg, rinfo);
      } catch (err) {
        this.emit('error', err);
      }
    });

    let bound = false;
    this.socket.on('error', (err) => {
      // Before the bind succeeds, an error means the port never opened: nothing
      // from WSJT-X can arrive until the port is opened again (#1392).
      if (!bound) this.listenError = { port: this.listenPort, code: err.code || '', message: err.message || String(err) };
      this.emit('error', err);
    });

    this.socket.bind(this.listenPort, () => {
      bound = true;
      this.emit('status', { connected: false, listening: true, port: this.listenPort });
    });
  }

  disconnect() {
    this.connected = false;
    this.lastHeardAt = 0;
    this.listenError = null;
    this.wsjtxId = null;
    this.wsjtxAddr = null;
    this.wsjtxPort = null;
    this._highlightedCalls.clear();

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.heartbeatTimeout) {
      clearTimeout(this.heartbeatTimeout);
      this.heartbeatTimeout = null;
    }
    if (this.socket) {
      try { this.socket.close(); } catch { /* ignore */ }
      this.socket = null;
    }
  }

  _send(buf) {
    if (!this.socket || !this.wsjtxAddr || !this.wsjtxPort) return;
    this.socket.send(buf, 0, buf.length, this.wsjtxPort, this.wsjtxAddr);
  }

  _resetHeartbeatTimeout() {
    if (this.heartbeatTimeout) clearTimeout(this.heartbeatTimeout);
    // If no heartbeat in 30s, consider WSJT-X disconnected
    this.heartbeatTimeout = setTimeout(() => {
      if (this.connected) {
        this.connected = false;
        this.wsjtxId = null;
        this._highlightedCalls.clear();
        this.emit('status', { connected: false, listening: true, port: this.listenPort });
      }
    }, 30000);
  }

  _handleMessage(buf, rinfo) {
    if (buf.length < 12) return;

    const r = new BinaryReader(buf);
    const magic = r.readUInt32BE();
    if (magic !== MAGIC) return;

    const schema = r.readUInt32BE();
    const msgType = r.readUInt32BE();
    const id = r.readUtf8();
    // Our own bridges' heartbeats and Status (id POTACAT) when the extra UDP
    // destination shares this port: never mistake POTACAT for WSJT-X.
    if (id === 'POTACAT') return;

    // Remember WSJT-X's address so we can send back to it
    if (!this.wsjtxAddr || this.wsjtxAddr !== rinfo.address || this.wsjtxPort !== rinfo.port) {
      this.wsjtxAddr = rinfo.address;
      this.wsjtxPort = rinfo.port;
    }

    try {
      switch (msgType) {
        case MSG.HEARTBEAT: {
          const hb = parseHeartbeat(r);
          this.wsjtxId = id;
          this.lastHeardAt = Date.now();
          if (!this.connected) {
            this.connected = true;
            this.emit('status', { connected: true, version: hb.version, id });
          }
          this._resetHeartbeatTimeout();
          // Reply with our own heartbeat
          this._send(encodeHeartbeat(id, SCHEMA));
          break;
        }
        case MSG.STATUS: {
          const status = parseStatus(r);
          this.wsjtxId = id;
          this.lastHeardAt = Date.now();
          this._resetHeartbeatTimeout();
          if (!this.connected) {
            this.connected = true;
            this.emit('status', { connected: true, id });
          }
          this.emit('wsjtx-status', status);
          break;
        }
        case MSG.DECODE: {
          const decode = parseDecode(r);
          decode.id = id;
          const calls = extractCallsigns(decode.message);
          decode.dxCall = calls.dxCall;
          decode.deCall = calls.deCall;
          this.emit('decode', decode);
          break;
        }
        case MSG.CLEAR: {
          const clear = parseClear(r);
          this.emit('clear', clear);
          break;
        }
        case MSG.QSO_LOGGED: {
          const qso = parseQsoLogged(r);
          this.emit('qso-logged', qso);
          break;
        }
        case MSG.CLOSE: {
          this.connected = false;
          this.wsjtxId = null;
          this._highlightedCalls.clear();
          this.emit('status', { connected: false, listening: true, port: this.listenPort });
          break;
        }
        case MSG.LOGGED_ADIF: {
          const adif = parseLoggedAdif(r);
          this.emit('logged-adif', adif);
          break;
        }
        default:
          // Ignore unknown message types
          break;
      }
    } catch (err) {
      this.emit('error', err);
    }
  }

  // --- Outbound commands ---

  /**
   * Reply to a decode — equivalent to double-clicking it in WSJT-X.
   * @param {object} decode - The decode object (from 'decode' event)
   * @param {number} [modifiers=0] - 0=none, 2=Shift, 4=Ctrl, 8=Alt
   */
  reply(decode, modifiers) {
    if (!this.wsjtxId) return;
    this._send(encodeReply(this.wsjtxId, decode, modifiers || 0));
  }

  /**
   * Halt transmission.
   * @param {boolean} [autoTxOnly=true] - If true, only disables auto-Tx
   */
  haltTx(autoTxOnly) {
    if (!this.wsjtxId) return;
    this._send(encodeHaltTx(this.wsjtxId, autoTxOnly));
  }

  /**
   * Highlight a callsign in WSJT-X's Band Activity window.
   * @param {string} callsign
   * @param {object|null} bgColor - {r, g, b} (0-255) or null to clear
   * @param {object|null} fgColor - {r, g, b} (0-255) or null to clear
   */
  highlightCallsign(callsign, bgColor, fgColor) {
    if (!this.wsjtxId) return;
    this._send(encodeHighlightCallsign(this.wsjtxId, callsign, bgColor, fgColor, false));
    if (bgColor || fgColor) {
      this._highlightedCalls.add(callsign);
    } else {
      this._highlightedCalls.delete(callsign);
    }
  }

  /**
   * Clear all highlights we've set.
   */
  clearHighlights() {
    if (!this.wsjtxId) return;
    for (const call of this._highlightedCalls) {
      this._send(encodeHighlightCallsign(this.wsjtxId, call, null, null, false));
    }
    this._highlightedCalls.clear();
  }
}

module.exports = {
  WsjtxClient, extractCallsigns, MSG, BinaryWriter, buildHeader, encodeHeartbeat, encodeStatus, bridgeStatusFields, wsjtxGrid, encodeLoggedAdif, encodeQsoLogged,
  QSO_LOGGED_COMMENT_MAX, qsoLoggedComment, BinaryReader, parseQsoLogged,
  encodeDecode, decodeFromJtcat, parseBridgeInbound, replySlot, encodeReply, encodeHaltTx,
};

// --- POTACAT as the WSJT-X a companion app (GridTracker) listens to ---
// AE5JE 2026-10-28: "feed FT decodes from POTACAT JT directly to GridTracker
// and have GT use POTACAT JT to make QSO's". Decodes go out as WSJT-X DECODE
// (type 2); GridTracker answers a double-click with REPLY (type 4) and its
// stop button with HALT_TX (type 8), sent back to the address the decode
// came from.

/** WSJT-X's one-character mode in a DECODE: '~' FT8, '+' FT4. FT2 has no
 *  WSJT-X mark of its own; the Status carries "FT2". */
const DECODE_MODE_CHAR = { FT8: '~', FT4: '+', FT2: '~' };

/** A JTCAT decode result → the DECODE fields. `periodStartMs` is the UTC
 *  start of the slot it was heard in (WSJT-X's "time"). */
function decodeFromJtcat(r, mode, periodStartMs) {
  const d = new Date(periodStartMs);
  const msOfDay = ((d.getUTCHours() * 60 + d.getUTCMinutes()) * 60 + d.getUTCSeconds()) * 1000;
  const snr = Math.round(Number(r && r.db));
  const dt = Number(r && r.dt);
  const df = Math.round(Number(r && r.df));
  return {
    isNew: true,
    time: msOfDay,
    snr: Number.isFinite(snr) ? snr : 0,
    deltaTime: Number.isFinite(dt) ? Math.round(dt * 10) / 10 : 0,
    deltaFrequency: Number.isFinite(df) && df > 0 ? df : 0,
    mode: DECODE_MODE_CHAR[String(mode || 'FT8').toUpperCase()] || '~',
    message: String((r && r.text) || '').trim(),
    lowConfidence: !!(r && r.ap),
    offAir: false,
  };
}

function encodeDecode(id, dec) {
  const w = new BinaryWriter();
  buildHeader(w, MSG.DECODE, id);
  w.writeBool(dec.isNew !== false);
  w.writeQTime(dec.time >>> 0);
  w.writeInt32BE(dec.snr | 0);
  w.writeDoubleBE(Number(dec.deltaTime) || 0);
  w.writeUInt32BE(dec.deltaFrequency >>> 0);
  w.writeUtf8(dec.mode || '~');
  w.writeUtf8(dec.message || '');
  w.writeBool(!!dec.lowConfidence);
  w.writeBool(!!dec.offAir);
  return w.toBuffer();
}

/** What a companion app sent back to a bridge: { type: 'reply', id, reply }
 *  or { type: 'halt', id, autoTxOnly } or null for anything else (its own
 *  heartbeats, highlight colours, malformed packets). */
function parseBridgeInbound(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
    const r = new BinaryReader(buf);
    if (r.readUInt32BE() !== MAGIC) return null;
    r.readUInt32BE(); // schema
    const type = r.readUInt32BE();
    const id = r.readUtf8();
    if (type === MSG.REPLY) {
      const reply = {
        time: r.readQTime(),
        snr: r.readInt32BE(),
        deltaTime: r.readDoubleBE(),
        deltaFrequency: r.readUInt32BE(),
        mode: r.readUtf8(),
        message: r.readUtf8(),
        lowConfidence: r.readBool(),
        modifiers: r.remaining() >= 1 ? r.readUInt8() : 0,
      };
      return { type: 'reply', id, reply };
    }
    if (type === MSG.HALT_TX) return { type: 'halt', id, autoTxOnly: r.remaining() >= 1 ? r.readBool() : true };
    return null;
  } catch {
    return null;
  }
}

/** The slot a reply's decode was heard in ('even' | 'odd'), from its
 *  time-of-day, for a decode no longer in the cache. */
function replySlot(timeMs, mode) {
  const cycle = String(mode || '').toUpperCase() === 'FT4' || mode === '+' ? 7500 : 15000;
  return Math.floor((timeMs >>> 0) / cycle) % 2 === 0 ? 'even' : 'odd';
}

// STATUS (type 1), field order from WSJT-X NetworkMessage.hpp. GridTracker2
// marks a source valid only on its first Status and drops everything else from
// it until then — QSO_LOGGED and LOGGED_ADIF included, with no error anywhere
// (KC8ZPI 2026-10-24: heartbeats + QSOs reached port 2237, GridTracker sat on
// "waiting for message"). So a bridge that logs QSOs must also send this.
function encodeStatus(id, st) {
  const s = st || {};
  const w = new BinaryWriter();
  buildHeader(w, MSG.STATUS, id);
  w.writeUInt64BE(Math.max(0, Math.round(Number(s.dialFreqHz) || 0)));
  w.writeUtf8(s.mode || '');
  w.writeUtf8(s.dxCall || '');
  w.writeUtf8(s.report || '');
  w.writeUtf8(s.txMode || s.mode || '');
  w.writeBool(!!s.txEnabled);
  w.writeBool(!!s.transmitting);
  w.writeBool(!!s.decoding);
  w.writeUInt32BE(Math.max(0, Math.round(Number(s.rxDf) || 0)));
  w.writeUInt32BE(Math.max(0, Math.round(Number(s.txDf) || 0)));
  w.writeUtf8(s.deCall || '');
  w.writeUtf8(s.deGrid || '');
  w.writeUtf8(s.dxGrid || '');
  w.writeBool(false);          // Tx watchdog
  w.writeUtf8('');             // sub-mode
  w.writeBool(false);          // fast mode
  w.writeUInt8(0);             // special operation mode: none
  w.writeUInt32BE(0xFFFFFFFF); // frequency tolerance: not set
  w.writeUInt32BE(0xFFFFFFFF); // T/R period: not set
  w.writeUtf8('POTACAT');      // configuration name
  w.writeUtf8('');             // Tx message
  return w.toBuffer();
}

/** A Maidenhead grid in WSJT-X form: capitals throughout, cut to 6 characters
 *  ("em66at" -> "EM66AT"). WSJT-X's own grid box turns both letter pairs into
 *  capitals (validators/MaidenheadLocatorValidator.cpp). GridTracker2 needs it:
 *  a field pair that is not capital A-R sets MY grid to II99 (#1173), and it
 *  compares the rest exactly with the grid it keeps in capitals, so "EM66at"
 *  was a move of station, and a map redraw, at every Status (#1427). Anything
 *  that is not a grid goes out trimmed, as before. */
function wsjtxGrid(g) {
  const s = String(g == null ? '' : g).trim();
  const m = /^[A-R]{2}[0-9]{2}([A-X]{2})?/i.exec(s);
  return m ? m[0].toUpperCase() : s;
}

/**
 * The Status fields POTACAT's WSJT-X bridge sends, the way WSJT-X fills them
 * (pure; main.js keeps `memo` between calls).
 *  - The dial is never 0: a moment with no dial from the radio was sent as
 *    0 Hz, which GridTracker reads as a band change, so its map blanked and
 *    recentred (_hawk71_ 2026-10-30). The last real dial is held.
 *  - The QSO in progress fills DX Call, DX Grid, Report and Tx Enabled, as
 *    WSJT-X's own boxes do, and is held for a minute after it ends: without
 *    them GridTracker's roster could not keep a QSO POTACAT started at the
 *    top (jgedmond 2026-10-31).
 * @param {object} o
 *   dialHz, mode, deCall, deGrid, transmitting
 *   qso     {call, grid, sentReport, phase} | null (the JTCAT QSO)
 *   engine  {txEnabled, txDf, rxDf} | null
 *   now     ms
 * @param {object} memo  { lastDialHz, lastDx:{call, grid, report, at} } (mutated)
 */
function bridgeStatusFields(o, memo) {
  const m = memo || {};
  const now = Number(o.now) || Date.now();
  const dial = Math.round(Number(o.dialHz) || 0);
  if (dial > 0) m.lastDialHz = dial;
  const q = o.qso;
  const live = !!(q && q.call && !['idle', 'done', 'cq'].includes(q.phase));
  if (live) m.lastDx = { call: String(q.call).toUpperCase(), grid: String(q.grid || '').slice(0, 4), report: q.sentReport || '', at: now };
  const dx = m.lastDx && (live || now - m.lastDx.at < 60000) ? m.lastDx : null;
  const e = o.engine || null;
  return {
    dialFreqHz: dial > 0 ? dial : (m.lastDialHz || 0),
    mode: o.mode || '',
    deCall: o.deCall || '',
    deGrid: wsjtxGrid(o.deGrid),
    transmitting: !!o.transmitting,
    dxCall: dx ? dx.call : '',
    dxGrid: dx ? dx.grid : '',
    report: dx ? dx.report : '',
    txEnabled: !!(e && e.txEnabled),
    txDf: e && e.txDf ? e.txDf : 0,
    rxDf: e && e.rxDf ? e.rxDf : 0,
  };
}

/**
 * Encode a LOGGED_ADIF message (type 12) — sends an ADIF record to listeners like HamRS.
 * @param {string} id - Application ID (e.g. 'POTACAT')
 * @param {string} adifText - Full ADIF text (header + record)
 * @returns {Buffer}
 */
function encodeLoggedAdif(id, adifText) {
  const w = new BinaryWriter();
  buildHeader(w, MSG.LOGGED_ADIF, id);
  w.writeUtf8(adifText);
  return w.toBuffer();
}

/** The comment as it goes out in a QSO_LOGGED message: at most
 *  QSO_LOGGED_COMMENT_MAX UTF-8 bytes, cut between characters (code points),
 *  never inside one, trailing whitespace trimmed after a cut. A character
 *  that would cross the limit is left out whole (#754). */
function qsoLoggedComment(comment) {
  const s = comment == null ? '' : String(comment);
  if (Buffer.byteLength(s, 'utf8') <= QSO_LOGGED_COMMENT_MAX) return s;
  let out = '';
  let used = 0;
  for (const ch of s) {                            // iterates code points
    const n = Buffer.byteLength(ch, 'utf8');
    if (used + n > QSO_LOGGED_COMMENT_MAX) break;
    out += ch;
    used += n;
  }
  return out.replace(/\s+$/, '');
}

/**
 * Encode a QSO_LOGGED message (type 5) — structured QSO data for WSJT-X companion apps.
 * This is the primary message most apps (HamRS, JTAlert, GridTracker) listen for.
 * @param {string} id - Application ID
 * @param {object} qso - QSO fields
 * @returns {Buffer}
 */
function encodeQsoLogged(id, qso) {
  const w = new BinaryWriter();
  buildHeader(w, MSG.QSO_LOGGED, id);
  const now = qso.dateTimeOff || new Date();
  const dateOn = qso.dateTimeOn || now;
  w.writeQDateTime(now);                          // dateTimeOff
  w.writeUtf8(qso.dxCall || '');                   // dxCall
  w.writeUtf8(qso.dxGrid || '');                   // dxGrid
  w.writeUInt64BE(qso.txFrequency || 0);           // txFrequency (Hz)
  w.writeUtf8(qso.mode || '');                     // mode
  w.writeUtf8(qso.reportSent || '');               // reportSent
  w.writeUtf8(qso.reportReceived || '');           // reportReceived
  w.writeUtf8(qso.txPower || '');                  // txPower
  w.writeUtf8(qsoLoggedComment(qso.comments));     // comments (capped, #520)
  w.writeUtf8(qso.name || '');                     // name
  w.writeQDateTime(dateOn);                        // dateTimeOn
  w.writeUtf8(qso.operatorCall || '');             // operatorCall
  w.writeUtf8(qso.myCall || '');                   // myCall
  w.writeUtf8(qso.myGrid || '');                   // myGrid
  w.writeUtf8(qso.exchangeSent || '');             // exchangeSent
  w.writeUtf8(qso.exchangeReceived || '');         // exchangeReceived
  w.writeUtf8(qso.propMode || '');                 // ADIF propagation mode (schema >= 2)
  return w.toBuffer();
}
