'use strict';
// KiwiSDR WebSocket client — connects to a public KiwiSDR receiver,
// tunes to a frequency/mode, and streams decoded PCM audio.

const { EventEmitter } = require('events');
const WebSocket = require('ws');

// IMA ADPCM step table and index adjustment
const STEP = [7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767];
const IDX_ADJ = [-1,-1,-1,-1,2,4,6,8,-1,-1,-1,-1,2,4,6,8];

// Errors where the host itself was not reached: speaking TLS instead would
// not help, so no second try over wss://.
const HOST_UNREACHED = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNREFUSED', 'ETIMEDOUT']);

class KiwiSdrClient extends EventEmitter {
  /** opts.tlsOptions: extra options for a wss:// socket (tests: a self-signed fake). */
  constructor(opts = {}) {
    super();
    this._tlsOptions = opts.tlsOptions || {};
    this._tls = false;
    this._ws = null;
    this._keepalive = null;
    this._connected = false;
    this._host = '';
    this._port = 8073;
    this._adpcmState = { predictor: 0, stepIndex: 0 };
    // Dedup: three callers in main.js (tuneRadio, the tune IPC handler, and
    // the CAT polling wrapper) all fire kiwiClient.tune() for the same QSY,
    // and the polling wrapper re-fires every poll response (~1 Hz) with a
    // possibly-stale mode. Skip a tune if the last command was identical
    // (freq+mode) — and only send `compression=0` once per session, since
    // re-sending it appears to reset the audio decoder on the server.
    this._lastTuneSig = '';
    this._compressionSet = false;
  }

  get connected() { return this._connected; }
  /** A KiwiSDR hears HF (lib/listen-source.js reach shape). */
  get reach() { return [[0, 30e6]]; }

  /**
   * Connect to a KiwiSDR receiver.
   * @param {string} host — hostname or IP
   * @param {number} port — default 8073
   * @param {string} password — default '#' for public receivers
   * @param {string} callsign — operator callsign for SET ident_user. Required
   *   by many public kiwis (server replies `badp=5` and drops the connection
   *   without it). Falls back to "POTACAT" if unset, but real callsign is
   *   strongly preferred — some sysops require a valid call.
   */
  /** True when the audio runs over TLS (wss://). */
  get tls() { return this._tls; }

  /**
   * opts.tls: the operator entered https://, so the receiver is asked over
   * wss:// from the start. A KiwiSDR whose owner turned on HTTPS answers
   * only TLS on its port: a plain ws:// handshake gets "socket hang up"
   * (DL0HC, kiwi.770net.de:8073, 2026-11-14). So a plain attempt that fails
   * before the socket opens, on a host that was reached, is tried once more
   * over wss://.
   */
  connect(host, port, password, callsign, opts = {}) {
    this.disconnect();
    this._closedByUs = false;
    this._host = host;
    this._port = port || 8073;
    this._password = password;
    this._callsign = callsign;
    this._tls = !!opts.tls;
    this._tlsRetried = false;
    this._authFailed = false;
    this._open();
  }

  _open() {
    const password = this._password, callsign = this._callsign;
    const ts = Date.now();
    const url = `${this._tls ? 'wss' : 'ws'}://${this._host}:${this._port}/kiwi/${ts}/SND`;
    console.log(`[KiwiSDR] Connecting to ${url}`);

    let ws;
    try {
      ws = new WebSocket(url, Object.assign({ handshakeTimeout: 10000 }, this._tls ? this._tlsOptions : {}));
    } catch (err) {
      this.emit('error', err.message);
      return;
    }
    this._ws = ws;
    this._sock = ws; // the current attempt; _cleanup() leaves it, so a close after disconnect() still reports
    let opened = false;

    ws.on('open', () => {
      if (ws !== this._sock) return;
      opened = true;
      if (this._tls) this.emit('log', `connected over TLS (wss://${this._host}:${this._port})`);
      this._lastTuneSig = '';
      this._lastTuneCmd = '';
      this._extApiNchans = null;
      this._compressionSet = false;
      this._diagFrames = 0;
      // Auth password handling for public kiwis:
      //   - If an explicit password was given, use it (sysops who set one).
      //   - Else if we have a callsign, send it as the password — many sysops
      //     gate "extended listener time" on callsign-as-password. Without
      //     this, Bucks (and similar) allow ~10 s of preview audio then bump
      //     the connection with too_busy=1.
      //   - Else fall back to '#' (anonymous public listener, short time limit).
      const cs = (callsign || '').trim();
      const authPwd = password || cs || '#';
      this._send(`SET auth t=kiwi p=${authPwd}`);
      // ident_user is a separate, free-form identifier that the sysop sees in
      // the kiwi's user list. Required by some kiwis (rejected with badp=5
      // without it) and good citizenship in any case.
      const ident = encodeURIComponent(cs || 'POTACAT');
      this._send(`SET ident_user=${ident}`);
      // Tell the server we're an active listener — bypass any inactivity-
      // timeout kick the sysop has configured (kiwiclient.py sends this).
      this._send('SET override_inactivity_timeout=1');
      this._startKeepalive();
      this._connected = true;
      this._gotAudio = false;
      // Some kiwis accept auth (badp=0) but never send audio_init because the
      // server is full and we got a "preview slot" with no actual audio. Set
      // a short timeout to detect that and surface a clear error rather than
      // letting the user stare at a connected indicator with no sound.
      this._noAudioTimer = setTimeout(() => {
        if (!this._gotAudio && this._connected) {
          this.emit('error', 'KiwiSDR connected but no audio received within 8s — server may be full (no audio slot available). Try a different station.');
          this.disconnect();
        }
      }, 8000);
      this.emit('connected');
    });

    ws.on('message', (data) => {
      if (ws !== this._sock) return;
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      // KiwiSDR sends all messages as binary frames with a 3-byte marker
      const marker = buf.length >= 3 ? buf.slice(0, 3).toString('ascii') : '';
      if (marker === 'MSG') {
        this._parseText(buf.slice(4).toString('utf8')); // skip "MSG " (4 bytes)
      } else if (marker === 'SND') {
        // First audio frame received — clear the no-audio watchdog.
        if (!this._gotAudio) {
          this._gotAudio = true;
          if (this._noAudioTimer) { clearTimeout(this._noAudioTimer); this._noAudioTimer = null; }
        }
        this._parseBinary(buf);
      }
    });

    ws.on('close', (code, reason) => {
      if (ws !== this._sock) return; // a plain attempt given up for wss://
      console.log(`[KiwiSDR] WebSocket closed: code=${code} reason=${reason || 'none'}`);
      this._cleanup();
      this.emit('disconnected');
    });

    ws.on('error', (err) => {
      if (ws !== this._sock) return;
      console.log(`[KiwiSDR] WebSocket error: ${err.message}`);
      // Closed by disconnect() while still connecting: that is our own close,
      // not the receiver refusing plain ws://. Retrying it over TLS opened a
      // second connection to a receiver nobody was listening to any more,
      // one for every connect that replaced another (#1339).
      if (this._closedByUs) return;
      if (!opened && !this._tls && !this._tlsRetried && !HOST_UNREACHED.has(err.code)) {
        this._tlsRetried = true;
        this._tls = true;
        this.emit('log', `${this._host}:${this._port} refused a plain connection (${err.message}): trying TLS (wss://)`);
        this._open();
        return;
      }
      this.emit('error', err.message || 'WebSocket error');
    });
  }

  disconnect() {
    this._closedByUs = true;
    if (this._ws) {
      try { this._ws.close(); } catch {}
    }
    this._cleanup();
  }

  /**
   * Tune to a frequency and mode.
   * @param {number} freqKhz — frequency in kHz (e.g. 7255)
   * @param {string} mode — 'usb', 'lsb', 'am', 'cw', 'nbfm'
   * @param {number} [bwLow] — lower passband edge in Hz
   * @param {number} [bwHigh] — upper passband edge in Hz
   */
  tune(freqKhz, mode, bwLow, bwHigh) {
    if (!this._connected) return;
    const m = (mode || 'usb').toLowerCase();
    let low, high;
    if (bwLow != null && bwHigh != null) {
      low = bwLow;
      high = bwHigh;
    } else {
      // Default passbands by mode
      switch (m) {
        case 'usb': low = 300; high = 2700; break;
        case 'lsb': low = -2700; high = -300; break;
        case 'am':  low = -4000; high = 4000; break;
        // CW: passband must be wide enough to catch any rig's BFO pitch.
        // KiwiSDR's CW BFO defaults to 500 Hz but some servers run 600 or
        // 700, and rigs use anywhere from 400 to 1000 Hz. The old 300-800
        // window was too narrow — DA2PK on Neandertal/DF0TWN got silence
        // when keying at 7045 because his rig's CW pitch landed outside
        // the filter (2026-05-03). Widen so anyone's BFO is audible.
        // Centred on the CW pitch: tune() puts the receiver CW_PITCH_KHZ
        // below the spot, so the spotted carrier plays as a 600 Hz tone.
        case 'cw':  low = 300; high = 900; break;
        case 'cwn': low = 500; high = 700; break;
        case 'nbfm': low = -6000; high = 6000; break;
        default:    low = 300; high = 2700; break;
      }
    }
    // KiwiSDR's SET freq parameter is in kHz, not MHz — we were dividing by
    // 1000 and sending MHz, so 14.074 MHz arrived as 14 kHz (VLF). The receiver
    // tuned to a band with no signal, AGC pumped the noise floor to full scale,
    // and audio came out as a loud white-noise blast. (KI4GT report 2026-05-01.)
    // CW: a KiwiSDR's `freq` is the carrier (BFO) point and `cw` hears the
    // passband ABOVE it, so tuning the carrier onto the spot put the spotted
    // station at 0 Hz, outside the window — the operator heard himself only
    // by transmitting 600 Hz high (DF1VB, GitHub #93). The Kiwi's own page
    // does what this does: carrier = displayed frequency - CW pitch.
    const carrierKhz = (m === 'cw' || m === 'cwn') ? freqKhz - KiwiSdrClient.CW_PITCH_KHZ : freqKhz;
    const sig = `${m}|${carrierKhz.toFixed(3)}|${low}|${high}`;
    if (sig === this._lastTuneSig) return; // already there — no-op
    this._lastTuneSig = sig;
    this._lastTuneCmd = `SET mod=${m} low_cut=${low} high_cut=${high} freq=${carrierKhz.toFixed(3)}`;
    this._send(this._lastTuneCmd);
    if (!this._compressionSet) {
      this._send('SET compression=0');
      this._compressionSet = true;
    }
    this._adpcmState = { predictor: 0, stepIndex: 0 };
  }

  /** Set AGC parameters */
  setAgc(on, manGain) {
    if (!this._connected) return;
    this._lastAgcCmd = on
      ? 'SET agc=1 hang=0 thresh=-100 slope=6 decay=1000 manGain=50'
      : `SET agc=0 hang=0 thresh=-130 slope=6 decay=1000 manGain=${manGain || 50}`;
    this._send(this._lastAgcCmd);
  }

  /**
   * The receiver settings, sent again right after `SET AR OK`, in the order
   * kiwiclient.py sends them (_setup_rx_params). KiwiSDR firmware 1.902
   * starts the audio stream only once it has them AFTER the audio handshake:
   * the mod/freq POTACAT sent at connect arrived too early, no SND frame ever
   * came, and the 8 s no-audio watchdog closed the session — "SDR quits after
   * a few seconds" (N9ZX, K3FEF and Bucks, 2026-10-30). Older firmware
   * ignores the repeat.
   */
  _sendRxParams() {
    if (this._lastTuneCmd) this._send(this._lastTuneCmd);
    this._send(this._lastAgcCmd || 'SET agc=1 hang=0 thresh=-100 slope=6 decay=1000 manGain=50');
    this._send('SET squelch=0 param=0.00');
    this._send('SET gen=0 mix=-1');
    this._send('SET genattn=0');
    this._send('SET compression=0');
    this._compressionSet = true;
  }

  // --- Internal ---

  _send(msg) {
    if (this._ws && this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(msg);
      // Surface every non-keepalive SET to the verbose log so QSY-doesn't-
      // retune diagnoses don't require a packet capture.
      if (!msg.startsWith('SET keepalive')) this.emit('log', `tx: ${msg}`);
    } else {
      this.emit('log', `tx DROPPED (ws not open): ${msg}`);
    }
  }

  _startKeepalive() {
    this._stopKeepalive();
    this._keepalive = setInterval(() => this._send('SET keepalive'), 5000);
  }

  _stopKeepalive() {
    if (this._keepalive) { clearInterval(this._keepalive); this._keepalive = null; }
  }

  _cleanup() {
    this._stopKeepalive();
    if (this._noAudioTimer) { clearTimeout(this._noAudioTimer); this._noAudioTimer = null; }
    this._connected = false;
    this._ws = null;
    this._diagMsgCount = 0;
  }

  _parseText(msg) {
    // Always log the first ~12 server messages for diagnostic visibility.
    // Beyond that, only log keyword-matched messages so verbose mode doesn't
    // get drowned in routine config dumps the kiwi sends after init.
    if (this._diagMsgCount == null) this._diagMsgCount = 0;
    const isKeyword = msg.includes('badp') || msg.includes('too_busy') || msg.includes('audio_init') || msg.startsWith('ip_limit');
    if (isKeyword || this._diagMsgCount < 12) {
      this._diagMsgCount++;
      this.emit('log', `rx: ${msg.substring(0, 140)}`);
    }
    // The receiver's own config. ext_api_nchans = how many channels its owner
    // lets programs other than the Kiwi's web page use; 0 = none. Such a
    // receiver plays ~10 s, then sends too_busy=0 and closes (K3FEF, N9ZX
    // 2026-10-30), which read as a silent quit.
    if (msg.startsWith('load_cfg=')) {
      try {
        const cfg = JSON.parse(decodeURIComponent(msg.slice(9)));
        if (cfg && Number.isFinite(Number(cfg.ext_api_nchans))) this._extApiNchans = Number(cfg.ext_api_nchans);
      } catch { /* not JSON on this firmware: no policy known */ }
      return;
    }
    if (msg.includes('too_busy')) {
      const m = msg.match(/too_busy=(\d+)/);
      const code = m ? parseInt(m[1], 10) : 0;
      if (code === 0 && this._extApiNchans === 0) {
        this._refuse("This KiwiSDR's owner does not allow apps to listen, only its own web page. It played a short preview, then closed. Pick a different receiver.");
        return;
      }
      // `too_busy=0` on a receiver that allows apps is a periodic all-clear
      // heartbeat — slots are free, we're fine. Only `too_busy=1` (or any
      // non-zero) means the server is bumping us.
      if (code !== 0) {
        // Reference semantics (jks-prv/kiwiclient client.py): the value is a
        // slot COUNT — "all N client slots taken" — and the message itself is
        // a refusal. On chan_no_pwd=0 receivers it arrives ~10s into a
        // streaming session: password-less users get a courtesy preview slot,
        // then the bump. "KiwiSDR is full" was wrong (8 idle channels) and
        // unactionable — N3VD burned four attempts across two receivers with
        // no hint the receiver's POLICY was the cause (work item
        // kiwi-preview-bump-too-busy, 2026-08-26). This string reaches the
        // phone verbatim, so it is the whole of the user's explanation.
        this._refuse('This KiwiSDR limits sessions for users without its password (' + code + ' public slot' + (code === 1 ? '' : 's') + ' taken) — it granted a short preview, then bumped us. Pick a different receiver, or one whose password you have.');
      }
    } else if (msg.startsWith('ip_limit')) {
      // The receiver's owner limits how long one internet address may listen;
      // this address has used it up (#1339). Connecting again only keeps the
      // address locked out, so it is a refusal, never retried by itself.
      this._refuse('This KiwiSDR has stopped this internet address: its owner limits how long one address may listen, and that time is used up. Pick a different receiver; this one lets you back in only when its own limit runs out.');
    } else if (msg.includes('badp')) {
      // badp=x: 0=OK, 1=bad password, 5=identification required (and likely
      // other non-zero codes for various rejection reasons). Anything other
      // than 0 means the server is going to drop us, so surface it as a
      // hard error and mark the session so callers don't auto-retry.
      const m = msg.match(/badp=(\d+)/);
      const code = m ? parseInt(m[1], 10) : -1;
      if (code === 0) {
        // ok — continue
      } else {
        this._authFailed = true;
        let why;
        if (code === 1) why = 'bad password';
        else if (code === 5) why = 'identification required (set your callsign in Settings → Station)';
        else why = `auth rejected (badp=${code})`;
        this._refuse(`KiwiSDR ${why}`);
      }
    } else if (msg.includes('audio_init')) {
      // Use the rate the server reports — match kiwiclient.py exactly
      // (`SET AR OK in=<rate> out=<rate>`), not our previous in=12000
      // out=44100 mismatch. Some kiwi firmwares deliver scrambled audio
      // when out= doesn't match in=. Save the rate so we can hand it
      // to the renderer for correct buffer playback (Bucks is 12000,
      // some proxies are 20250).
      const m = msg.match(/audio_rate=(\d+)/);
      const rate = m ? parseInt(m[1], 10) : 12000;
      this._sampleRate = rate;
      this._send(`SET AR OK in=${rate} out=${rate}`);
      this._sendRxParams();
      this.emit('info', { sampleRate: rate });
    }
  }

  /**
   * The receiver said no (#1339). 'refused' carries its reason first, so main
   * stops connecting to it by itself (lib/sdr-connect-guard.js); 'error'
   * then tells the operator, as before.
   */
  _refuse(message) {
    this.emit('refused', message);
    this.emit('error', message);
    this.disconnect();
  }

  _parseBinary(buf) {
    if (buf.length < 10) return;
    // SND frame layout (per jks-prv/kiwiclient client.py):
    //   0..2   'SND' marker
    //   3      flags (uint8)        — bit 0x10 = ADPCM compressed
    //   4..7   sequence number      (uint32 LE)
    //   8..9   s-meter              (uint16 BE; dBm = 0.1*smeter - 127)
    //   10..   audio payload        (16-bit LE PCM, or 4-bit ADPCM if compressed)
    if (buf.slice(0, 3).toString('ascii') !== 'SND') return;

    const flags = buf.readUInt8(3);
    const isCompressed = (flags & 0x10) !== 0;
    const smeterRaw = buf.readUInt16BE(8);
    const smeterDbm = 0.1 * smeterRaw - 127;

    const audioData = buf.slice(10);
    if (audioData.length === 0) return;

    let pcmFloat;
    if (isCompressed) {
      pcmFloat = this._decodeAdpcm(audioData);
    } else {
      // Uncompressed audio is BIG-endian int16 (kiwiclient: dtype='>i2').
      // We were reading little-endian — every sample's bytes were swapped,
      // which turns smooth audio into uniformly-distributed noise across
      // the full int16 range (the meanAbs≈0.5 we kept seeing in the
      // diagnostics). The s-meter parse worked because we already used
      // `readUInt16BE` for that field.
      const samples = audioData.length >> 1;
      pcmFloat = new Float32Array(samples);
      for (let i = 0; i < samples; i++) {
        pcmFloat[i] = audioData.readInt16BE(i * 2) / 32768;
      }
    }

    // Diagnostic for the first few frames: surface the flag byte, raw audio
    // length, and decoded sample range so we can see empirically whether the
    // server is sending what we think it is. (KI4GT report 2026-05-01.)
    if (this._diagFrames == null) this._diagFrames = 0;
    if (this._diagFrames < 3 && pcmFloat.length > 0) {
      this._diagFrames++;
      let mn = Infinity, mx = -Infinity, sumAbs = 0;
      for (let i = 0; i < pcmFloat.length; i++) {
        const v = pcmFloat[i];
        if (v < mn) mn = v;
        if (v > mx) mx = v;
        sumAbs += Math.abs(v);
      }
      const meanAbs = sumAbs / pcmFloat.length;
      this.emit('log', `frame#${this._diagFrames} flags=0x${flags.toString(16).padStart(2, '0')} compressed=${isCompressed} audioBytes=${audioData.length} samples=${pcmFloat.length} smeter=${smeterDbm.toFixed(1)}dBm range=${mn.toFixed(3)}..${mx.toFixed(3)} meanAbs=${meanAbs.toFixed(3)}`);
    }

    if (pcmFloat.length > 0) {
      this.emit('audio', pcmFloat, this._sampleRate || 12000);
      this.emit('smeter', smeterDbm);
    }
  }

  _decodeAdpcm(data) {
    const s = this._adpcmState;
    const out = new Float32Array(data.length * 2);
    let oi = 0;
    for (let i = 0; i < data.length; i++) {
      const byte = data[i];
      for (let nibIdx = 0; nibIdx < 2; nibIdx++) {
        const nib = nibIdx === 0 ? (byte & 0x0F) : ((byte >> 4) & 0x0F);
        const step = STEP[s.stepIndex];
        let delta = step >> 3;
        if (nib & 4) delta += step;
        if (nib & 2) delta += step >> 1;
        if (nib & 1) delta += step >> 2;
        if (nib & 8) delta = -delta;
        s.predictor = Math.max(-32768, Math.min(32767, s.predictor + delta));
        s.stepIndex = Math.max(0, Math.min(88, s.stepIndex + IDX_ADJ[nib]));
        out[oi++] = s.predictor / 32768;
      }
    }
    return out.subarray(0, oi);
  }
}

// The tone a spotted CW carrier plays at (see tune()).
KiwiSdrClient.CW_PITCH_KHZ = 0.6;

module.exports = { KiwiSdrClient };
