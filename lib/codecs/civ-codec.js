'use strict';
/**
 * CivCodec — Icom CI-V binary protocol encoder/decoder.
 * Handles frequency (BCD), mode, PTT, power, NB, ATU, CW text/speed.
 *
 * Replaces the old CivClient's protocol logic. Unlike the old code, this
 * codec implements ALL rig control commands (NB, filter, ATU, rfgain, txpower)
 * instead of leaving them as stubs.
 */
const { wholeOrTenth } = require('../rig-full-power');
const SupplyVoltage = require('../supply-voltage');
const { supplyVoltageCal } = require('../rig-models');
const MemoryRecall = require('../memory-recall');
const { EventEmitter } = require('events');
const { normalizeSteps, resolveStep } = require('../rig-gain-steps');
const { rawCatBytes } = require('../raw-cat-command');

// LSB below 10 MHz, USB from 10 MHz and on 60 m: the one rule (lib/ssb-sideband.js).
const { ssbSideband } = require('../ssb-sideband');
// CW or CW-R: the one rule, with the rig's setting (#753).
const CwSideband = require('../cw-sideband');
const { createMeterDiagLog } = require('../meter-diag-log');

// CI-V mode byte -> POTACAT mode name
const CIV_MODE_PARSE = {
  0x00: 'LSB', 0x01: 'USB', 0x02: 'AM', 0x03: 'CW',
  0x04: 'RTTY', 0x05: 'FM', 0x06: 'WFM', 0x07: 'CW', // CW-R
  0x08: 'RTTY', // RTTY-R
};

// POTACAT mode -> CI-V mode byte
const CIV_MODES = {
  'LSB':  { civMode: 0x00 },
  'USB':  { civMode: 0x01 },
  'AM':   { civMode: 0x02 },
  'CW':   { civMode: 0x03 },
  'RTTY': { civMode: 0x04 },
  'FM':   { civMode: 0x05 },
  // Wideband FM (broadcast receive on the IC-7100 / IC-705). The radio has
  // always REPORTED 0x06 as WFM, but there was no entry to SET it, so a VFO
  // preset saved in WFM tuned in whatever mode the radio was in, FM in
  // practice (kg6odijohn, IC-7100). A radio without WFM refuses the frame.
  'WFM':  { civMode: 0x06 },
  'DIGU': { civMode: 0x01, dataMode: true },
  'DIGL': { civMode: 0x00, dataMode: true },
  // FM-D / AM-D: the data form of FM and AM. A voice PTT whose audio comes
  // over the LAN or USB must move FM to FM-D, never to USB-D (KG5EIU IC-9700).
  'DIGFM': { civMode: 0x05, dataMode: true },
  'DIGAM': { civMode: 0x02, dataMode: true },
  'PKTUSB': { civMode: 0x01, dataMode: true },
  'PKTLSB': { civMode: 0x00, dataMode: true },
  'FT8':  { civMode: 0x01, dataMode: true },
  'FT4':  { civMode: 0x01, dataMode: true },
  'FT2':  { civMode: 0x01, dataMode: true },
  'MSK144': { civMode: 0x01, dataMode: true },
};

// FE bytes a sleeping Icom needs ahead of the power-on frame (Icom CI-V
// reference, "Power ON"). Unknown/absent rate → the longest run.
const CIV_WAKEUP_FE = { 115200: 150, 57600: 75, 38400: 50, 19200: 25, 9600: 13, 4800: 7 };
function civWakeupPreambleCount(baudRate) {
  const n = CIV_WAKEUP_FE[Number(baudRate)];
  if (n) return n;
  const b = Number(baudRate);
  if (!Number.isFinite(b) || b <= 0) return 150;
  // Non-table rate: scale from 150 @ 115200, never fewer than 7.
  return Math.max(7, Math.ceil(150 * b / 115200));
}

// Icom SWR meter raw (0-255) -> the wire scale every display reads
// (ratio = 1 + wire/60). Hamlib 4.7.0 rigs/icom/ic7300.c IC7300_SWR_CAL.
const ICOM_SWR_CAL = [[0, 1.0], [48, 1.5], [80, 2.0], [120, 3.0], [240, 6.0], [255, 6.25]];
function icomSwrToWire(raw) {
  const r = Math.max(0, Math.min(255, Number(raw) || 0));
  let ratio = ICOM_SWR_CAL[ICOM_SWR_CAL.length - 1][1];
  for (let i = 1; i < ICOM_SWR_CAL.length; i++) {
    const [x0, y0] = ICOM_SWR_CAL[i - 1], [x1, y1] = ICOM_SWR_CAL[i];
    if (r <= x1) { ratio = y0 + (y1 - y0) * (r - x0) / (x1 - x0); break; }
  }
  return Math.max(0, Math.min(255, Math.round((ratio - 1) * 60)));
}

// Icom RF power meter raw (0-255) -> fraction of rated output. Hamlib 4.7.0
// rigs/icom/ic7300.c IC7300_RFPOWER_METER_CAL (0 %, 50 %, 100 %).
const ICOM_PO_CAL = [[0, 0], [143, 0.5], [213, 1.0]];
function icomPowerToWatts(raw, cal, maxPower) {
  const r = Math.max(0, Math.min(255, Number(raw) || 0));
  let frac = cal[cal.length - 1][1];
  for (let i = 1; i < cal.length; i++) {
    const [x0, y0] = cal[i - 1], [x1, y1] = cal[i];
    if (r <= x1) { frac = y0 + (y1 - y0) * (r - x0) / (x1 - x0); break; }
  }
  if (r > cal[cal.length - 1][0]) frac = cal[cal.length - 1][1];
  return Math.max(0, Math.round(frac * (maxPower || 100)));
}

class CivCodec extends EventEmitter {
  /**
   * @param {object} model — rig model entry
   * @param {function} writeFn — writes Buffer to transport
   */
  constructor(model, writeFn, opts) {
    super();
    this._model = model;
    this._writeRaw = writeFn;
    this._write = writeFn;
    // One command in flight on a real CI-V line: see CivPacer. opts.pace:
    //   'auto'   start unpaced (the burst timing every working Icom has
    //            always had) and switch only if this radio is seen dropping
    //            replies (pacingCheck);
    //   'always' / true   paced from the first frame;
    //   'never' / absent  never paced.
    this._pacer = null;
    this._paceOpts = opts || {};
    const pace = opts && opts.pace;
    this._paceMode = pace === true || pace === 'always' ? 'always' : pace === 'auto' ? 'auto' : 'never';
    this._dropDetectMs = (opts && opts.dropDetectMs) || 10000;
    this._dropWatch = null;
    this.rearmPacingDetection();
    if (this._paceMode === 'always') this.enablePacing(opts);
    this._radioAddr = model.civAddr || 0x94;
    // #312: S-meter / ALC request and reply lines in session.log, rate-limited.
    this._meterDiag = createMeterDiagLog(opts && opts.meterDiag);
    this._ctrlAddr = 0xE0;
    // Learn the radio's CI-V address from its own frames (sweep 3c, opts.learnAddress,
    // a USB link with one radio on it). Every Icom reply frame carries the radio's
    // own address as its "from" byte (IC-7300 Full Manual p.160, IC-7100 p.361:
    // FE FE E0 94 FB FD), so until the configured address has answered once, a
    // reply to our address hunt, or two transceive frames from one other address,
    // say where the radio really is.
    this._learnAddress = !!(opts && opts.learnAddress);
    this._heardFromRadio = false;
    this._otherAddr = null;
    this._otherHits = 0;
    this._modes = Object.assign({}, CIV_MODES, model.modes || {});
    this._modeParse = Object.assign({}, CIV_MODE_PARSE, model.modesParse || {});
    this._maxPower = model.maxPower || 100;

    // Response parser state
    this._buf = Buffer.alloc(0);
    this._lastMode = null;
    this._lastModeByte = null;
    this._lastUnknownModeByte = null; // dedupe for the unrecognized-mode diagnostic
    this._unhandledCmds = new Set();  // dedupe for the unhandled-frame diagnostic
    this._badFreqLogged = false;      // dedupe for the undecodable-frequency diagnostic
    // Last filter byte (0x01=FIL1, 0x02=FIL2, 0x03=FIL3) the rig reported on
    // a mode poll. Older Icoms (IC-7100, IC-7200, IC-9100, IC-706MKIIG)
    // silently DROP cmd 0x06 when sent with a single mode byte — they
    // require the 2-byte form [mode, filter]. POTACAT used to send 1-byte
    // to "preserve per-mode filter memory," which is fine on the IC-7300/
    // 7610/9700 (newer Icoms accept either form) but bricks the older
    // rigs (K6RBJ IC-7100 2026-05-25: mode changes did nothing, PTT
    // produced wrong mode). We now send 2 bytes — but we echo back the
    // filter byte the rig itself last reported, so the rig's filter memory
    // is preserved without relying on the optional-arg behavior.
    this._lastFilterByte = 0x01; // FIL1 default until first mode poll arrives
    // Per-mode filter memory, keyed `${modeByte}:${dataOn ? 1 : 0}` (an Icom
    // keeps separate FIL memories for USB and USB-D). Echoing the CURRENT
    // mode's filter into a different mode's set command carried CW's FIL3
    // into SSB; the target mode's own last-reported filter is what belongs
    // in the frame, and the current one is only the fallback for a mode the
    // rig has never reported.
    this._filterByMode = {};
    // VFO / split / other-VFO readback state (see setVfo and getVfoSplit).
    this._vfo = 'A';                 // last VFO the radio ACKed us selecting (no query exists)
    this._vfoPending = null;         // {vfo, at} until the ACK lands
    this._splitOn = false;           // from the 0F readback
    this._splitPending = false; this._splitUnsupported = false; this._splitNaks = 0;
    this._otherPending = false; this._otherSeen = false; this._otherUnsupported = false; this._otherNaks = 0;
    // The other VFO's MODE (26 01, #1169): Split up copies the selected VFO's
    // mode to the TX VFO and puts the TX VFO's own mode back on Split off.
    // _modeOtherSaved is the TX VFO's [mode, data, filter] as read before the
    // copy; null = nothing to put back (never read, or already put back).
    this._modeOtherPending = 0; this._modeOtherSeen = false; this._modeOtherUnsupported = false; this._modeOtherNaks = 0;
    this._modeOtherReadWanted = false; this._modeOtherSaved = null;
    // DATA mode (cmd 0x1A sub 0x06, sub 0x04 on the IC-7200): the radio's
    // reply is [data, filter] where data is 00 OFF or 01/02/03 = DATA1/2/3 —
    // the IC-7610/7851/7760 class has three, each with its own MOD source.
    // WF4I's IC-7610 (#96/#97, 2026-10-15) runs FT8 on USB-D2: POTACAT sent
    // the one-byte form `1A 06 01`, which the IC-7610 does not take as a
    // DATA set, so JTCAT left the rig in plain USB; and `1A 06 00` on every
    // tune reset the filter to FIL1 — the reference guide's rule is "when
    // 00 is set, also set 00 to the filter byte", i.e. two bytes always.
    // We remember the D-number the radio reports and re-select THAT one.
    this._dataModeSub = model.civDataModeSub || 0x06;
    this._dataByte = 0x01;        // last DATA1/2/3 the rig reported (default DATA1)
    this._dataOn = null;          // last reported DATA state; null = never read
    this._dataModeSeen = false;   // a real [data, filter] reply has arrived
    this._dataPollPending = false;
    this._poNaks = 0;
    this._vdPending = 0; this._vdSeen = false; this._vdNaks = 0; // supply voltage (15 15, #763)
    // The IF filter width read back (1A 03 with no data; NJ2DX 2026-11-21): POTACAT only ever SET
    // it, so the VFO kept the last width it set (500 Hz from CW) after the radio went to FT8.
    this._filterPending = false; this._filterSeen = false; this._filterNaks = 0; this._filterUnsupported = false;
    this._dataModeNaks = 0;
    this._dataModeUnsupported = false; // latched after NAKs with no reply ever
    this._lastDataLogged = null;
    this._lastFreqHz = 0;
  }

  /**
   * One command at a time on a CI-V line: the next frame goes out when the
   * radio has answered the last one (data, ACK or NAK) or after
   * replyTimeoutMs. An Icom that hears new bytes while it is sending a reply
   * treats them as a collision and abandons the reply, so a poll tick that
   * wrote frequency, mode, PTT and S-meter back to back got an answer to the
   * LAST command only: on NA4DQ's IC-7300 (2026-11-05) the DATA-mode read,
   * last in its burst, was answered every time, while the mode (second in
   * every tick) and the RF power (mid-burst) never were, so mode stayed
   * unknown and a Guest Pass could not check its power cap. Hamlib and
   * WSJT-X send one command and wait for it.
   */
  enablePacing(opts) {
    if (this._pacer) return this._pacer;
    this._pacer = new CivPacer(this._writeRaw, opts);
    this._write = (buf) => this._pacer.send(buf);
    return this._pacer;
  }

  /** 'paced' | 'unpaced', and the mode it was asked for. */
  get pacingState() { return { mode: this._paceMode, paced: !!this._pacer }; }

  /**
   * A new connection: watch again for dropped replies. A radio already
   * switched to paced stays paced (the result holds for the session).
   */
  rearmPacingDetection() {
    this._dropWatch = { since: 0, answered: false, modeSeen: false, powerWantedAt: 0, powerSeen: false };
  }

  /** A Guest Pass needs the RF power read back: watch for it too. */
  notePowerWanted(now = Date.now()) {
    const w = this._dropWatch;
    if (w && !w.powerWantedAt && !w.powerSeen) w.powerWantedAt = now;
  }

  /**
   * Called once a poll tick (RigController). In 'auto', switch to paced when
   * the radio answers some polls (frequency 03 or DATA mode 1A 06) but within
   * the window has never answered the mode (04), or a wanted power read
   * (14 0A). Returns true on the tick it switches.
   */
  pacingCheck(now = Date.now(), { paused = false } = {}) {
    if (this._paceMode !== 'auto' || this._pacer) return false;
    const w = this._dropWatch;
    if (!w) return false;
    if (!w.since) { w.since = now; w.lastAt = now; return false; }
    // While transmitting the mode is not polled at all, so its silence proves
    // nothing: the window stands still (transmit-safety review).
    if (paused) {
      const step = now - (w.lastAt || now);
      w.since += step;
      if (w.powerWantedAt) w.powerWantedAt += step;
      w.lastAt = now;
      return false;
    }
    w.lastAt = now;
    if (!w.answered) return false;
    let why = '';
    if (!w.modeSeen && now - w.since >= this._dropDetectMs) why = 'no mode reply';
    else if (w.powerWantedAt && !w.powerSeen && now - w.powerWantedAt >= this._dropDetectMs) why = 'no power reply';
    if (!why) return false;
    this.enablePacing(this._paceOpts);
    this.emit('log', `[CAT] This radio drops replies to back-to-back CI-V commands (${why} in ${Math.round(this._dropDetectMs / 1000)} s); sending them one at a time from now on.`);
    this.emit('pacing', { reason: why });
    return true;
  }

  // --- Frame building ---

  _buildFrame(cmd, sub, data) {
    const payload = [];
    payload.push(cmd);
    if (sub != null) payload.push(sub);
    if (data) payload.push(...data);

    const frame = Buffer.alloc(4 + payload.length + 1);
    frame[0] = 0xFE; // preamble
    frame[1] = 0xFE;
    frame[2] = this._radioAddr;
    frame[3] = this._ctrlAddr;
    for (let i = 0; i < payload.length; i++) frame[4 + i] = payload[i];
    frame[frame.length - 1] = 0xFD; // end
    return frame;
  }

  /**
   * Recall memory channel `ch` (#308): 08 (memory mode), then 08 + the
   * channel in BCD (lib/memory-recall.js; Hamlib icom_set_vfo / icom_set_mem).
   * The radio's current memory group; the caller reads the frequency back.
   */
  selectMemory(ch) {
    const data = MemoryRecall.icomMemoryBcd(ch);
    this._sendCmd(0x08);
    this._sendCmd(0x08, null, data);
  }

  /** Back to VFO mode: 07, no data (Hamlib icom_set_vfo(RIG_VFO_VFO)). */
  selectVfoMode() {
    this._sendCmd(0x07);
  }

  _sendCmd(cmd, sub, data) {
    this._write(this._buildFrame(cmd, sub, data));
  }

  /** The CI-V address every frame is addressed TO (the radio's). */
  get radioAddress() { return this._radioAddr; }

  /**
   * Re-address the codec at runtime. Icom radios ignore any frame that is
   * not addressed to them, so a wrong address is total silence with a
   * healthy-looking link. Callers: the Icom Network test probe (tries each
   * likely address in turn) and the live Icom Network path, which adopts
   * the address the radio itself reports in its RS-BA1 Capabilities packet.
   * Until 2026-09-14 the test probe called this method and it did not
   * exist — the TypeError killed the app the moment the handshake finished.
   * Returns the address in force after the call.
   */
  setRadioAddress(addr) {
    const n = Number(addr);
    if (Number.isInteger(n) && n >= 0x00 && n <= 0xFF) this._radioAddr = n;
    return this._radioAddr;
  }

  /** Has the radio at the configured (or learned) address said anything yet? */
  get heardFromRadio() { return this._heardFromRadio; }

  /**
   * Sweep 3c: a frame from `fromAddr` to us or to everyone. The configured
   * address answering ends any learning. Otherwise, with learnAddress on, a
   * reply to us from another address (the radio answering our hunt) is
   * adopted at once; a transceive broadcast (to 00) only once a second one
   * comes from the same address. Never the controller (E0) or 00 itself.
   */
  _noteFromAddr(toAddr, fromAddr) {
    if (fromAddr === this._radioAddr) { this._heardFromRadio = true; return; }
    if (!this._learnAddress || this._heardFromRadio) return;
    if (fromAddr === this._ctrlAddr || fromAddr === 0x00) return;
    if (this._otherAddr !== fromAddr) { this._otherAddr = fromAddr; this._otherHits = 0; }
    this._otherHits++;
    if (toAddr !== this._ctrlAddr && this._otherHits < 2) return;
    const was = this._radioAddr;
    this._radioAddr = fromAddr;
    this._heardFromRadio = true;
    this.emit('address-learned', { was, now: fromAddr, by: toAddr === this._ctrlAddr ? 'reply' : 'transceive' });
  }

  /**
   * Sweep 3c: the configured address has not answered, so ask for the
   * frequency (cmd 03, a read that changes nothing) at each other likely
   * address; the radio answers only to its own, from its own. Returns how many
   * were asked (0 when the radio has already answered, or learning is off).
   */
  huntAddress(addrs) {
    if (!this._learnAddress || this._heardFromRadio) return 0;
    const seen = new Set();
    const list = (addrs || []).map(Number).filter((a) => Number.isInteger(a) && a > 0x00 && a < 0xE0 && a !== this._radioAddr && !seen.has(a) && seen.add(a));
    for (const a of list) {
      const f = this._buildFrame(0x03);
      f[2] = a;
      this._write(f);
    }
    return list.length;
  }

  // --- Set-mode items (cmd 0x1A sub 0x05) ---
  //
  // The radio's menu, addressed by a 4-digit item number written as two BCD
  // bytes: IC-7760 "0130" (DATA1 MOD) goes out as 01 30, IC-7610 "0092" as
  // 00 92. The item numbers are per-model — the same number is an unrelated
  // menu item on another radio, which is why main.js keys them by model
  // (ICOM_NETWORK_DATA_MOD_SPECS) and never guesses. Used to switch the DATA
  // MOD input to LAN for RS-BA1 TX audio and put it back on disconnect.

  _settingIdBytes(settingId) {
    const n = Number(settingId) & 0xFFFF;
    return [(n >> 8) & 0xFF, n & 0xFF];
  }

  /** Read a set-mode item; the reply arrives as a 'data-mod' event. */
  getDataMod(settingId) {
    this._sendCmd(0x1A, 0x05, this._settingIdBytes(settingId));
  }

  /** Write a set-mode item (single-byte value, e.g. DATA MOD source). */
  setDataMod(settingId, value) {
    const v = Number(value);
    if (!Number.isInteger(v) || v < 0 || v > 0xFF) return false;
    this._sendCmd(0x1A, 0x05, [...this._settingIdBytes(settingId), v]);
    return true;
  }

  // --- BCD encoding ---

  /** Encode frequency as 5-byte BCD (10 digits, little-endian pairs) */
  _encodeFreqBCD(hz) {
    const digits = String(hz).padStart(10, '0');
    const bytes = [];
    for (let i = 8; i >= 0; i -= 2) {
      bytes.push(parseInt(digits[i], 10) | (parseInt(digits[i + 1], 10) << 4));
    }
    // Wait, CI-V freq is sent least-significant byte first
    // Hz = 14074000 -> "0014074000" -> bytes [00,40,07,14,00] (LSB first)
    const bcd = [];
    for (let i = 8; i >= 0; i -= 2) {
      const hi = parseInt(digits[i], 10);
      const lo = parseInt(digits[i + 1], 10);
      bcd.push((hi << 4) | lo);
    }
    return bcd;
  }

  /** Decode 5-byte BCD frequency to Hz */
  _decodeFreqBCD(bytes) {
    let digits = '';
    for (let i = bytes.length - 1; i >= 0; i--) {
      digits += ((bytes[i] >> 4) & 0x0F).toString();
      digits += (bytes[i] & 0x0F).toString();
    }
    return parseInt(digits, 10);
  }

  /** Encode a 0-255 value as 4-digit BCD (2 bytes) for level commands */
  _encodeLevelBCD(val) {
    const clamped = Math.max(0, Math.min(255, Math.round(val)));
    const s = String(clamped).padStart(4, '0');
    return [
      (parseInt(s[0], 10) << 4) | parseInt(s[1], 10),
      (parseInt(s[2], 10) << 4) | parseInt(s[3], 10),
    ];
  }

  // --- Command generation ---

  setFrequency(hz) {
    // Every freq write goes through here — log so we can see ANY caller,
    // including ones that bypass main.js's tuneRadio path (auto-SSTV,
    // apply-vfo-profile, PTT mode-change re-anchor, ext-ATU). W8IJW
    // 2026-05-24: rig snaps back to initial freq after wheel spin; the
    // user's verbose log shows only the upward wheel tunes — the snap-back
    // tune (if it's from POTACAT) must be coming from a path that doesn't
    // log. This makes it visible.
    this.emit('log', `setFrequency ${hz} Hz`);
    this._sendCmd(0x05, null, this._encodeFreqBCD(hz));
    if (this._model.mainSubBands) this._freqSet = { hz, at: Date.now(), swapped: false };
  }

  /**
   * A radio with a MAIN and a SUB receiver on different bands (IC-9700)
   * refuses to put MAIN on the band SUB is using: a band click NAKs and
   * nothing moves, while turning the radio's own dial still updates POTACAT
   * (KG5EIU, 2026-10-22). A NAK right after a frequency set on such a radio
   * swaps MAIN and SUB (07 B0) and sends the frequency once more, as the
   * radio's own band key does. Returns true when the NAK was handled here.
   */
  _retryFreqAfterNak() {
    const f = this._freqSet;
    this._freqSet = null;
    if (!f || f.swapped || Date.now() - f.at > 600) return false;
    this.emit('log', `the radio refused ${(f.hz / 1e6).toFixed(6)} MHz — the SUB receiver is on that band; swapping MAIN and SUB and sending it again`);
    this._sendCmd(0x07, 0xB0);
    setTimeout(() => {
      this._sendCmd(0x05, null, this._encodeFreqBCD(f.hz));
      this._freqSet = { hz: f.hz, at: Date.now(), swapped: true };
    }, 150);
    return true;
  }

  getFrequency() {
    this._sendCmd(0x03);
  }

  /** The filter byte to send with a mode: that mode's own last-reported
   *  FIL (data and non-data memories are separate), else the current one. */
  _filterFor(modeByte, dataOn) {
    const want = this._filterByMode[`${modeByte}:${dataOn ? 1 : 0}`];
    if (want) return want;
    const other = this._filterByMode[`${modeByte}:${dataOn ? 0 : 1}`];
    return other || this._lastFilterByte;
  }

  _rememberFilter(modeByte, dataOn, f) {
    if (modeByte == null || !(f >= 0x01 && f <= 0x03)) return;
    this._filterByMode[`${modeByte}:${dataOn ? 1 : 0}`] = f;
  }

  setMode(modeName, freqHz) {
    let resolved = this.resolveMode(modeName, freqHz);
    if (!resolved) return null;
    // The CW sideband (lib/cw-sideband.js): 03 = CW, 07 = CW-R. Automatic
    // keeps a radio the operator put in CW-R there, as on the Yaesu, Kenwood
    // and Hamlib paths; Always CW / Always CW-R (#753) send that one.
    if ((resolved.civMode === 0x03 || resolved.civMode === 0x07) && !resolved.dataMode && CwSideband.isCw(modeName)) {
      const b = CwSideband.wireReverse(modeName, this._lastModeByte === 0x07) ? 0x07 : 0x03;
      if (b !== resolved.civMode) resolved = { ...resolved, civMode: b };
    }

    // Set mode (cmd 0x06) — 2-byte form [mode, filter]. Older Icoms
    // (IC-7100, IC-7200, IC-9100, IC-706MKIIG) silently drop the 1-byte
    // form, so we always send the filter byte: the TARGET mode's own
    // last-reported filter (per-mode memory above), falling back to the
    // current one for a mode the rig has never reported. First-poll default
    // is FIL1 (most common voice filter). K6RBJ IC-7100 2026-05-25.
    const dataOn = !!resolved.dataMode;
    const fil = this._filterFor(resolved.civMode, dataOn);
    this._sendCmd(0x06, null, [resolved.civMode, fil]);

    // DATA mode (cmd 0x1A sub 0x06) — ALWAYS the two-byte [data, filter]
    // form the reference guides give: OFF is `00 00` ("when 00 is set, also
    // set 00 to the filter"), ON is the D-number the radio last reported
    // (DATA1 until it has reported one) with that mode's own filter. The
    // one-byte form happened to work on the IC-7300/7100 and did two wrong
    // things on the IC-7610: `01` alone was not taken as a DATA set, and
    // `00` alone reset the filter to FIL1 on every tune (WF4I #96/#97).
    if (dataOn) {
      this._sendCmd(0x1A, this._dataModeSub, [this._dataByte || 0x01, fil]);
    } else {
      this._sendCmd(0x1A, this._dataModeSub, [0x00, 0x00]);
    }

    // Verify. Cmd 06 turns DATA off on an Icom, so when the second frame is
    // lost the radio is left in plain USB with no error anywhere: a spot click
    // that "sometimes stays in USB, fine after clicking it two or three
    // times" (IK4IDF IC-7300, 2026-10-21; another program on the same CAT
    // port, Logger32, is the usual frame-dropper). Read DATA back shortly
    // after; a mismatch re-sends it (_checkDataWant).
    this._dataWant = { on: dataOn, data: dataOn ? (this._dataByte || 0x01) : 0x00, fil: dataOn ? fil : 0x00, at: Date.now(), retries: 0 };
    this._scheduleDataVerify();
    // POTACAT's own mode set turned DATA on (with its number) or off: the cue
    // for DATA MOD to USB for the data session (lib/icom-usb-data-mod.js, sweep 1a).
    this.emit('data-set', { on: dataOn, data: dataOn ? (this._dataByte || 0x01) : 0 });

    return resolved;
  }

  _scheduleDataVerify() {
    if (this._dataModeUnsupported) return;
    if (this._dataVerifyTimer) clearTimeout(this._dataVerifyTimer);
    this._dataVerifyTimer = setTimeout(() => {
      this._dataVerifyTimer = null;
      if (this._dataWant) this.getDataMode();
    }, 450);
    if (this._dataVerifyTimer.unref) this._dataVerifyTimer.unref();
  }

  // A DATA state just arrived (a read reply, or the radio's own transceive
  // broadcast): if a recent mode set asked for the other state, re-send it,
  // twice at most, and say so once.
  _checkDataWant() {
    const w = this._dataWant;
    if (!w) return;
    if (Date.now() - w.at > 6000) { this._dataWant = null; return; }
    if (this._dataOn === w.on) {
      if (w.retries > 0) this.emit('log', `DATA mode ${w.on ? 'on' : 'off'} confirmed after ${w.retries} re-send${w.retries > 1 ? 's' : ''}`);
      this._dataWant = null;
      return;
    }
    if (w.retries >= 2) {
      this.emit('log', `The radio stayed in DATA ${this._dataOn ? 'on' : 'off'} after ${w.retries} re-sends of DATA ${w.on ? 'on' : 'off'}. Another program sending CI-V on the same port (Logger32, a rotor program) is the usual cause.`);
      this._dataWant = null;
      return;
    }
    w.retries++;
    if (w.retries === 1) {
      this.emit('log', `The radio reports DATA ${this._dataOn ? 'on' : 'off'} right after POTACAT set DATA ${w.on ? 'on' : 'off'}: the DATA frame was lost (another program on this CAT port, or a busy radio). Re-sending it.`);
    }
    this._sendCmd(0x1A, this._dataModeSub, [w.data, w.fil]);
    this._scheduleDataVerify();
  }

  /**
   * Read the DATA mode state ([data, filter] reply). Polled by the
   * controller on the slow cycle so a D-number the operator picks on the
   * radio (USB-D2) is the one POTACAT re-selects, and so a later mode set
   * echoes the right filter. A radio without the command NAKs; after three
   * NAKs with no reply ever seen the query latches off for the connection.
   */
  getDataMode() {
    if (this._dataModeUnsupported) return;
    this._dataPollPending = true;
    this._sendCmd(0x1A, this._dataModeSub);
  }

  /** Ask the radio for its DATA flag now (the SSB-over-DATA key-down's confirm). */
  askDataState() { this.getDataMode(); }

  /** Last reported DATA state: { on, data } or null if never read. */
  get dataModeState() {
    if (!this._dataModeSeen) return null;
    return { on: !!this._dataOn, data: this._dataOn ? this._dataByte : 0 };
  }

  getMode() {
    this._sendCmd(0x04);
  }

  resolveMode(modeName, freqHz) {
    let m = (modeName || '').toUpperCase();
    if (m === 'SSB') m = ssbSideband(freqHz);
    // CWU / CWR (lib/cw-sideband.js): CW, or CW-R (07) for the reverse.
    if (m !== 'CW' && CwSideband.isCw(m)) return CwSideband.wireReverse(m, false) ? { civMode: 0x07 } : (this._modes.CW || CIV_MODES.CW);
    return this._modes[m] || CIV_MODES[m] || null;
  }

  /** In CW-R now? null until the radio has reported a mode. */
  cwReverseNow() {
    return this._lastModeByte == null ? null : this._lastModeByte === 0x07;
  }

  setTransmit(on) {
    // PTT goes ahead of any polls waiting behind a slow reply.
    const frame = this._buildFrame(0x1C, 0x00, [on ? 0x01 : 0x00]);
    if (this._pacer) this._pacer.send(frame, { urgent: true });
    else this._write(frame);
  }

  setNb(on) {
    this._sendCmd(0x16, 0x22, [on ? 0x01 : 0x00]);
  }

  getNb() {
    this._sendCmd(0x16, 0x22);
  }

  getPower() {
    this._sendCmd(0x14, 0x0A);
  }

  getSmeter() {
    this._sendCmd(0x15, 0x02); // S-meter level
    this._meterDiagLog(this._meterDiag.request('smeter', 'S-meter (15 02)', () => this._frameHex(0x15, 0x02)));
  }

  getSwr() {
    this._sendCmd(0x15, 0x12); // SWR meter
  }

  getAlc() {
    this._sendCmd(0x15, 0x13); // ALC meter — only meaningful during TX
    this._meterDiagLog(this._meterDiag.request('alc', 'ALC (15 13)', () => this._frameHex(0x15, 0x13)));
  }

  /**
   * Measured forward power — 15 11, the RF power meter (TX only; the
   * controller asks while transmitting). No CI-V rig read it before, so an
   * Icom on USB had no wattmeter and Station Setup's test transmit always
   * ended "cannot measure power" (irishobo, IC-7200, #102). Same latch as
   * the DATA-mode probe: three NAKs with no reply ever = not asked again.
   */
  getPowerMeter() {
    if (this._poUnsupported) return;
    this._poPending = true;
    this._sendCmd(0x15, 0x11);
  }

  /**
   * The DC supply voltage as the radio's Vd meter reads it (15 15, #763). Asked
   * only of a model whose manual prints the meter's scale (civVdCal); false =
   * nothing was asked. Three refusals with no reply ever = not asked again.
   */
  getSupplyVoltage() {
    if (this._vdNaks >= 3 || !supplyVoltageCal(this._model, this._radioAddr)) return false;
    this._vdPending = Date.now();
    this._sendCmd(0x15, 0x15);
    return true;
  }

  _onSupplyVoltage(payload) {
    this._vdPending = 0;
    this._vdSeen = true;
    // null = the meter is at rest or outside the manual's scale: no voltage.
    this.emit('supplyVoltage', SupplyVoltage.icomVolts(this._decodeLevelBCD(payload.slice(1)), supplyVoltageCal(this._model, this._radioAddr)));
  }

  /** A NAK while a meter this radio has never answered is outstanding is its
   *  "no such command": counted, and after three that meter is not asked again. */
  _meterRefused() {
    if (this._poPending && !this._poSeen) {
      this._poPending = false;
      if (++this._poNaks >= 3) {
        this._poUnsupported = true;
        this.emit('log', 'power meter (15 11) not supported by this radio — no forward power reading');
      }
      return true;
    }
    if (this._vdPending && !this._vdSeen && Date.now() - this._vdPending < 1500) {
      this._vdPending = 0;
      if (++this._vdNaks >= 3) this.emit('log', 'supply voltage (15 15) not supported by this radio — no voltage shown');
      return true;
    }
    return false;
  }

  /** Read the rig's actual PTT state (0x1C 0x00 with no data = query). The
   *  poll loop needs this to see MIC/footswitch keying: without it,
   *  _transmitting only tracked POTACAT-initiated TX, so voice operators
   *  never got SWR/ALC polling or a TX indicator (N2FSM, IC-7300). */
  getPtt() {
    this._sendCmd(0x1C, 0x00);
  }

  setRfGain(pct) {
    // CI-V level 0x14 sub 0x02, value 0000-0255 as BCD
    const scaled = Math.round(pct * 2.55);
    this._sendCmd(0x14, 0x02, this._encodeLevelBCD(scaled));
  }

  setSquelch(pct) {
    // CI-V level 0x14 sub 0x03 (squelch), value 0000-0255 as BCD
    const scaled = Math.max(0, Math.min(255, Math.round((Number(pct) || 0) * 2.55)));
    this._sendCmd(0x14, 0x03, this._encodeLevelBCD(scaled));
  }

  setTxPower(watts) {
    // Map watts to 0-255 range for CI-V level command
    const scaled = Math.round((watts / this._maxPower) * 255);
    this._sendCmd(0x14, 0x0A, this._encodeLevelBCD(scaled));
  }

  /**
   * IF passband width via CI-V 0x1A 0x03 (IC-7300 / 7610 / 705 / 9700 /
   * 7100-class). This was a hard no-op for years — the old comment blamed
   * cmd 0x06 (which indeed only picks FIL1/2/3 presets), but modern Icoms
   * expose the actual width behind 0x1A 0x03 as a MODE-DEPENDENT TABLE
   * INDEX, not Hz:
   *   SSB/CW:  idx 0-9  = 50-500 Hz in 50 Hz steps,
   *            idx 10-40 = 600-3600 Hz in 100 Hz steps
   *   RTTY:    same table, capped at idx 31 (2700 Hz)
   *   AM:      idx 0-49 = 200-10000 Hz in 200 Hz steps
   * FM has no adjustable width — skipped. Radios without 0x1A 0x03 answer
   * FA (NAK), which surfaces through the existing NAK error path — that
   * refusal IS the "not supported on this rig" feedback. (LZ3AW item 7:
   * "on SSB it doesn't work at all" — it never worked on ANY mode here.)
   */
  setFilterWidth(hz) {
    const w = Math.round(Number(hz) || 0);
    if (w <= 0) return;
    const mode = (this._lastMode || '').toUpperCase();
    if (mode === 'FM' || mode === 'WFM') return; // fixed passband
    let idx;
    if (mode === 'AM') {
      idx = Math.max(0, Math.min(49, Math.round(w / 200) - 1));
    } else {
      idx = w <= 500
        ? Math.max(0, Math.round(w / 50) - 1)
        : 9 + Math.round((w - 500) / 100);
      const cap = mode === 'RTTY' || mode === 'RTTY-R' ? 31 : 40;
      idx = Math.max(0, Math.min(cap, idx));
    }
    // Index rides as one BCD byte (e.g. idx 28 -> 0x28).
    const bcd = ((Math.floor(idx / 10) & 0x0f) << 4) | (idx % 10);
    this._sendCmd(0x1A, 0x03, [bcd]);
  }

  /**
   * Read the IF filter width back: 1A 03 with no data ("Sets or reads the IF
   * filter width", IC-7300MK2 CI-V Reference Guide p.6; steps p.19, the same
   * table setFilterWidth uses). The answer is 'passband' in Hz, so every
   * display shows the radio's real width, also after a mode change or a turn
   * of the radio's own FILTER control. FM has no width to read. A radio that
   * NAKs it three times is not asked again this connection.
   */
  getFilter() {
    if (this._filterUnsupported) return;
    const mode = (this._lastMode || '').toUpperCase();
    if (mode === 'FM' || mode === 'WFM') return;
    this._filterPending = true;
    this._sendCmd(0x1A, 0x03);
  }

  _scheduleFilterRead() {
    if (this._filterUnsupported) return;
    if (this._filterReadTimer) clearTimeout(this._filterReadTimer);
    this._filterReadTimer = setTimeout(() => { this._filterReadTimer = null; this.getFilter(); }, 250);
    if (this._filterReadTimer.unref) this._filterReadTimer.unref();
  }

  /** A 1A 03 index for the current mode -> Hz (the setFilterWidth table backwards). */
  _filterIdxToHz(idx) {
    if (!(idx >= 0)) return 0;
    const mode = (this._lastMode || '').toUpperCase();
    if (mode === 'AM') return idx <= 49 ? (idx + 1) * 200 : 0;
    if (idx <= 9) return (idx + 1) * 50;
    return idx <= 40 ? 500 + (idx - 9) * 100 : 0;
  }

  // --- VFO A/B, split and the other VFO's frequency (WC5T IC-7300, 2026-10-31) ---
  // An Icom has no "which VFO is selected" query: 07 is set-only. So the VFO
  // letter is reported from the radio's ACK of our own 07 command (the
  // phone's label follows the radio's answer, not the tap), and a front-panel
  // A/B press is invisible to us — that is the radio's limit, not a bug.
  // Split IS readable (0F) and so is the unselected VFO's frequency (25 01,
  // IC-7300 firmware 1.30+; older firmware NAKs it and the poll latches off).

  setVfo(vfo) {
    // CI-V cmd 0x07 sub 0x00=A, 0x01=B
    const b = (vfo || 'A').toUpperCase() === 'B';
    this._vfoPending = { vfo: b ? 'B' : 'A', at: Date.now() };
    this._sendCmd(0x07, null, [b ? 0x01 : 0x00]);
  }

  swapVfo() {
    this._vfoPending = { vfo: this._vfo === 'B' ? 'A' : 'B', at: Date.now() };
    this._sendCmd(0x07, 0xB0); // exchange VFO
  }

  setSplit(on) {
    this._sendCmd(0x0F, null, [on ? 0x01 : 0x00]);
  }

  /**
   * Poll split (0F) every cycle, and while split is on the unselected VFO's
   * frequency (25 01) — the TX side the dual display shows. The controller
   * calls this on every poll cycle, like the Kenwood IF; readback.
   */
  getVfoSplit() {
    if (!this._splitUnsupported) { this._splitPending = true; this._sendCmd(0x0F); }
    if (this._splitOn && !this._otherUnsupported) { this._otherPending = true; this._sendCmd(0x25, 0x01); }
  }

  /** Can setFrequencyOther() reach the radio? False once the firmware has NAKed 25 (#689). */
  canSetFrequencyOther() {
    return !this._otherUnsupported;
  }

  /**
   * Set the OTHER (unselected) VFO's frequency without touching the dial:
   * 25 01 <freq>. False when this radio's firmware has already NAKed 25.
   */
  setFrequencyOther(hz) {
    if (this._otherUnsupported) {
      this.emit('log', 'this radio does not answer the other-VFO command (25) — the TX frequency cannot be set from here');
      return false;
    }
    this.emit('log', `setFrequencyOther ${hz} Hz (25 01)`);
    this._otherPending = true;   // a NAK here counts toward the firmware latch too
    this._sendCmd(0x25, 0x01, this._encodeFreqBCD(hz));
    return true;
  }

  /**
   * Split up (#1169, KJ4M IC-7300): in split an Icom transmits on the
   * unselected VFO in that VFO's own mode, so with B left in USB a CW key-down
   * gave sidetone and no RF. Copy the selected VFO's mode byte (CW and CW-R
   * kept apart), DATA state and filter to the unselected VFO: 26 01 <mode>
   * <data> <filter> (IC-7300MK2 CI-V reference p. 23; the transceive parser
   * below already reads 26 00 as [vfo, mode, data, filter]). With
   * opts.save, the unselected VFO's own mode is read first (26 01) so
   * restoreModeOther() can put it back. False = nothing sent.
   */
  copyModeToOther(opts) {
    if (this._modeOtherUnsupported) return false;
    const mode = this._lastModeByte;
    if (mode == null) { this.emit('log', 'the TX VFO mode was not set: no mode from the radio yet'); return false; }
    const dataOn = !!this._dataOn;
    const data = dataOn ? (this._dataByte || 0x01) : 0x00;
    const fil = this._filterFor(mode, dataOn);
    if (opts && opts.save) {
      this._modeOtherSaved = null;
      this._modeOtherReadWanted = true;
      this._modeOtherPending = Date.now();
      this._sendCmd(0x26, 0x01);
    }
    this.emit('log', `TX VFO mode set to the receive VFO's (26 01 ${[mode, data, fil].map(b => b.toString(16).padStart(2, '0')).join(' ')})`);
    this._modeOtherPending = Date.now();
    this._sendCmd(0x26, 0x01, [mode, data, fil]);
    return true;
  }

  /** Put the TX VFO's own mode back (Split off), when it was read before the copy. False = nothing to put back. */
  restoreModeOther() {
    const s = this._modeOtherSaved;
    this._modeOtherSaved = null;
    this._modeOtherReadWanted = false;
    if (!s || this._modeOtherUnsupported) return false;
    this.emit('log', `TX VFO mode put back (26 01 ${[s.mode, s.data, s.filter].map(b => b.toString(16).padStart(2, '0')).join(' ')})`);
    this._modeOtherPending = Date.now();
    this._sendCmd(0x26, 0x01, [s.mode, s.data, s.filter]);
    return true;
  }

  /**
   * Power on/off (CI-V 18 01 / 18 00). A radio in Standby (the IC-7610's
   * "Power OFF Setting = Standby/Shutdown") only wakes when the power-on
   * frame is preceded by a run of FE bytes long enough to wake its CI-V
   * receiver — Icom's CI-V reference: 150 at 115200 bps, 75 at 57600, 50 at
   * 38400, 25 at 19200, 13 at 9600, 7 at 4800. The bare frame was ignored,
   * so remote power-on never worked (IC-7610 owner, 2026-09-27). Extra FEs
   * are harmless, so an unknown rate gets the longest run.
   * @param {boolean} on
   * @param {{ baudRate?: number }} [opts]
   */
  setPowerState(on, opts) {
    const frame = this._buildFrame(0x18, null, [on ? 0x01 : 0x00]);
    if (!on) { this._write(frame); return; }
    const count = civWakeupPreambleCount(opts && opts.baudRate);
    // A radio that is off answers nothing: the wake-up goes straight out,
    // never behind (or ahead of) a queue waiting for replies.
    if (this._pacer) this._pacer.reset();
    this._writeRaw(Buffer.concat([Buffer.alloc(count, 0xFE), frame]));
  }

  // null = the codec sends the tune frame itself (startTune: 1C 01 02).
  // The old [{cmd:null, civCmd}] sequence was truthy, so RigController took
  // its text-sequence branch, skipped the null cmd and never called
  // startTune: Tune sent NOTHING on every Icom (USB, CI-V TCP, Icom Network)
  // since the codec refactor. Nothing ever read civCmd.
  getAtuStartSequence() {
    return null;
  }

  getAtuStopCmd() {
    return null; // Will be handled as CI-V frame by controller
  }

  /** Inline-tuner ENABLE/DISABLE (1C 01 01/00) — distinct from the one-shot
   *  tune cycle below. The ECHOCAT ATU toggle used to map on->startTune
   *  (a tune CYCLE) and off->tuner-disable, so "on" never actually enabled
   *  the tuner: "turns off but won't turn back on" (KI4NHS/N4RDX 2026-08-25,
   *  the serial twin of the #82 rigctld enable-vs-one-shot lesson). */
  setAtuEnabled(on) {
    this._sendCmd(0x1C, 0x01, [on ? 0x01 : 0x00]);
  }

  startTune() {
    this._sendCmd(0x1C, 0x01, [0x02]); // ATU tune
  }

  stopTune() {
    this._sendCmd(0x1C, 0x01, [0x00]); // ATU off
  }

  sendCwText(text) {
    const clean = text.toUpperCase().replace(/[^A-Z0-9 /?.=,\-]/g, '');
    const chunk = this._model.cw?.textChunk || 30;
    let frames = 0;
    this._cwTextSent = true;
    for (let i = 0; i < clean.length; i += chunk) {
      const part = clean.substring(i, i + chunk);
      const frame = this._buildFrame(0x17, null, Array.from(Buffer.from(part, 'ascii')));
      const hex = Array.from(frame).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
      this.emit('log', `CW 0x17 frame #${++frames} (${part.length} chars "${part}"): ${hex}`);
      this._write(frame);
    }
    this.emit('log', `CW sendCwText complete — ${frames} frame(s) written for ${clean.length} chars`);
  }

  /**
   * Stop a CW message the radio is sending: 17 FF, which goes before the
   * caller's PTT off (1C 00 00 does not end a message). "FF stops sending CW
   * messages" is in the CI-V tables for the IC-7100, IC-7300, IC-7300MK2,
   * IC-7610 and IC-9700. Only once this link has sent CW text, so a radio
   * without command 17 never sees it. Returns whether it was sent.
   */
  stopCwPlayback() {
    if (!this._cwTextSent) return false;
    const frame = this._buildFrame(0x17, null, [0xFF]);
    this.emit('log', `CW stop: ${this._frameHex(0x17, null, [0xFF])}`);
    this._cwStopPending = Date.now();
    if (this._pacer) {
      this._pacer.drop((b) => b[4] === 0x17); // text not on the wire yet must not follow the stop
      this._pacer.send(frame, { urgent: true });
    } else this._write(frame);
    return true;
  }

  setCwSpeed(wpm) {
    // Map WPM 6-48 to CI-V level 0-255
    const scaled = Math.round(((wpm - 6) / 42) * 255);
    this._sendCmd(0x14, 0x0C, this._encodeLevelBCD(scaled));
  }

  // --- Extended controls ---

  setNbLevel(pct) {
    // CI-V: NB level is cmd 0x14 sub 0x12. Pre-Phase-2 this took a 0-10
    // range (off the FT-891 NB slider) and the /10 conversion was the
    // only call site. The Phase-2 rig popover uses 0-100% across all
    // rigs, so accept 0-100 and scale to the CI-V 0-255 BCD payload.
    const v = Math.max(0, Math.min(100, Math.round(pct)));
    const scaled = Math.round((v / 100) * 255);
    this._sendCmd(0x14, 0x12, this._encodeLevelBCD(scaled));
  }

  setNrLevel(pct) {
    // CI-V: NR level is cmd 0x14 sub 0x06.
    const v = Math.max(0, Math.min(100, Math.round(pct)));
    const scaled = Math.round((v / 100) * 255);
    this._sendCmd(0x14, 0x06, this._encodeLevelBCD(scaled));
  }

  setVoxLevel(pct) {
    // CI-V: VOX gain is cmd 0x14 sub 0x16.
    const v = Math.max(0, Math.min(100, Math.round(pct)));
    const scaled = Math.round((v / 100) * 255);
    this._sendCmd(0x14, 0x16, this._encodeLevelBCD(scaled));
  }

  setMonitor(on) {
    // CI-V: Monitor (sidetone-style TX self-monitor) cmd 0x16 sub 0x45.
    this._sendCmd(0x16, 0x45, [on ? 0x01 : 0x00]);
  }

  setMonLevel(pct) {
    // CI-V: Monitor level cmd 0x14 sub 0x15.
    const v = Math.max(0, Math.min(100, Math.round(pct)));
    const scaled = Math.round((v / 100) * 255);
    this._sendCmd(0x14, 0x15, this._encodeLevelBCD(scaled));
  }

  setRit(on) {
    // CI-V: RIT toggle cmd 0x21 sub 0x00.
    this._sendCmd(0x21, 0x00, [on ? 0x01 : 0x00]);
  }

  setAfGain(pct) {
    // CI-V: AF gain is cmd 0x14 sub 0x01
    const scaled = Math.round(pct * 2.55);
    this._sendCmd(0x14, 0x01, this._encodeLevelBCD(scaled));
  }

  /**
   * Preamp — CI-V cmd 0x16 sub 0x02. Rigs with two stages take 01/02
   * (P.AMP1/P.AMP2); `level` is a ladder step when the model declares
   * preampSteps, else the legacy boolean.
   */
  setPreamp(level) {
    const steps = normalizeSteps(this._model && this._model.preampSteps);
    const v = steps.length ? resolveStep(level, steps) : (level ? 0x01 : 0x00);
    this._sendCmd(0x16, 0x02, [v]);
  }

  /**
   * Attenuator — CI-V cmd 0x11, whose payload byte IS the attenuation in
   * BCD dB (0x00 off, 0x06/0x12/0x18/0x20 …). A model may declare attSteps
   * in dB; otherwise the single-stage default applies. Most modern Icoms
   * use 0x20 = 20 dB; the IC-706 MkII and contemporaries use 0x14 for a
   * different receiver stage (`attOnByte` override).
   */
  setAttenuator(level) {
    const steps = normalizeSteps(this._model && this._model.attSteps);
    if (steps.length) {
      const db = resolveStep(level, steps);
      // dB -> BCD byte: 12 dB is 0x12, not 0x0C.
      const byte = db === 0 ? 0x00 : (Math.floor(db / 10) << 4) | (db % 10);
      this._sendCmd(0x11, null, [byte]);
      return;
    }
    const onByte = (this._model && this._model.attOnByte) || 0x20;
    this._sendCmd(0x11, null, [level ? onByte : 0x00]);
  }

  setNoiseReduction(on) {
    this._sendCmd(0x16, 0x40, [on ? 0x01 : 0x00]);
  }

  setAutoNotch(on) {
    this._sendCmd(0x16, 0x41, [on ? 0x01 : 0x00]);
  }

  setCompressor(on) {
    this._sendCmd(0x16, 0x44, [on ? 0x01 : 0x00]);
  }

  setVox(on) {
    // CI-V: VOX cmd 0x16 sub 0x46. Same shape as the rest of the 0x16
    // function family used by IC-706MkII through IC-7300/MkII.
    this._sendCmd(0x16, 0x46, [on ? 0x01 : 0x00]);
  }

  /**
   * Set AGC speed. Modern Icoms (IC-7300, MK II, 7610, 9700) accept
   * 0x01=Fast / 0x02=Mid / 0x03=Slow. Older single-step Icoms
   * (IC-706MkII/MkIIG/7100/7200/9100) accept Fast/Slow only — the codec
   * sends what the caller asked for and leaves rejection of unknown
   * values to the rig. We deliberately don't send 0x00 (Off) — Icoms
   * don't support an explicit AGC-off via this sub-command.
   * @param {string} mode — 'fast'|'med'|'slow'
   */
  setAgc(mode) {
    const map = { fast: 0x01, med: 0x02, slow: 0x03 };
    const byte = map[(mode || '').toLowerCase()];
    if (byte == null) return;
    this._sendCmd(0x16, 0x12, [byte]);
  }

  vfoCopyAB() {
    // CI-V: VFO equalize A=B cmd 0x07 sub 0xA0
    this._sendCmd(0x07, 0xA0);
  }

  vfoCopyBA() {
    // CI-V: VFO equalize B=A cmd 0x07 sub 0xB1
    this._sendCmd(0x07, 0xB1);
  }

  sendRaw(text) {
    // For CI-V, raw is hex bytes: "FE FE 94 E0 03 FD". An unbroken frame
    // ("fefe94e003fd") counts too — splitting on whitespace made that one
    // enormous parseInt and put a single garbage byte on the wire.
    const bytes = rawCatBytes(text);
    if (bytes && bytes.length > 0) this._write(Buffer.from(bytes));
  }

  // --- Response parsing ---

  onData(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);
    this._parseFrames();
  }

  _parseFrames() {
    while (true) {
      // Find frame start (FE FE)
      const start = this._findPreamble();
      if (start < 0) break;

      // Find frame end (FD)
      const end = this._buf.indexOf(0xFD, start + 2);
      if (end < 0) break; // incomplete frame

      const frame = this._buf.slice(start, end + 1);
      this._buf = this._buf.slice(end + 1);

      // Validate: frame[2]=our addr (or 0x00 broadcast), frame[3]=radio addr
      if (frame.length >= 5) {
        const toAddr = frame[2];
        const fromAddr = frame[3];
        if (toAddr === this._ctrlAddr || toAddr === 0x00) {
          this._noteFromAddr(toAddr, fromAddr);
          // A reply to us frees the line for the next command. Not a
          // transceive broadcast (to 00) nor the scope's own stream (27 00):
          // the radio sends those unasked.
          if (this._pacer && toAddr === this._ctrlAddr && !(frame[4] === 0x27 && frame[5] === 0x00)) this._pacer.replied();
          this._handleFrame(frame);
        }
      }
    }
  }

  _findPreamble() {
    for (let i = 0; i < this._buf.length - 1; i++) {
      if (this._buf[i] === 0xFE && this._buf[i + 1] === 0xFE) return i;
    }
    return -1;
  }

  _handleFrame(frame) {
    const cmd = frame[4];
    const payload = frame.slice(5, frame.length - 1); // everything between cmd and FD

    // ACK/NAK
    if (cmd === 0xFB) {
      this._freqSet = null; this._scopePending = null; this._cwStopPending = 0;
      // The ACK of a VFO command is the only confirmation an Icom gives that
      // the VFO moved (07 is set-only). Within 1.5 s of our command the ACK
      // is almost surely its; a later one is some other setter's.
      const vp = this._vfoPending;
      if (vp && Date.now() - vp.at < 1500) {
        this._vfoPending = null;
        if (vp.vfo !== this._vfo) { this._vfo = vp.vfo; this.emit('vfo', vp.vfo); }
      }
      return;
    }
    if (cmd === 0xFA) {
      // NG to the CW stop (17 FF): a radio without it. Said once, and not
      // read as a refusal of the PTT off behind it, or of a tune.
      if (this._cwStopPending && Date.now() - this._cwStopPending < 1500) {
        this._cwStopPending = 0;
        if (!this._cwStopNgLogged) {
          this._cwStopNgLogged = true;
          this.emit('log', 'CW stop (17 FF) not taken by this radio; PTT off was sent as well');
        }
        return;
      }
      this._meterDiag.refused();
      if (this._freqSet && this._freqSet.swapped) {
        const hz = this._freqSet.hz;
        this._freqSet = null;
        this.emit('log', `the radio refused ${(hz / 1e6).toFixed(6)} MHz even after swapping MAIN and SUB — is that frequency inside a band this radio covers?`);
      } else if (this._freqSet && this._retryFreqAfterNak()) {
        return;
      }
      // A NAK to a scope command we just sent (27 1x): the radio has no such
      // scope setting. Said to the scope code, never logged as a CI-V fault.
      if (this._scopePending && Date.now() - this._scopePending.at < 1500) {
        const sub = this._scopePending.sub;
        this._scopePending = null;
        this.emit('scope-nak', sub);
        return;
      }
      // A NAK while our DATA-mode probe is outstanding, on a radio that has
      // never answered it, is the "no such command" of an older Icom —
      // latch the probe off instead of logging a NAK every slow cycle.
      if (this._meterRefused()) return;
      if (this._filterPending && !this._filterSeen) {
        this._filterPending = false;
        if (++this._filterNaks >= 3) {
          this._filterUnsupported = true;
          this.emit('log', 'IF filter width readback (1A 03) not supported by this radio — the shown width is the one POTACAT last set');
        }
        return;
      }
      if (this._dataPollPending && !this._dataModeSeen) {
        this._dataPollPending = false;
        if (++this._dataModeNaks >= 3) {
          this._dataModeUnsupported = true;
          this.emit('log', 'DATA mode readback (1A 06) not supported by this radio — not polled again this connection');
        }
        return;
      }
      // A NAK to the other-VFO mode read/set (26 01, #1169): an Icom older
      // than command 26. Quiet; latched off after three, nothing to put back.
      if (this._modeOtherPending && !this._modeOtherSeen && Date.now() - this._modeOtherPending < 1500) {
        // The read and the set go out together, so both may be NAKed: the
        // window (not a cleared flag) keeps the second NAK quiet too.
        this._modeOtherReadWanted = false;
        this._modeOtherSaved = null;
        if (++this._modeOtherNaks >= 3) {
          this._modeOtherUnsupported = true;
          this.emit('log', 'other-VFO mode (26 01) not supported by this radio — Split up sets the TX frequency only');
        }
        return;
      }
      // A NAK to the other-VFO read/set (25): firmware older than the command
      // (IC-7300 before 1.30). Latch it off after three, like the DATA probe.
      if (this._otherPending && !this._otherSeen) {
        this._otherPending = false;
        if (++this._otherNaks >= 3) {
          this._otherUnsupported = true;
          this.emit('log', 'other-VFO frequency (25 01) not supported by this radio\'s firmware — the split TX frequency is not shown or set from here (IC-7300: firmware 1.30 or later has it)');
        }
        return;
      }
      if (this._splitPending && !this._splitSeen) {
        this._splitPending = false;
        if (++this._splitNaks >= 3) {
          this._splitUnsupported = true;
          this.emit('log', 'split readback (0F) not supported by this radio — split state is not polled again this connection');
        }
        return;
      }
      if (this._vfoPending && Date.now() - this._vfoPending.at < 1500) {
        this._vfoPending = null;
        this.emit('log', 'the radio refused the VFO command (07) — VFO unchanged');
        return;
      }
      this.emit('error', { message: 'CI-V NAK' });
      return;
    }

    // Replies the drop detector counts (pacingCheck).
    if (this._dropWatch && frame[2] === this._ctrlAddr) {
      if (cmd === 0x03 || (cmd === 0x1A && payload[0] === this._dataModeSub)) this._dropWatch.answered = true;
      else if (cmd === 0x04) this._dropWatch.modeSeen = true;
      else if (cmd === 0x14 && payload[0] === 0x0A) this._dropWatch.powerSeen = true;
    }

    // Frequency response (cmd 0x00 transceive broadcast, or 0x03 poll reply)
    if ((cmd === 0x00 || cmd === 0x03) && payload.length >= 5) {
      const hz = this._decodeFreqBCD(payload.slice(0, 5));
      if (hz > 0) {
        // Diagnostic on change: dump the raw CI-V freq frame source so a phantom
        // / stale readout (K6RBJ IC-7100: display snaps to 40m FT8 7.074 MHz
        // though the rig stays put) can be traced — poll-reply (cmd 0x03) vs
        // transceive (cmd 0x00) vs an unexpected sender. to/from are CI-V
        // addresses (radio civAddr, controller 0xE0).
        if (hz !== this._lastFreqHz) {
          this.emit('log', `CI-V freq frame: cmd=0x${cmd.toString(16).padStart(2, '0')} ` +
            `to=0x${frame[2].toString(16).toUpperCase()} from=0x${frame[3].toString(16).toUpperCase()} ` +
            `-> ${(hz / 1e6).toFixed(6)} MHz`);
        }
        this._lastFreqHz = hz;
        // meta: who answered. The Icom Network test probe reports the
        // address the radio replied FROM, which is the one to configure.
        this.emit('frequency', hz, { cmd, toAddr: frame[2], fromAddr: frame[3] });
      } else if (!this._badFreqLogged) {
        // A freq frame that decodes to nothing is corruption, not silence —
        // and it used to be dropped without a word, so the link looked healthy
        // while the VFO never moved. Once is enough; the poll runs 1/sec.
        this._badFreqLogged = true;
        const hex = Array.from(payload.slice(0, 5)).map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
        this.emit('log', `CI-V frequency frame did not decode (BCD bytes ${hex}) — ` +
          `almost always a CI-V baud mismatch between the radio's menu and Settings > Radio, Edit the rig, Baud Rate.`);
      }
      return;
    }

    // Mode response (cmd 0x01 or 0x04 echo). Response carries [mode, filter];
    // capture the filter byte so setMode can echo it back in the 2-byte form
    // older Icoms require. payload.length >= 2 for full response.
    if ((cmd === 0x01 || cmd === 0x04) && payload.length >= 1) {
      const modeByte = payload[0];
      this._lastModeByte = modeByte;
      if (payload.length >= 2) {
        const f = payload[1];
        if (f >= 0x01 && f <= 0x03) {
          this._lastFilterByte = f;
          this._rememberFilter(modeByte, !!this._dataOn, f);
        }
      }
      const modeName = this._modeParse[modeByte] || CIV_MODE_PARSE[modeByte];
      if (modeName) {
        this._lastMode = modeName;
        this.emit('mode', modeName);
        // A new mode or FIL1/2/3 is a new width: read it at once, not at the next slow poll.
        const fkey = modeByte + ':' + (payload.length >= 2 ? payload[1] : '');
        if (fkey !== this._lastFilterKey) { this._lastFilterKey = fkey; this._scheduleFilterRead(); }
      } else if (modeByte !== this._lastUnknownModeByte) {
        // Answered but unparsed — same silent failure as the Kenwood MD path:
        // an empty mode hides PTT on every client and names no cause. Deduped
        // (this poll runs once a second). See kenwood-codec.js for the full note.
        this._lastUnknownModeByte = modeByte;
        this.emit('log', `unrecognized CI-V mode byte 0x${modeByte.toString(16).padStart(2, '0')} — ` +
          `mode stays unknown, which hides PTT on the phone. This rig may need a ` +
          `modesParse entry in lib/rig-models.js.`);
      }
      return;
    }

    // Split readback (cmd 0x0F): [00 off | 01 on]. Routed to the one split
    // sink in main (sendCatSplit), as the Kenwood IF; readback is.
    if (cmd === 0x0F && payload.length >= 1) {
      this._splitPending = false;
      this._splitSeen = true;
      this._splitNaks = 0;
      const on = payload[0] === 0x01;
      // Split went off without POTACAT's Split off (the radio's own key): the
      // saved TX VFO mode belongs to a session that has ended (#1169).
      if (!on && this._splitOn) { this._modeOtherSaved = null; this._modeOtherReadWanted = false; }
      if (on !== this._splitOn || !this._splitReported) {
        this._splitOn = on;
        this._splitReported = true;
        this.emit('split', on);
      }
      return;
    }

    // Selected / unselected VFO frequency (cmd 0x25): [00 selected | 01
    // unselected, 5 BCD bytes]. The unselected side is the TX frequency while
    // split is on (the dual display); the selected side is already the 03
    // poll's business and is left to it.
    if (cmd === 0x25 && payload.length >= 6) {
      this._otherPending = false;
      this._otherSeen = true;
      this._otherNaks = 0;
      if (payload[0] === 0x01) {
        const hz = this._decodeFreqBCD(payload.slice(1, 6));
        if (hz > 0) this.emit('frequencyOther', hz);
      }
      return;
    }

    // Level responses (cmd 0x14)
    if (cmd === 0x14 && payload.length >= 3) {
      const sub = payload[0];
      const val = this._decodeLevelBCD(payload.slice(1));
      if (sub === 0x0A) {
        // TX power level -> watts
        const watts = wholeOrTenth((val / 255) * this._maxPower, this._model);
        this.emit('power', watts);
      }
      // sub 0x02 = RF gain, sub 0x0C = CW speed — could emit these too
      return;
    }

    // Meter response (cmd 0x15)
    if (cmd === 0x15 && payload.length >= 3) {
      const sub = payload[0];
      if (sub === 0x02) {
        // S-meter level (0-255 BCD)
        const val = this._decodeLevelBCD(payload.slice(1));
        this._meterDiagLog(this._meterDiag.reply('smeter', 'S-meter (15 02)', () => this._hexOf(frame), val));
        this.emit('smeter', val);
      } else if (sub === 0x12) {
        // SWR meter (0-255 BCD). Icom's scale is not the wire's 1 + raw/60:
        // 48 = 1.5, 80 = 2.0, 120 = 3.0, 240 = 6.0 (Hamlib IC7300_SWR_CAL, the
        // same on the 7610/9700/705). Raw on the wire showed a true 1.5 as 1.8
        // and a true 2.0 as 2.3.
        const val = this._decodeLevelBCD(payload.slice(1));
        this.emit('swr', icomSwrToWire(val));
      } else if (sub === 0x11) {
        // RF power meter (0-255 BCD) -> watts. Icom's scale, the same on the
        // IC-7300/7610/9700/705/7200 references and Hamlib's
        // IC7300_RFPOWER_METER_CAL: 0 = 0 %, 143 = 50 %, 213 = 100 % of the
        // rig's rated output. A model may carry its own civPoCal.
        this._poPending = false;
        this._poSeen = true;
        const raw = this._decodeLevelBCD(payload.slice(1));
        const watts = icomPowerToWatts(raw, this._model.civPoCal || ICOM_PO_CAL, this._maxPower);
        if (raw !== this._poLastRawLogged) {
          this._poLastRawLogged = raw;
          if (!this._poLoggedOnce) { this._poLoggedOnce = true; this.emit('log', `power meter raw 15 11=${raw} -> ${watts} W`); }
        }
        this.emit('powerMeter', watts);
      } else if (sub === 0x13) {
        // ALC meter (0-255 BCD)
        const val = this._decodeLevelBCD(payload.slice(1));
        this._meterDiagLog(this._meterDiag.reply('alc', 'ALC (15 13)', () => this._hexOf(frame), val));
        this.emit('alc', val);
      } else if (sub === 0x15) this._onSupplyVoltage(payload);
      return;
    }

    // PTT state response (cmd 0x1C sub 0x00): the rig's ACTUAL key state,
    // including mic/footswitch. rig-controller flips _transmitting on this,
    // which is what turns on SWR/ALC polling and the TX indicator.
    if (cmd === 0x1C && payload.length >= 2 && payload[0] === 0x00) {
      this.emit('ptt', payload[1] === 0x01);
      return;
    }

    // IF filter width reply (cmd 0x1A sub 0x03): [03, index BCD].
    if (cmd === 0x1A && payload.length >= 2 && payload[0] === 0x03) {
      this._filterPending = false;
      this._filterSeen = true;
      const b = payload[1];
      const hz = this._filterIdxToHz(((b >> 4) & 0x0f) * 10 + (b & 0x0f));
      if (hz > 0) this.emit('passband', hz);
      return;
    }

    // DATA mode reply (cmd 0x1A sub 0x06, or the IC-7200's sub 0x04):
    // [sub, data, filter] — data 00 OFF, 01/02/03 DATA1/2/3.
    if (cmd === 0x1A && payload.length >= 2 && payload[0] === this._dataModeSub) {
      const data = payload[1];
      const fil = payload.length >= 3 ? payload[2] : null;
      this._dataPollPending = false;
      this._dataModeSeen = true;
      this._dataReportAt = Date.now(); // the SSB-over-DATA key-down waits for this (main pttModeReport)
      this._dataModeNaks = 0;
      this._dataOn = data >= 0x01 && data <= 0x03;
      if (this._dataOn) this._dataByte = data;
      if (fil != null) {
        this._rememberFilter(this._lastModeByte, this._dataOn, fil);
        if (this._dataOn && fil >= 0x01 && fil <= 0x03) this._lastFilterByte = fil;
      }
      const tag = `${this._dataOn ? 'DATA' + data : 'off'}${fil ? ' FIL' + fil : ''}`;
      if (tag !== this._lastDataLogged) {
        this._lastDataLogged = tag;
        this.emit('log', `rx: DATA mode ${tag}`);
      }
      this.emit('data-mode', { on: this._dataOn, data: this._dataOn ? data : 0, filter: fil });
      this._checkDataWant();
      return;
    }

    // The unselected VFO's mode (26 01 reply, #1169): kept only when Split up
    // asked for it, as the mode to put back on Split off.
    if (cmd === 0x26 && payload.length >= 4 && payload[0] === 0x01) {
      this._modeOtherPending = 0;
      this._modeOtherSeen = true;
      this._modeOtherNaks = 0;
      if (this._modeOtherReadWanted) {
        this._modeOtherReadWanted = false;
        this._modeOtherSaved = { mode: payload[1], data: payload[2], filter: payload[3] };
      }
      return;
    }
    // Transceive broadcast of the selected VFO's mode (cmd 0x26, IC-7300 and
    // later): [vfo, mode, data, filter]. It says DATA on/off as it happens;
    // used here only to confirm (or retry) a recent DATA set, quietly.
    if (cmd === 0x26 && payload.length >= 4 && payload[0] === 0x00) {
      if (this._dataWant) {
        this._dataOn = payload[2] >= 0x01 && payload[2] <= 0x03;
        if (this._dataOn) this._dataByte = payload[2];
        this._checkDataWant();
      }
      return;
    }

    // Set-mode item reply (cmd 0x1A sub 0x05): [05, id hi, id lo, value].
    // A radio that does not know the item NAKs (0xFA) instead, so a missing
    // reply is "not this model", never a value.
    if (cmd === 0x1A && payload.length >= 4 && payload[0] === 0x05) {
      const settingId = (payload[1] << 8) | payload[2];
      this.emit('data-mod', { settingId, value: payload[3] });
      return;
    }

    // Function response (cmd 0x16)
    if (cmd === 0x16 && payload.length >= 2) {
      const sub = payload[0];
      if (sub === 0x22) {
        // NB status
        this.emit('nb', payload[1] === 0x01);
      }
      return;
    }

    // Band scope (cmd 0x27, lib/icom-scope.js). 27 00 is the radio streaming
    // its waveform (11 frames a sweep over USB, one over the network) while
    // its scope and scope output are on; 27 1x answer the scope settings.
    // Handled before the unhandled-frame note: a stream of 27 00 frames would
    // fill its dedupe set and hide a real baud warning.
    if (cmd === 0x27 && payload.length >= 1) {
      if (payload[0] === 0x00) {
        this.emit('scope-data', payload.subarray(1), frame);
      } else {
        this._scopePending = null;
        this.emit('scope-status', payload, frame);
      }
      return;
    }

    // Addressed to us, well-framed, and matched nothing above. Most are benign
    // (commands we don't consume yet), so this is deduped by command byte and
    // capped — but the SHAPE matters: a rig answering the S-meter while its
    // freq and mode frames never land is a CI-V baud mismatch, where enough
    // bytes survive to frame a short meter reply but the longer structured
    // replies arrive corrupt. Before this, every one of those frames vanished
    // without trace and the only visible symptom was an empty mode with a
    // "connected" link (KQ4DX 2026-08-11: IC-7300 at 19200, POTACAT's default
    // for this transport is 115200).
    this._noteUnhandledFrame(cmd, frame);
  }

  _noteUnhandledFrame(cmd, frame) {
    if (!this._unhandledCmds) this._unhandledCmds = new Set();
    if (this._unhandledCmds.has(cmd) || this._unhandledCmds.size >= 8) return;
    this._unhandledCmds.add(cmd);
    const hex = Array.from(frame).map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
    this.emit('log', `unhandled CI-V frame cmd=0x${cmd.toString(16).padStart(2, '0')} (${hex}) — ` +
      `ignored. Harmless on its own; if frequency and mode never appear either, ` +
      `suspect a CI-V baud mismatch between the radio's menu and Settings > Radio, Edit the rig, Baud Rate.`);
  }

  _decodeLevelBCD(bytes) {
    if (bytes.length < 2) return 0;
    const s = '' +
      ((bytes[0] >> 4) & 0x0F) + (bytes[0] & 0x0F) +
      ((bytes[1] >> 4) & 0x0F) + (bytes[1] & 0x0F);
    return parseInt(s, 10);
  }

  /**
   * A scope command, [sub, ...data] from lib/icom-scope.js `write` / `read`.
   * Returns the frame sent (the scope capture records it).
   */
  sendScope(bytes) {
    const [sub, ...data] = bytes;
    this._scopePending = { sub, at: Date.now() };
    const frame = this._buildFrame(0x27, sub, data);
    this._write(frame);
    return frame;
  }

  get lastMode() { return this._lastMode; }
  set lastMode(m) { this._lastMode = m; }

  _hexOf(buf) {
    return Array.from(buf).map(b => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
  }

  _meterDiagLog(line) {
    if (line) this.emit('log', line);
  }

  /** Format a CI-V frame as hex string for display */
  _frameHex(cmd, sub, data) {
    const frame = this._buildFrame(cmd, sub, data);
    return Array.from(frame).map(b => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
  }

  /** Return the resolved command table for the Table tab UI */
  getCommandTable() {
    const a = this._radioAddr.toString(16).toUpperCase().padStart(2, '0');
    return [
      { key: 'getFreq', label: 'Get Frequency', value: this._frameHex(0x03) },
      { key: 'setFreq', label: 'Set Frequency', value: `FE FE ${a} E0 05 {bcd} FD` },
      { key: 'getMode', label: 'Get Mode', value: this._frameHex(0x04) },
      { key: 'setMode', label: 'Set Mode', value: `FE FE ${a} E0 06 {mode} FD` },
      { key: 'setTransmitOn', label: 'PTT On', value: this._frameHex(0x1C, 0x00, [0x01]) },
      { key: 'setTransmitOff', label: 'PTT Off', value: this._frameHex(0x1C, 0x00, [0x00]) },
      { key: 'setNbOn', label: 'NB On', value: this._frameHex(0x16, 0x22, [0x01]) },
      { key: 'setNbOff', label: 'NB Off', value: this._frameHex(0x16, 0x22, [0x00]) },
      { key: 'getNb', label: 'Get NB', value: this._frameHex(0x16, 0x22) },
      { key: 'getSmeter', label: 'S-Meter', value: this._frameHex(0x15, 0x02) },
      { key: 'setRfGain', label: 'RF Gain', value: `FE FE ${a} E0 14 02 {bcd} FD` },
      { key: 'setPower', label: 'TX Power', value: `FE FE ${a} E0 14 0A {bcd} FD` },
      { key: 'getPower', label: 'Get Power', value: this._frameHex(0x14, 0x0A) },
      { key: 'setVfoA', label: 'VFO A', value: this._frameHex(0x07, null, [0x00]) },
      { key: 'setVfoB', label: 'VFO B', value: this._frameHex(0x07, null, [0x01]) },
      { key: 'swapVfo', label: 'VFO Swap', value: this._frameHex(0x07, 0xB0) },
      { key: 'setSplit', label: 'Split On', value: this._frameHex(0x0F, null, [0x01]) },
      { key: 'setPowerOn', label: 'Power On', value: this._frameHex(0x18, null, [0x01]) },
      { key: 'setPowerOff', label: 'Power Off', value: this._frameHex(0x18, null, [0x00]) },
      { key: 'atuTune', label: 'ATU Tune', value: this._frameHex(0x1C, 0x01, [0x02]) },
      { key: 'atuStop', label: 'ATU Stop', value: this._frameHex(0x1C, 0x01, [0x00]) },
      { key: 'setPreampOn', label: 'Preamp On', value: this._frameHex(0x16, 0x02, [0x01]) },
      { key: 'setPreampOff', label: 'Preamp Off', value: this._frameHex(0x16, 0x02, [0x00]) },
      { key: 'setAttenuatorOn', label: 'Atten On', value: this._frameHex(0x11, null, [0x20]) },
      { key: 'setAttenuatorOff', label: 'Atten Off', value: this._frameHex(0x11, null, [0x00]) },
      { key: 'nrOn', label: 'NR On', value: this._frameHex(0x16, 0x40, [0x01]) },
      { key: 'nrOff', label: 'NR Off', value: this._frameHex(0x16, 0x40, [0x00]) },
      { key: 'anfOn', label: 'Auto Notch On', value: this._frameHex(0x16, 0x41, [0x01]) },
      { key: 'anfOff', label: 'Auto Notch Off', value: this._frameHex(0x16, 0x41, [0x00]) },
      { key: 'compOn', label: 'Compressor On', value: this._frameHex(0x16, 0x44, [0x01]) },
      { key: 'compOff', label: 'Compressor Off', value: this._frameHex(0x16, 0x44, [0x00]) },
      { key: 'vfoCopyAB', label: 'VFO Copy A->B', value: this._frameHex(0x07, 0xA0) },
      { key: 'vfoCopyBA', label: 'VFO Copy B->A', value: this._frameHex(0x07, 0xB1) },
    ];
  }
}

/**
 * The CI-V send queue (CivCodec.enablePacing). Pure timing, no CI-V meaning:
 * send(buf) writes now when nothing is in flight, else queues it; replied()
 * or the timeout releases the next. An identical frame already waiting is
 * not queued twice (a radio that has stopped answering must not build a
 * backlog of polls); `urgent` (PTT) goes to the front.
 */
class CivPacer {
  constructor(writeFn, opts = {}) {
    this._writeFn = writeFn;
    this.replyTimeoutMs = opts.replyTimeoutMs || 250;
    this.maxQueue = opts.maxQueue || 64;
    this._queue = [];
    this._inFlight = false;
    this._timer = null;
    this.timeouts = 0;
  }
  get pending() { return this._queue.length; }
  get inFlight() { return this._inFlight; }
  send(buf, { urgent = false } = {}) {
    if (!this._inFlight) { this._fire(buf); return; }
    // A PTT set (1C 00 <on|off>) replaces any PTT set still waiting: only
    // the newest key state may reach the radio. Two urgent frames pushed to
    // the front in turn went out newest-first, so a key-down waiting behind a
    // poll and a release inside the wait went out OFF then ON, leaving the
    // radio keyed (transmit-safety review of CivPacer).
    if (CivPacer.isPttSet(buf)) this._queue = this._queue.filter((q) => !CivPacer.isPttSet(q.buf));
    else if (this._queue.some((q) => q.buf.equals(buf))) return;
    if (this._queue.length >= this.maxQueue) {
      // Make room by dropping the newest ordinary frame, never a PTT set.
      let i = this._queue.length - 1;
      while (i >= 0 && this._queue[i].urgent) i--;
      if (i >= 0) this._queue.splice(i, 1);
    }
    const entry = { buf, urgent: !!urgent };
    if (urgent) {
      // After the last urgent frame already waiting: urgent frames keep
      // their order among themselves and go ahead of the polls.
      let at = 0;
      while (at < this._queue.length && this._queue[at].urgent) at++;
      this._queue.splice(at, 0, entry);
    } else {
      this._queue.push(entry);
    }
  }
  /** A CI-V PTT set: FE FE <to> <from> 1C 00 <00|01> FD (a read has no data byte). */
  static isPttSet(buf) {
    return !!buf && buf.length === 8 && buf[4] === 0x1C && buf[5] === 0x00;
  }
  /** Take waiting frames out of the queue. */
  drop(match) { this._queue = this._queue.filter((q) => !match(q.buf)); }
  replied() {
    if (!this._inFlight) return;
    this._release();
  }
  reset() {
    this._queue = [];
    this._inFlight = false;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
  }
  _fire(buf) {
    this._inFlight = true;
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => { this._timer = null; this.timeouts++; this._release(); }, this.replyTimeoutMs);
    try { this._writeFn(buf); } catch (e) { this._release(); throw e; }
  }
  _release() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    this._inFlight = false;
    const next = this._queue.shift();
    if (next) this._fire(next.buf);
  }
}

module.exports = { CivCodec, CivPacer, civWakeupPreambleCount, icomPowerToWatts };
