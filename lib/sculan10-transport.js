'use strict';
/**
 * Yaesu SCU-LAN10 transport (EXPERIMENTAL, written from the spec; nobody on
 * the team owns a unit). Same contract as the other transports
 * (lib/transport.js, lib/rsba1-transport.js): connect(opts) / write(buf) /
 * disconnect(), events 'connect' 'data' 'close' 'error' 'log', plus
 * 'audio-frame' for RX audio and 'scope-frame' for band-scope frames. RigController and the Yaesu (Kenwood-style)
 * codec attach unchanged: CAT ASCII goes in through write(), replies come out
 * on 'data'.
 *
 * Four UDP sockets, one per channel (CTRL base+0, CAT +1, AUDIO +2, SCOPE +3).
 * Session: (1) five fixed init packets, (2) login, (3) the unit answers with a
 * session id (a wrong user/password gets NO answer), (4)-(5) channel setup,
 * (6) a keepalive on every channel, then keepalives every second. Missing
 * traffic for a few seconds ends the session on both sides; the only way
 * back is the full handshake, which this transport redoes by itself until
 * disconnect().
 *
 * TX audio (voice): startVoiceTx() / pushVoiceChunk(16 kHz mono) /
 * stopVoiceTx(); a pre-rendered buffer (FT8/FT4, Tune): sendTxAudio() /
 * cancelTx(). The same contract as lib/rsba1-transport.js. The format is
 * the one Yaesu's own Remote software sends (see txAudioBody in
 * lib/sculan10-protocol.js), verified on an FT-710 on the air (#227). PTT
 * stays CAT TX1;/TX0;: the stream alone never keys the radio, and a radio
 * keyed when the stream stops sends a silent carrier until TX0; arrives.
 * So a session lost while keyed (RF on the unit's USB cable did that at
 * 100 W, 2026-11-10) reconnects at once and sends TX0; as soon as the next
 * session is up. Every TX0; is UDP, so it goes again at +150 and +500 ms and
 * is read back (TX;) until the radio reports receive; until then the radio
 * counts as possibly keyed. When POTACAT cannot reach the radio to unkey it
 * the transport says so ('unkey-unreachable'), for main to tell the operator.
 *
 * Speaker monitor (opts.muteMonitor): the radio plays its own transmission
 * (SSB monitor) and the CW sidetone on its speaker, at home, while the
 * operator is somewhere else. On a Yaesu both are the monitor, set PER MODE:
 * ML0 on/off and ML1 level (the CW sidetone follows ML1 even with ML0 off).
 * For each mode the radio reports (MD0x;), the transport reads that mode's
 * ML0/ML1 once, keeps them ('monitor-saved', persisted by main so a crash
 * cannot lose them), and writes ML0000;ML1000;. disconnect() puts every saved
 * mode back, paced, and reads each one back (MD0; ML0; ML1;) before it lets
 * the saved values go ('monitor-restored'); a mode that does not read back
 * stays saved for the next connect. Then the mode and dial it found. A rig
 * with saved values and the option off is put back right after connecting.
 * A mode that reads 000/000 after another mode was muted in the same session
 * is never saved: that is the mute itself (a radio whose ML is not per mode).
 * FT-710, DA2PK 2026-11-11.
 *
 * Logging is for testers: every phase with its timing, packet counts and
 * sizes per channel, keepalive misses, reconnects, and the first CAT
 * exchanges. Never the password, never the auth packet.
 */

const EventEmitter = require('events');
const P = require('./sculan10-protocol');

const PORTS = ['ctrl', 'cat', 'audio', 'scope'];
// A buffer (FT8, Tune) is sent this far ahead of real time, so the unit's
// playback buffer never runs dry when the event loop is late by a few ms.
const TX_PACE_LEAD_MS = 60;

/** Linear interpolation: enough for FT8/FT4 and a tune tone (all below 3 kHz). */
function resampleLinear(src, from, to) {
  if (from === to) return Float32Array.from(src);
  const n = Math.max(1, Math.round(src.length * to / from));
  const out = new Float32Array(n);
  const r = from / to;
  for (let i = 0; i < n; i++) {
    const x = i * r;
    const j = Math.floor(x);
    const a = src[Math.min(j, src.length - 1)];
    const b = src[Math.min(j + 1, src.length - 1)];
    out[i] = a + (b - a) * (x - j);
  }
  return out;
}
const CAT_LOG_FIRST = 16;        // CAT lines logged verbatim at the start of a session
const CAT_DEDUPE_MS = 1000;      // the same reply (resp_seq + text) inside this window is a duplicate
// A TX0; goes again at these offsets, then is read back (TX;) every
// UNKEY_CHECK_MS up to UNKEY_CHECKS times until the radio reports receive.
const UNKEY_REPEAT_MS = [150, 500];
const UNKEY_CHECK_MS = 500;
const UNKEY_CHECKS = 6;
const MAY_BE_KEYED = 'POTACAT could not reach the radio to unkey it. It may still be transmitting.';
// Paced monitor restore: a gap between commands, and how long a read-back may take.
const MON_RESTORE_GAP_MS = 120;

class Sculan10Transport extends EventEmitter {
  /**
   * @param {object} [deps] injectable for tests: createSocket(type) -> dgram-like
   *   socket, setTimeout/clearTimeout/setInterval/clearInterval, now()
   */
  constructor(deps = {}) {
    super();
    this._createSocket = deps.createSocket || ((type) => require('dgram').createSocket(type));
    // One DNS lookup per session (IPv4 only: the unit has no IPv6), so a
    // name that does not resolve fails that session once, not per packet.
    this._lookup = deps.lookup || ((host, cb) => require('dns').lookup(host, { family: 4 }, cb));
    // main.js forwards this transport's log lines itself; RigController must
    // not forward them too, or every line prints twice (the RS-BA1 lesson).
    this.routesOwnLog = true;
    this._earlyLosses = 0;
    this._setTimeout = deps.setTimeout || setTimeout;
    this._clearTimeout = deps.clearTimeout || clearTimeout;
    this._setInterval = deps.setInterval || setInterval;
    this._clearInterval = deps.clearInterval || clearInterval;
    this._now = deps.now || Date.now;
    this._connected = false;
    this._wantDisconnect = false;
    this._sockets = null;
    this._timers = new Set();
    this._intervals = new Set();
    this._reconnects = 0;
    this._attempt = 0;
    this._target = null;
    this._session = null;
    this._monSaved = {};
    this._keyed = false;
    this._releaseOnReconnect = false;
    this._unkeyPending = false;   // a TX0; went out and the radio has not reported receive yet
    this._unkey = null;
    this._catWaiters = [];
    this._disconnecting = null;
  }

  get connected() { return this._connected; }
  get isOpen() { return this._connected; }
  get txReady() { return this._connected; }
  get voiceTxActive() { return !!(this._session && this._session.tx && this._session.tx.kind === 'voice'); }
  /** Any TX audio on the wire: voice or a buffer (FT8/FT4, Tune). */
  get txAudioActive() { return !!(this._session && this._session.tx); }
  get sessionId() { return this._session ? this._session.sid : null; }
  /** Per mode, the monitor values found before muting: { [modeChar]: { on: '000'|'001', level: '000'..'100' } }. */
  get monitorSaved() { return { ...this._monSaved }; }
  /** The radio may be transmitting: keyed, or a TX0; not yet confirmed, or owed to it after a lost session. */
  get mayBeKeyed() { return this._keyed || this._unkeyPending || this._releaseOnReconnect; }

  // ---- lifecycle ---------------------------------------------------------

  connect(opts = {}) {
    // A second connect() replaces the first session and any pending retry.
    this._wantDisconnect = true;
    this._teardown('reconnect requested');
    this._clearReconnect();
    this._wantDisconnect = false;
    this._reconnects = 0;
    this._earlyLosses = 0;
    this._opts = {
      host: String(opts.host || '').trim(),
      basePort: Number(opts.basePort) || P.DEFAULT_BASE_PORT,
      username: opts.username == null || opts.username === '' ? P.DEFAULT_USER : String(opts.username),
      password: opts.password == null || opts.password === '' ? P.DEFAULT_USER : String(opts.password),
      loginTimeoutMs: opts.loginTimeoutMs || 5000,
      ackWaitMs: opts.ackWaitMs || 400,
      stepGapMs: opts.stepGapMs == null ? 180 : opts.stepGapMs,
      keepaliveMs: opts.keepaliveMs || 1000,
      sessionLossMs: opts.sessionLossMs || 6000,
      reconnectMinMs: opts.reconnectMinMs || 2000,
      reconnectMaxMs: opts.reconnectMaxMs || 30000,
      statsEveryMs: opts.statsEveryMs || 300000,
      stableMs: opts.stableMs || 30000,
      // "Early" = lost within this long of logging in; the same window clears
      // the early-loss count when a session outlives it (they were 60 s and
      // 30 s, so a session lost at 45 s both counted and had just been cleared).
      earlyMs: opts.earlyMs || 60000,
      inUseLimit: opts.inUseLimit || 3,
      dataWaitMs: opts.dataWaitMs || 1500,
      muteMonitor: !!opts.muteMonitor,
      monitorReadMs: opts.monitorReadMs || 1500,
    };
    // Values saved by an earlier run that never got to put them back (a
    // crash, a lost link): those are the radio's real ones, never re-read.
    this._monSaved = opts.monitorSaved && typeof opts.monitorSaved === 'object' ? { ...opts.monitorSaved } : {};
    // What RigController reads back as its target: never the password.
    this._target = { type: 'yaesu-lan', host: this._opts.host, basePort: this._opts.basePort, username: this._opts.username };
    const bad = validateConnectOptions(this._opts);
    if (bad) {
      // A setting that can never work: said once, no retries.
      const err = new Error('SCU-LAN10: ' + bad.message);
      err.code = bad.code;
      this.emit('error', err);
      return;
    }
    this._startSession();
  }

  /**
   * Close, never leaving the radio keyed behind: TX0; (repeated, read back)
   * and the speaker monitor go first. Resolves once the sockets are closing.
   */
  disconnect() {
    if (this._disconnecting) return this._disconnecting;
    const s = this._session;
    const live = this._connected && s;
    const keyed = this.mayBeKeyed;
    this._wantDisconnect = true;
    this._clearReconnect();
    if (!live) {
      if (keyed) this._warnMayBeKeyed('disconnected with no session to the unit');
      this._teardown('disconnect');
      return Promise.resolve();
    }
    this._disconnecting = (async () => {
      try {
        if (keyed) {
          this._log('disconnect while the radio may be keyed: TX0; first');
          this.write('TX0;');
          const ok = await this._waitUnkeyConfirmed(s, UNKEY_REPEAT_MS[UNKEY_REPEAT_MS.length - 1] + UNKEY_CHECK_MS * 2);
          if (!ok && this._session === s) this._warnMayBeKeyed('no receive report before closing');
        }
        if (this._session === s) await this._restoreMonitor(s);
      } catch (e) {
        this._log(`disconnect: ${e.message}`);
      } finally {
        this._lingerClose = this._session === s;
        this._teardown('disconnect');
        this._disconnecting = null;
      }
    })();
    return this._disconnecting;
  }

  _clearReconnect() {
    if (this._reconnectTimer) { this._clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
  }

  // ---- outbound ----------------------------------------------------------

  /** CAT ASCII from the codec. Each command is its own packet, sent twice with one cmd_seq. */
  write(data) {
    const s = this._session;
    if (!this._connected || !s) return false;
    const text = Buffer.isBuffer(data) ? data.toString('latin1') : String(data);
    for (const cmd of P.splitCatCommands(text)) {
      // Track the PTT the codec asked for: a session lost while keyed must
      // send TX0; once the unit is back (see _teardown / _runSetup).
      if (/^TX[12];$/i.test(cmd)) { this._keyed = true; this._endUnkeyCheck(); }
      else if (/^TX0;$/i.test(cmd)) {
        // Read back only a TX0; that unkeys something: the safety TX0; at
        // connect, to a radio that may still be switched off, owes nothing.
        const owed = this._keyed || this._unkeyPending || this._releaseOnReconnect;
        this._keyed = false;
        if (owed) this._armUnkeyCheck(s);
      }
      this._sendCat(s, cmd);
    }
    return true;
  }

  _sendCat(s, cmd) {
    s.cmdSeq = (s.cmdSeq % 255) + 1;
    const body = P.catCommandBody(s.sid, s.cmdSeq, cmd);
    this._send('cat', P.CHANNEL.CAT, P.MSG.DATA, body);
    this._send('cat', P.CHANNEL.CAT, P.MSG.DATA, body);
    if (s.catLogged < CAT_LOG_FIRST) { s.catLogged++; this._log(`CAT > ${cmd}`); }
  }

  // ---- unkey that survives UDP -------------------------------------------

  // A TX0; just went out: send it again twice, then read the PTT back until
  // the radio reports receive (TX0;), resending TX0; while it reports TX.
  _armUnkeyCheck(s) {
    this._endUnkeyCheck();
    this._unkeyPending = true;
    const u = this._unkey = { s, checks: 0, timers: [] };
    const at = (ms, fn) => u.timers.push(this._timer(() => { if (this._unkey === u && this._session === s) fn(); }, ms));
    for (const ms of UNKEY_REPEAT_MS) at(ms, () => this._sendCat(s, 'TX0;'));
    const check = () => {
      if (u.checks++ >= UNKEY_CHECKS) {
        this._log(`TX0; not confirmed: the radio did not report receive after ${UNKEY_CHECKS} read-backs`);
        this._unkey = null;
        this._warnMayBeKeyed('no receive report after TX0;');
        return;
      }
      this._sendCat(s, 'TX;');
      at(UNKEY_CHECK_MS, check);
    };
    at(UNKEY_REPEAT_MS[UNKEY_REPEAT_MS.length - 1] + 50, check);
  }

  _endUnkeyCheck() {
    const u = this._unkey;
    this._unkey = null;
    if (u) for (const t of u.timers) { this._clearTimeout(t); this._timers.delete(t); }
  }

  // A TX reply from the radio, while a TX0; is unconfirmed.
  _onTxReport(s, state) {
    if (this._keyed || !this._unkeyPending) return;
    if (state === '0') {
      this._unkeyPending = false;
      this._endUnkeyCheck();
      this._log('TX0; confirmed: the radio reports receive');
    } else {
      this._log(`the radio still reports TX${state} after TX0;: sending TX0; again`);
      this._sendCat(s, 'TX0;');
    }
  }

  /** True once the radio reported receive (or nothing was owed), false after `ms`. */
  _waitUnkeyConfirmed(s, ms) {
    if (!this._unkeyPending) return Promise.resolve(true);
    return new Promise((resolve) => {
      const t0 = this._now();
      const poll = () => {
        if (!this._unkeyPending) return resolve(true);
        if (this._session !== s || this._now() - t0 >= ms) return resolve(false);
        this._setTimeout(poll, 50); // not this._timer: a teardown must not strand the wait
      };
      poll();
    });
  }

  _warnMayBeKeyed(why) {
    this._log(`WARNING: ${MAY_BE_KEYED} (${why})`);
    this.emit('unkey-unreachable', { message: MAY_BE_KEYED, reason: why });
  }

  // ---- CAT read-back -----------------------------------------------------

  /** Send `cmd`, resolve with the first reply matching `re` (a match array), or null after `ms`. */
  _queryCat(s, cmd, re, ms) {
    return new Promise((resolve) => {
      if (this._session !== s || !this._connected) return resolve(null);
      const w = { re, resolve, timer: null };
      w.timer = this._setTimeout(() => { this._catWaiters = this._catWaiters.filter((x) => x !== w); resolve(null); }, ms);
      this._catWaiters.push(w);
      this._sendCat(s, cmd);
    });
  }

  _onCatReply(s, cmd) {
    const tx = /^TX([012]);$/.exec(cmd);
    if (tx) this._onTxReport(s, tx[1]);
    if (!this._catWaiters.length) return;
    for (const w of this._catWaiters.slice()) {
      const m = w.re.exec(cmd);
      if (!m) continue;
      this._catWaiters = this._catWaiters.filter((x) => x !== w);
      this._clearTimeout(w.timer);
      w.resolve(m);
    }
  }

  /** Open the TX audio stream (an empty packet first, as Yaesu's software does). */
  startVoiceTx() {
    const s = this._session;
    if (!this._connected || !s) throw new Error('SCU-LAN10 not connected');
    if (s.tx) return;
    s.tx = { kind: 'voice', seq: 0, pending: new Float32Array(0), frames: 0, dropped: 0, startedAt: this._now() };
    this._sendTxAudio(s, Buffer.alloc(0));
    this._log('TX audio: stream opened (16 kHz stereo S16LE, 10 ms frames, each sent twice)');
  }

  /**
   * Mono Float32 at 16 kHz from the mic. Sent as full 10 ms frames as soon as
   * they fill; the mic's own clock paces the stream. More than 300 ms backed
   * up means the mic outran the network: the oldest audio is dropped rather
   * than letting the delay grow for the rest of the over.
   */
  pushVoiceChunk(samples) {
    const s = this._session;
    if (!s || !s.tx || s.tx.kind !== 'voice' || !samples || !samples.length) return;
    const tx = s.tx;
    const joined = new Float32Array(tx.pending.length + samples.length);
    joined.set(tx.pending, 0);
    joined.set(samples, tx.pending.length);
    const F = P.TX_AUDIO_FRAME_SAMPLES;
    let off = 0;
    const max = Math.round(P.TX_AUDIO_RATE * 0.3);
    if (joined.length > max) { off = joined.length - max - ((joined.length - max) % F); tx.dropped += off; }
    for (; off + F <= joined.length; off += F) this._sendTxAudio(s, P.txAudioPcm(joined.subarray(off, off + F)));
    tx.pending = joined.slice(off);
  }

  stopVoiceTx() {
    const s = this._session;
    if (!s || !s.tx || s.tx.kind !== 'voice') return;
    const tx = s.tx;
    // The last partial frame, padded with silence, so the over's tail is not lost.
    if (tx.pending.length) {
      const last = new Float32Array(P.TX_AUDIO_FRAME_SAMPLES);
      last.set(tx.pending.subarray(0, P.TX_AUDIO_FRAME_SAMPLES));
      this._sendTxAudio(s, P.txAudioPcm(last));
    }
    s.tx = null;
    this._log(`TX audio: stream closed after ${((this._now() - tx.startedAt) / 1000).toFixed(1)} s, ${tx.frames} frames${tx.dropped ? `, ${tx.dropped} samples dropped (mic ran ahead)` : ''}`);
  }

  /**
   * A pre-rendered mono buffer (FT8/FT4 at 12 kHz, a Tune tone) to the radio,
   * paced by the clock: 10 ms frames sent when due, kept TX_PACE_LEAD_MS ahead
   * so the unit's buffer never runs dry. `startDelayMs - offsetMs` of silence
   * goes first (the radio keys meanwhile), `tailSilenceMs` after. Resolves once
   * the last frame is out; rejects on cancelTx(), a lost session or the watchdog.
   */
  sendTxAudio(samples, opts = {}) {
    return new Promise((resolve, reject) => {
      const s = this._session;
      if (!this._connected || !s) return reject(new Error('SCU-LAN10 not connected'));
      if (s.tx) return reject(new Error(s.tx.kind === 'voice' ? 'SCU-LAN10 voice TX is active' : 'SCU-LAN10 TX audio already in flight'));
      const src = samples instanceof Float32Array ? samples : Float32Array.from(samples || []);
      if (!src.length) return reject(new Error('samples must be a non-empty Float32Array'));
      const inRate = Number(opts.inputSampleRate) || 12000;
      const R = P.TX_AUDIO_RATE;
      const body = resampleLinear(src, inRate, R);
      const lead = Math.max(0, Math.round(((Number(opts.startDelayMs) || 0) - (Number(opts.offsetMs) || 0)) / 1000 * R));
      const tail = Math.max(0, Math.round((opts.tailSilenceMs == null ? 200 : Number(opts.tailSilenceMs)) / 1000 * R));
      const pcm = new Float32Array(lead + body.length + tail);
      pcm.set(body, lead);
      const F = P.TX_AUDIO_FRAME_SAMPLES;
      const total = Math.ceil(pcm.length / F);
      const audioMs = total * 10;
      const tx = s.tx = { kind: 'buffer', seq: 0, frames: 0, dropped: 0, startedAt: this._now(), pcm, next: 0, total, resolve, reject, timer: null, hard: null };
      this._sendTxAudio(s, Buffer.alloc(0));
      this._log(`TX audio: ${src.length} samples @${inRate} Hz -> ${pcm.length} @${R} Hz, ${total} frames (lead ${Math.round(lead / R * 1000)} ms, tail ${Math.round(tail / R * 1000)} ms)`);
      tx.hard = this._setTimeout(() => this._endBufferTx(s, new Error('SCU-LAN10 TX audio watchdog timeout')), audioMs + TX_PACE_LEAD_MS + 3000);
      const pump = () => {
        if (this._session !== s || s.tx !== tx) return;
        const due = Math.min(total, Math.floor((this._now() - tx.startedAt + TX_PACE_LEAD_MS) / 10) + 1);
        while (tx.next < due) {
          const off = tx.next * F;
          const frame = new Float32Array(F);
          frame.set(pcm.subarray(off, Math.min(pcm.length, off + F)));
          this._sendTxAudio(s, P.txAudioPcm(frame));
          tx.next++;
        }
        if (tx.next >= total) { this._endBufferTx(s, null); return; }
        tx.timer = this._setTimeout(pump, 5);
      };
      pump();
    });
  }

  /** Stop a buffer in flight (operator Halt, Tune off, failsafe); its promise rejects with 'TX cancelled'. */
  cancelTx() {
    const s = this._session;
    if (s && s.tx && s.tx.kind === 'buffer') this._endBufferTx(s, new Error('TX cancelled'));
  }

  _endBufferTx(s, err) {
    const tx = s && s.tx;
    if (!tx || tx.kind !== 'buffer') return;
    if (tx.timer) this._clearTimeout(tx.timer);
    if (tx.hard) this._clearTimeout(tx.hard);
    s.tx = null;
    this._log(`TX audio: ${err ? `stopped (${err.message})` : 'done'} after ${tx.next}/${tx.total} frames, ${((this._now() - tx.startedAt) / 1000).toFixed(1)} s`);
    try { if (err) tx.reject(err); else tx.resolve(); } catch { /* ignore */ }
  }

  _sendTxAudio(s, pcm) {
    const body = P.txAudioBody(s.sid, s.tx.seq, pcm);
    s.tx.seq = (s.tx.seq + 1) & 0xFFFF;
    if (pcm.length) s.tx.frames++;
    // Resend mode 1: the same frame (same frame seq) twice, as Yaesu sends it.
    this._send('audio', P.CHANNEL.AUDIO, P.MSG.DATA, body);
    this._send('audio', P.CHANNEL.AUDIO, P.MSG.DATA, body);
  }

  // ---- speaker monitor ---------------------------------------------------

  _onCatForMonitor(s, text) {
    // The mode and dial are tracked whenever there is something to put back,
    // option on or not: a restore must end in the mode the operator was in.
    const saved = Object.keys(this._monSaved).length > 0;
    const muting = !!(this._opts && this._opts.muteMonitor);
    if (!muting && !saved) return;
    const m = /^MD0([0-9A-F]);$/.exec(text);
    if (m) { s.mode = m[1]; if (muting && !s.monRestoring) this._muteMode(s, m[1]); return; }
    const f = /^FA(\d{9});$/.exec(text);
    if (f) { s.fa = f[1]; return; }
    const r = /^ML([01])(\d{3});$/.exec(text);
    if (r && s.monRead) {
      s.monRead[r[1] === '0' ? 'on' : 'level'] = r[2];
      const rd = s.monRead;
      if (rd.on != null && rd.level != null) {
        if (rd.timer) this._clearTimeout(rd.timer);
        s.monRead = null;
        // 000/000 right after muting another mode is the mute itself: on a
        // radio whose ML is not per mode, saving it would lose the real values.
        if (rd.on === '000' && rd.level === '000' && s.monMuted && s.monMuted.size) {
          this._log(`monitor: mode ${rd.mode} reads ML0000 ML1000 after mode(s) ${[...s.monMuted].join(', ')} were muted; not saved (the monitor may not be per mode on this radio)`);
          s.monMuted.add(rd.mode);
          return;
        }
        this._monSaved[rd.mode] = { on: rd.on, level: rd.level };
        this.emit('monitor-saved', this.monitorSaved);
        this._log(`monitor: mode ${rd.mode} was ML0${rd.on} ML1${rd.level}; saved, now muted while POTACAT has the radio`);
        this._writeMute(s, rd.mode);
      }
    }
  }

  _muteMode(s, mode) {
    if (s.monMuted && s.monMuted.has(mode)) return;
    if (this._monSaved[mode]) { this._writeMute(s, mode); return; }
    if (s.monRead) return; // one read at a time; the next MD poll asks again
    s.monRead = { mode, on: null, level: null };
    s.monRead.timer = this._timer(() => {
      if (s.monRead && s.monRead.mode === mode) {
        s.monRead = null;
        this._log(`monitor: no ML reply for mode ${mode}; left as it is`);
      }
    }, this._opts.monitorReadMs);
    this.write('ML0;');
    this.write('ML1;');
  }

  _writeMute(s, mode) {
    if (s.mode !== mode) return; // the operator moved on; the next MD poll mutes that mode
    s.monMuted = s.monMuted || new Set();
    s.monMuted.add(mode);
    this.write('ML0000;');
    this.write('ML1000;');
  }

  /**
   * Put back every mode's saved monitor, paced, each read back before it is
   * let go; then the mode and dial. Modes that read back are dropped from the
   * saved values ('monitor-restored' when none is left, else 'monitor-saved'
   * with the rest). True when anything was sent.
   */
  async _restoreMonitor(s) {
    const modes = Object.keys(this._monSaved);
    if (!modes.length || this._session !== s || !this._connected) return false;
    if (s.monRestoring) return false;
    s.monRestoring = true;
    if (s.monRead) { if (s.monRead.timer) this._clearTimeout(s.monRead.timer); s.monRead = null; }
    const gap = () => new Promise((r) => this._setTimeout(r, MON_RESTORE_GAP_MS));
    const readMs = this._opts.monitorReadMs;
    try {
      // Where the operator is, if no poll has said it yet.
      if (!s.mode) { const r = await this._queryCat(s, 'MD0;', /^MD0([0-9A-F]);$/, readMs); if (r) s.mode = r[1]; }
      if (!s.fa) { const r = await this._queryCat(s, 'FA;', /^FA(\d{9});$/, readMs); if (r) s.fa = r[1]; }
      const back = s.mode;
      const failed = [];
      for (const mode of modes) {
        if (this._session !== s) return true;
        const v = this._monSaved[mode];
        this._sendCat(s, `MD0${mode};`);
        await gap();
        this._sendCat(s, `ML0${v.on};`);
        await gap();
        this._sendCat(s, `ML1${v.level};`);
        await gap();
        const md = await this._queryCat(s, 'MD0;', /^MD0([0-9A-F]);$/, readMs);
        const on = await this._queryCat(s, 'ML0;', /^ML0(\d{3});$/, readMs);
        const lv = await this._queryCat(s, 'ML1;', /^ML1(\d{3});$/, readMs);
        if (md && md[1] === mode && on && on[1] === v.on && lv && lv[1] === v.level) {
          delete this._monSaved[mode];
        } else {
          failed.push(mode);
          this._log(`monitor: mode ${mode} did not read back as ML0${v.on} ML1${v.level} (MD0${md ? md[1] : '?'} ML0${on ? on[1] : '?'} ML1${lv ? lv[1] : '?'}); kept for the next connect`);
        }
      }
      if (this._session !== s) return true;
      if (back) {
        this._sendCat(s, `MD0${back};`);
        await gap();
      }
      if (s.fa) this._sendCat(s, `FA${s.fa};`);
      let modeOk = true;
      if (back) {
        await gap();
        const md = await this._queryCat(s, 'MD0;', /^MD0([0-9A-F]);$/, readMs);
        modeOk = !!(md && md[1] === back);
        if (!modeOk) this._log(`monitor: WARNING the radio reports mode ${md ? md[1] : 'nothing'} instead of ${back} after the restore; set the mode on the radio`);
      }
      const done = modes.length - failed.length;
      this._log(`monitor: put back and read back for ${done}/${modes.length} mode(s) (${modes.join(', ')})${back ? `, back to mode ${back}${modeOk ? '' : ' (not confirmed)'}` : ''}${s.fa ? ` on ${(Number(s.fa) / 1e6).toFixed(6)} MHz` : ''}`);
      if (failed.length) this.emit('monitor-saved', this.monitorSaved);
      else this.emit('monitor-restored');
      if (s.monMuted) s.monMuted.clear();
      return true;
    } finally {
      s.monRestoring = false;
    }
  }

  // ---- session -----------------------------------------------------------

  _startSession() {
    this._attempt++;
    const o = this._opts;
    const s = this._session = {
      sockets: null, addr: null,
      sid: null, caps: '', phase: 1, startedAt: this._now(), cmdSeq: 0,
      seq: { ctrl: 0, cat: 0, audio: 0, scope: 0 }, setupAcks: 0, dataSeen: false, unknownLogged: {},
      stats: Object.fromEntries(PORTS.map((p) => [p, { txPk: 0, rxPk: 0, rxMin: 0, rxMax: 0, rxLast: 0 }])),
      lastRxAt: 0, kaSent: 0, kaAcked: 0, kaMisses: 0, kaPending: false,
      catLogged: 0, catRxLogged: 0, catDupes: 0, recent: new Map(),
      audioFrames: 0, audioLost: 0, audioDupes: 0, lastSeq16: null, lastFrameSeq: null, waitAck: null, scopePk: 0, scopeLost: 0, lastScopeSeq: null, firstScopeAt: 0,
    };
    this._log(`connecting to ${o.host} ports ${o.basePort}-${o.basePort + 3} as "${o.username}" (attempt ${this._attempt}${this._reconnects ? `, reconnect ${this._reconnects}` : ''})`);
    const begin = (addr) => {
      if (this._session !== s) return;
      s.addr = addr;
      try {
        s.sockets = {};
        this._sockets = s.sockets;
        for (const name of PORTS) {
          const sock = this._createSocket('udp4');
          // Every handler is tied to THIS session: an error or packet that
          // lands after it ended is ignored, so one bad session can never
          // schedule more than one retry (the reviewer's reconnect storm).
          sock.on('message', (msg, rinfo) => { if (this._session === s) this._onMessage(name, msg, rinfo); });
          sock.on('error', (err) => this._onSocketError(name, err, s));
          s.sockets[name] = sock;
          sock.bind(0);
        }
      } catch (err) {
        this._fail(new Error(`SCU-LAN10: could not open UDP sockets: ${err.message || err}`), s);
        return;
      }
      this._beginLogin(s);
    };
    if (IPV4_RE.test(o.host)) { begin(o.host); return; }
    this._lookup(o.host, (err, address) => {
      if (this._session !== s) return;
      if (err || !address) {
        const e = new Error(`SCU-LAN10: the address "${o.host}" does not resolve to an IPv4 address (${err && err.code ? err.code : 'no address'}): check the Address field.`);
        e.code = 'SCULAN10_DNS';
        this._fail(e, s);
        return;
      }
      begin(address);
    });
  }

  _beginLogin(s) {
    const o = this._opts;
    // Phase 1: the five fixed packets, verbatim.
    for (const pkt of P.INIT_PACKETS) this._sendRaw('ctrl', pkt, s);
    s.seq.ctrl = 5;
    this._log('phase 1: 5 init packets sent on CTRL');
    // Phase 2: login. The packet carries the password: it is never logged.
    s.phase = 2;
    s.seq.ctrl = P.AUTH_SEQ;
    this._sendRaw('ctrl', P.buildAuthPacket(o.username, o.password), s);
    this._log(`phase 2: login sent as "${o.username}" (password not logged)`);
    s.loginTimer = this._timer(() => {
      if (this._session !== s || s.phase !== 2) return;
      const err = new Error(`SCU-LAN10: no answer from the SCU-LAN10 at ${o.host}:${o.basePort} after ${Math.round(o.loginTimeoutMs / 1000)} s: check the address, port and user/password (a wrong password gets no reply at all), and close PCC-LAN10 or any other program using the unit (one client at a time).`);
      err.code = 'SCULAN10_LOGIN_TIMEOUT';
      this._fail(err, s);
    }, o.loginTimeoutMs);
  }

  async _runSetup(s) {
    const o = this._opts;
    s.phase = 4;
    for (const step of P.setupSteps(s.sid, o.basePort)) {
      if (this._session !== s) return;
      const t0 = this._now();
      const acked = await this._sendAndWait(s, step);
      if (this._session !== s) return;
      if (acked) s.setupAcks++;
      this._log(`phase ${step.name === 'continuation' ? 4 : 5}: ${step.name} ${acked ? (s.ackResult ? `answered in ${this._now() - t0} ms with result ${s.ackResult} (refused)` : `acked in ${this._now() - t0} ms`) : `no ack within ${o.ackWaitMs} ms (continuing)`}`);
      if (o.stepGapMs) await this._sleep(o.stepGapMs);
    }
    if (this._session !== s) return;
    // Phase 6: one keepalive per channel, then every second.
    s.phase = 6;
    this._keepalives(s);
    // "Connected" needs evidence the unit took the session: a setup ack or
    // data on a channel. A unit that answers only the login would otherwise
    // be announced, dropped, and announced again forever.
    if (!s.setupAcks && !s.dataSeen) {
      await this._sleep(o.dataWaitMs);
      if (this._session !== s) return;
      if (!s.setupAcks && !s.dataSeen) {
        const err = new Error(`SCU-LAN10: logged in to ${o.host}, but the unit acknowledged none of the channel setup and sent no CAT, audio or scope data within ${Math.round(o.dataWaitMs / 100) / 10} s; retrying. If this repeats, check that no other program is using the unit, and send a bug report.`);
        err.code = 'SCULAN10_NO_SETUP';
        this._fail(err, s);
        return;
      }
    }
    this._interval(() => { if (this._session === s) this._keepalives(s); }, o.keepaliveMs);
    this._interval(() => this._watchdog(s), 1000);
    this._interval(() => { if (this._session === s) this._logStats('periodic'); }, o.statsEveryMs);
    this._timer(() => { if (this._session === s) this._logStats('10 s after connect'); }, 10000);
    s.phase = 7;
    s.readyAt = this._now();
    this._connected = true;
    // The retry backoff starts over only once a session has held for a while,
    // so a unit that drops us every few seconds is not hammered every 2 s.
    this._timer(() => { if (this._session === s) this._reconnects = 0; }, o.stableMs);
    this._timer(() => { if (this._session === s) this._earlyLosses = 0; }, o.earlyMs);
    this._log(`phase 7: session 0x${s.sid.toString(16).padStart(2, '0')} up in ${s.readyAt - s.startedAt} ms: CAT (and RX audio when selected) streaming`);
    if (this._releaseOnReconnect) {
      // The last session ended with the radio keyed and its TX0; may never
      // have arrived: the radio could still be sending a silent carrier.
      this._log('the previous session was lost while keyed: sending TX0; now');
      this.write('TX0;');                // armed for read-back while still owed
      this._releaseOnReconnect = false;
    }
    this.emit('connect');
    // Saved monitor values with the option now off (it was turned off after
    // a crash or a lost link): put them back now, not at some later disconnect.
    if (!o.muteMonitor && Object.keys(this._monSaved).length) {
      this._log(`monitor: values saved from an earlier session for mode(s) ${Object.keys(this._monSaved).join(', ')} and the option is off: putting them back`);
      this._timer(() => { if (this._session === s) this._restoreMonitor(s).catch((e) => this._log(`monitor: restore failed: ${e.message}`)); }, 1500);
    }
  }

  _sendAndWait(s, step) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => { if (done) return; done = true; s.waitAck = null; resolve(ok); };
      s.waitAck = { port: step.port, msgType: step.ack, resolve: () => finish(true) };
      this._send(step.port, step.channel, step.msgType, step.body);
      this._timer(() => finish(false), this._opts.ackWaitMs);
    });
  }

  _keepalives(s) {
    // A CTRL keepalive that was never acked before the next one is a miss.
    if (s.kaPending) {
      s.kaMisses++;
      if (s.kaMisses <= 3 || s.kaMisses % 30 === 0) this._log(`keepalive miss #${s.kaMisses} (CTRL keepalive not acked within ${this._opts.keepaliveMs} ms)`);
    }
    s.kaPending = true;
    s.kaSent++;
    this._send('ctrl', P.CHANNEL.CTRL, P.MSG.KEEPALIVE, P.KEEPALIVE_BODY);
    this._send('cat', P.CHANNEL.CAT, P.MSG.KEEPALIVE, P.KEEPALIVE_BODY);
    this._send('audio', P.CHANNEL.AUDIO, P.MSG.KEEPALIVE, P.KEEPALIVE_BODY);
    this._send('scope', P.CHANNEL.SCOPE, P.MSG.KEEPALIVE, P.KEEPALIVE_BODY);
  }

  _watchdog(s) {
    if (this._session !== s || !this._connected) return;
    const quiet = this._now() - (s.lastRxAt || s.readyAt);
    if (quiet >= this._opts.sessionLossMs) {
      // Lost within a minute of logging in, again and again: the unit takes
      // one client at a time and a new login takes it, so another program
      // (PCC-LAN10, FT-Control, a second POTACAT) is on it. Two programs
      // retrying would take it from each other every few seconds: stop.
      const early = this._now() - s.readyAt < this._opts.earlyMs;
      this._earlyLosses = early ? this._earlyLosses + 1 : 0;
      if (this._earlyLosses >= this._opts.inUseLimit) {
        const err = new Error(`SCU-LAN10: the unit at ${this._opts.host} dropped POTACAT within a minute of logging in ${this._earlyLosses} times in a row. Another program (PCC-LAN10, FT-Control or a second POTACAT) is probably using it: the unit takes one client at a time and each new login takes it over. POTACAT stopped trying. Close the other program, then reconnect (save the rig again in Settings > Radio, or pick it again in the CAT menu).`);
        err.code = 'SCULAN10_IN_USE';
        this._fail(err, s, { noRetry: true });
        if (this.mayBeKeyed) this._warnMayBeKeyed('gave up reconnecting: another program has the unit');
        return;
      }
      const err = new Error(`SCU-LAN10: nothing received from ${this._opts.host} for ${Math.round(quiet / 1000)} s: session lost (another program may have logged in, the network dropped, or the unit restarted); reconnecting with a full handshake.`);
      err.code = 'SCULAN10_SESSION_LOST';
      this._fail(err, s);
    }
  }

  // ---- inbound -----------------------------------------------------------

  _onMessage(port, msg, rinfo) {
    const s = this._session;
    if (!s || !this._sockets) return;
    // Only the unit's own datagrams: anything else on these ports is ignored.
    if (rinfo && s.addr && rinfo.address && rinfo.address !== s.addr) {
      if (!s.strangerLogged) { s.strangerLogged = true; this._log(`ignored a datagram from ${rinfo.address} on ${port.toUpperCase()}: not the unit (${s.addr}); logged once`); }
      return;
    }
    const st = s.stats[port];
    st.rxPk++;
    st.rxLast = msg.length;
    st.rxMin = st.rxMin ? Math.min(st.rxMin, msg.length) : msg.length;
    st.rxMax = Math.max(st.rxMax, msg.length);
    const p = P.parsePacket(msg);
    if (!p) {
      if (!s.badLogged) { s.badLogged = true; this._log(`dropped a malformed ${msg.length}-byte packet on ${port.toUpperCase()} (bad header; logged once)`); }
      return;
    }
    s.lastRxAt = this._now();
    if (s.waitAck && s.waitAck.port === port && s.waitAck.msgType === p.msgType) {
      // The reply's result code: 0 = OK. Logged only; the session goes on as before.
      s.ackResult = p.body.length >= 4 ? p.body.readUInt32LE(0) : 0;
      s.waitAck.resolve();
    }

    if (port === 'ctrl' && p.msgType === P.MSG.AUTH_RESP) {
      if (s.phase !== 2) return;
      const r = P.parseAuthResponse(p.body);
      if (!r) return;
      s.sid = r.sessionId;
      s.caps = r.caps;
      if (s.loginTimer) this._clearTimeout(s.loginTimer);
      s.phase = 3;
      this._log(`phase 3: logged in after ${this._now() - s.startedAt} ms: session 0x${s.sid.toString(16).padStart(2, '0')}, capability bytes ${s.caps || '(none)'}${s.caps && s.caps !== '0125013f51' ? ' (differs from the spec\'s 0125013f51: please include this line in a report)' : ''}`);
      this._runSetup(s).catch((e) => this._fail(e));
      return;
    }
    if (port === 'ctrl' && p.msgType === P.MSG.KEEPALIVE_ACK) { s.kaPending = false; s.kaAcked++; return; }
    if (!KNOWN_IN.has(p.msgType)) {
      if (!s.unknownLogged[port]) {
        s.unknownLogged[port] = true;
        this._log(`${port.toUpperCase()}: a packet of unknown type 0x${p.msgType.toString(16).padStart(2, '0')} (${p.body.length}-byte body) was ignored; logged once per channel`);
      }
      return;
    }
    if (p.msgType !== P.MSG.DATA_IN) return;
    if (port !== 'ctrl') s.dataSeen = true;
    if (port === 'cat') return this._onCat(s, p.body);
    if (port === 'audio') return this._onAudio(s, p.body);
    if (port === 'scope') return this._onScope(s, p);
  }

  _onCat(s, body) {
    const r = P.parseCatResponse(body);
    if (!r || !r.text) return;
    // The same reply twice (resp_seq and text) inside a second is a UDP
    // duplicate. Unsolicited meters (RM...) repeat on purpose, with new seqs.
    const now = this._now();
    const k = `${r.respSeq}|${r.text}`;
    const seen = s.recent.get(k);
    if (seen && now - seen < CAT_DEDUPE_MS) { s.catDupes++; return; }
    s.recent.set(k, now);
    if (s.recent.size > 64) for (const [kk, t] of s.recent) if (now - t >= CAT_DEDUPE_MS) s.recent.delete(kk);
    if (s.catRxLogged < CAT_LOG_FIRST) { s.catRxLogged++; this._log(`CAT < ${r.text.replace(/[^\x20-\x7E]/g, '.')}`); }
    for (const cmd of P.splitCatCommands(r.text)) { this._onCatForMonitor(s, cmd); this._onCatReply(s, cmd); }
    this.emit('data', Buffer.from(r.text, 'latin1'));
  }

  // Scope frames are decoded in lib/sculan10-scope.js; the transport only
  // counts them (rate, and gaps in the unit's own packet sequence) and hands
  // them on.
  _onScope(s, p) {
    if (s.lastScopeSeq != null) {
      const gap = (p.seq - s.lastScopeSeq - 1 + 256) & 0xFF;
      if (gap && gap < 128) s.scopeLost += gap;
    }
    s.lastScopeSeq = p.seq;
    s.scopePk++;
    if (!s.firstScopeAt) s.firstScopeAt = this._now();
    this.emit('scope-frame', { body: p.body, seq: p.seq, recvMs: this._now() });
  }

  _onAudio(s, body) {
    const a = P.parseRxAudio(body);
    if (!a || !a.pcm.length) return;
    // The second copy of a resend-mode frame (same seq): fed twice, JTCAT got
    // 30 s of audio per 15 s slot and decoded nothing after the first TX.
    if (a.resend === 1 && a.seq16 === s.lastSeq16) { s.audioDupes++; return; }
    s.lastSeq16 = a.seq16;
    if (s.lastFrameSeq != null) {
      const gap = (a.frameSeq - s.lastFrameSeq - 1 + 256) & 0xFF;
      if (gap && gap < 128) s.audioLost += gap;
    }
    s.lastFrameSeq = a.frameSeq;
    s.audioFrames++;
    if (s.audioFrames === 1) this._log(`RX audio: first frame ${a.payloadBytes} bytes, ${a.sampleRate} Hz stereo (format ${a.format})${a.rateTrusted ? '' : `; the header said ${a.headerRate} Hz, which no PCM stream has, so 16000 is used`}; channel 0 (speaker) is used`);
    this.emit('audio-frame', { pcm: a.pcm, sampleRate: a.sampleRate, frameSeq: a.frameSeq, payloadBytes: a.payloadBytes, recvMs: this._now() });
  }

  // ---- plumbing ----------------------------------------------------------

  _send(port, channel, msgType, body) {
    const s = this._session;
    if (!s) return;
    s.seq[port] = (s.seq[port] + 1) & 0xFF;
    this._sendRaw(port, P.buildPacket({ seq: s.seq[port], channel, msgType, body }), s);
  }

  _sendRaw(port, buf, s = this._session) {
    if (!s || this._session !== s || !s.sockets) return;
    const sock = s.sockets[port];
    if (!sock) return;
    s.stats[port].txPk++;
    try {
      sock.send(buf, this._opts.basePort + P.PORT_OFFSET[port], s.addr, (err) => {
        if (err) this._onSocketError(port, err, s);
      });
    } catch (err) { this._onSocketError(port, err, s); }
  }

  _onSocketError(port, err, s) {
    if (this._wantDisconnect) return;
    if (s && this._session !== s) return; // a session that already ended: its errors are moot
    const e = new Error(`SCU-LAN10: ${port.toUpperCase()} socket error: ${err && err.message ? err.message : err}`);
    e.code = err && err.code;
    this._fail(e, s);
  }

  /** End session `s` (the current one when omitted) and retry once, unless told not to. */
  _fail(err, s, { noRetry = false } = {}) {
    if (s && this._session !== s) return;   // stale: that session is already gone
    if (this._failing) return;
    this._failing = true;
    try {
      this.emit('error', err);
      this._teardown(err.code || 'error');
      if (!this._wantDisconnect && !noRetry) this._scheduleReconnect();
    } finally { this._failing = false; }
  }

  _scheduleReconnect() {
    if (this._reconnectTimer) return; // one pending retry at a time
    this._reconnects++;
    const o = this._opts;
    // Lost while the radio may be keyed: back as fast as allowed, to unkey it.
    const keyed = this._releaseOnReconnect;
    const delay = keyed ? o.reconnectMinMs : Math.min(o.reconnectMaxMs, o.reconnectMinMs * Math.pow(2, Math.min(this._reconnects - 1, 4)));
    this._log(`reconnect #${this._reconnects} in ${Math.round(delay / 1000)} s${keyed ? ' (the radio may be keyed: at the minimum delay)' : ''}`);
    this._reconnectTimer = this._setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._wantDisconnect) this._startSession();
    }, delay);
  }

  _teardown(reason) {
    const s = this._session;
    if (s && s.phase >= 6) this._logStats(`session end (${reason})`);
    for (const t of this._timers) this._clearTimeout(t);
    for (const t of this._intervals) this._clearInterval(t);
    this._timers.clear();
    this._intervals.clear();
    if (this._wantDisconnect) this._clearReconnect();
    if (s && s.waitAck) s.waitAck.resolve();
    if (s && s.tx) {
      const tx = s.tx;
      if (tx.kind === 'buffer') this._endBufferTx(s, new Error('SCU-LAN10 session ended'));
      else { s.tx = null; this._log('TX audio: stream ended with the session'); }
    }
    if ((this._keyed || this._unkeyPending) && !this._wantDisconnect) this._releaseOnReconnect = true;
    this._unkey = null;
    for (const w of this._catWaiters) { this._clearTimeout(w.timer); w.resolve(null); }
    this._catWaiters = [];
    this._session = null;
    if (s && s.sockets) {
      const close = () => { for (const sock of Object.values(s.sockets)) { try { sock.close(); } catch {} } };
      // A TX0; just written is still in the socket's queue: closing at once drops it.
      if (this._lingerClose) { this._lingerClose = false; this._setTimeout(close, 300); } else close();
    }
    this._sockets = null;
    const was = this._connected;
    this._connected = false;
    if (was) this.emit('close');
  }

  _logStats(when) {
    const s = this._session;
    if (!s) return;
    const ch = PORTS.map((p) => {
      const t = s.stats[p];
      return `${p.toUpperCase()} tx ${t.txPk} rx ${t.rxPk}${t.rxPk ? ` (${t.rxMin === t.rxMax ? `${t.rxMax} B` : `${t.rxMin}-${t.rxMax} B`})` : ''}`;
    }).join(', ');
    const scopeSecs = s.firstScopeAt ? (this._now() - s.firstScopeAt) / 1000 : 0;
    const scopeRate = scopeSecs >= 1 ? ` (${(s.scopePk / scopeSecs).toFixed(1)}/s)` : '';
    this._log(`stats, ${when}: ${ch}; keepalives ${s.kaAcked}/${s.kaSent} acked, ${s.kaMisses} missed; CAT duplicates dropped ${s.catDupes}; RX audio frames ${s.audioFrames}, lost ${s.audioLost}, duplicates dropped ${s.audioDupes}; scope frames ${s.scopePk}${scopeRate}, lost ${s.scopeLost}; reconnects so far ${this._reconnectsTotal()}`);
  }

  _reconnectsTotal() { return Math.max(0, this._attempt - 1); }

  _timer(fn, ms) {
    const t = this._setTimeout(() => { this._timers.delete(t); fn(); }, ms);
    this._timers.add(t);
    return t;
  }

  _interval(fn, ms) {
    const t = this._setInterval(fn, ms);
    this._intervals.add(t);
    return t;
  }

  _sleep(ms) { return new Promise((r) => this._timer(r, ms)); }

  _log(msg) { this.emit('log', `[SCU-LAN10] ${msg}`); }
}

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const KNOWN_IN = new Set([P.MSG.SETUP_ACK, P.MSG.AUTH_RESP, P.MSG.KEEPALIVE_ACK, P.MSG.PORT_INIT_ACK, P.MSG.DATA_IN]);

/**
 * A setting that can never connect, in words, or null. Checked before any
 * packet goes out, so it is said once and never retried.
 */
function validateConnectOptions(o) {
  const host = String(o.host || '');
  if (!host) return { code: 'SCULAN10_NO_ADDRESS', message: 'no address set for the unit (factory default 192.168.49.1)' };
  if (host.includes(':')) return { code: 'SCULAN10_BAD_ADDRESS', message: `"${host}" looks like an IPv6 address or has a port in it; the SCU-LAN10 uses IPv4 only. Enter its IPv4 address (factory default 192.168.49.1) and put the port in the Base port box.` };
  if (/\s/.test(host) || host === '255.255.255.255' || /^0\./.test(host)) return { code: 'SCULAN10_BAD_ADDRESS', message: `"${host}" is not an address the unit can have; check the Address field.` };
  const port = Number(o.basePort);
  if (!Number.isInteger(port) || port < 1 || port > 65532) return { code: 'SCULAN10_BAD_PORT', message: `base port ${o.basePort} is not usable: it must be 1 to 65532 (the unit uses it and the three ports after it; factory default 50000).` };
  const loginProblem = P.loginFieldProblem(o.username, 'user') || P.loginFieldProblem(o.password, 'password');
  if (loginProblem) return { code: 'SCULAN10_BAD_LOGIN', message: loginProblem };
  return null;
}

module.exports = { Sculan10Transport, validateConnectOptions };
