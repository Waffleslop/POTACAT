// POTACAT laptop-side ECHOCAT WebSocket client.
//
// Mirrors what the mobile app's EchocatClient.ts does, but for the
// desktop renderer's main process: dials a paired shack, authenticates
// with the long-lived deviceToken minted at pair time, and proxies
// rig control (tune/mode/PTT) + status reads as the renderer's "rig
// backend." Phase 1 of the desktop-to-desktop initiative — see
// docs/remote-desktop-plan.md.
//
// Lifecycle (events emitted):
//   'log'         — diagnostic messages routed to sendCatLog in main.js
//   'connecting'  — dial attempt started against {leg, host}
//   'connected'   — auth-ok received; useful payload fields surfaced
//   'disconnected'— socket closed, reconnect scheduled
//   'kicked'      — shack displaced us (another client took over)
//   'revoked'     — shack operator revoked our pairing mid-session
//                   (server closes with 4004; we don't reconnect)
//   'auth-fail'   — credentials refused. {reason, code, by, retryInMs}:
//                   retryInMs null = over (token or pass dead, we stop);
//                   a number = the station is busy or could not check a
//                   Guest Pass, and we ask again after that long (#541)
//   'pass-paused' / 'pass-resumed' — the owner took the radio back from
//                   this Guest Pass / handed it back
//   'pass-state'  — Guest Pass state {state, reason, endsAt, takeAt?,
//                   message?, device?} (#541 step 2; passClaim() answers
//                   waiting / other-device, passTakeBack() waiting /
//                   owner-idle, #200 step 4)
//   'status'      — status snapshot from shack {freq, mode, smeter, …}
//   'spots'       — spots-update push (legacy 'spots' type for v1.9)
//   'rig-state'   — radio meter snapshot for the renderer's rig panel
//   'error'       — transport error, transient. Only re-emitted when a
//                   listener is attached: EventEmitter throws on an
//                   unlistened 'error', which crashed the whole app on
//                   the first unreachable leg (KE4EST, 2026-06-12).
//                   The 'log' event always carries the message.
//
// Three-leg dial chain: LAN → Tailscale → Cloud Tunnel. First leg that
// connects + authenticates wins. Cert pinning on the first two (the
// shack's TLS is self-signed or a Tailscale-issued LE cert; we verify
// the fingerprint we got at pair time). Cloud leg uses the standard
// CA chain (Cloudflare edge cert).

'use strict';

const EventEmitter = require('events');
const WebSocket = require('ws');
const https = require('https');
const protocol = require('./echocat-protocol');
const PassWording = require('./pass-wording');

// A pass-state as the station sent it, strings only (#541 step 2).
function passStateFields(m) {
  const out = { state: String(m.state || ''), reason: String(m.reason || ''), endsAt: m.endsAt ? String(m.endsAt) : null };
  for (const k of ['takeAt', 'message', 'device']) if (m[k]) out[k] = String(m[k]);
  return out;
}

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;
const PING_INTERVAL_MS = 25000;
const PING_TIMEOUT_MS = 8000;
const DIAL_TIMEOUT_MS = 6000;

// Build the Tailscale leg's wss URL from a stored tsHost. The host is a
// MagicDNS name (e.g. flexradio.tail7b91e5.ts.net) and should NOT carry a
// port — but users/auto-detect sometimes store it WITH ":7300", which produced
// the malformed `wss://host:7300:7300` seen in KE4WLE's log (the dial then
// fails and falls through to cloud). Strip a trailing :port on a dotted
// hostname / IPv4 before appending the canonical :7300. IPv6 literals (which
// contain ':') are left alone — they must already be bracketed to be valid.
function tsWssUrl(tsHost, port = 7300) {
  let h = String(tsHost || '').trim().replace(/^wss?:\/\//i, '');
  if (/^[A-Za-z0-9.-]+:\d+$/.test(h)) h = h.replace(/:\d+$/, ''); // dotted host:port → host
  return `wss://${h}:${port}`;
}

class RemoteClient extends EventEmitter {
  constructor(target, opts = {}) {
    super();
    if (!target || typeof target !== 'object') {
      throw new Error('RemoteClient requires a target row');
    }
    this._target = target;
    this._clientVersion = String(opts.clientVersion || '');
    this._clientPlatform = String(opts.clientPlatform || ('desktop-' + process.platform));
    this._ws = null;
    this._closed = false;
    this._reconnectTimer = null;
    this._pingTimer = null;
    this._pingTimeoutTimer = null;
    this._reconnectAttempts = 0;
    this._authed = false;
    this._yielded = false;   // kicked by another of the owner's devices: no auto-reconnect until connect() is called again
    this._authRetryAttempts = 0; // retryable auth-fails in a row (pass_check_failed back-off)
    this._retryAfterMs = null;   // the next reconnect waits this long (a retryable auth-fail), not the usual back-off
    this._currentLeg = null; // 'lan' | 'tailscale' | 'cloud'
    this._lastError = '';
    this._rttMs = null;
  }

  /** Snapshot of connection state for the renderer's status chip. */
  state() {
    return {
      targetId: this._target.id,
      name: this._target.name,
      authed: this._authed,
      leg: this._currentLeg,
      lastError: this._lastError,
      readyState: this._ws ? this._ws.readyState : -1,
      rttMs: this._rttMs,
      yielded: !!this._yielded,
      serverCapabilities: this._serverCapabilities || [],
      passState: this._passState || null,
    };
  }

  /**
   * Open a connection. Walks the three legs in priority order; the
   * first leg that completes the v1 hello + auth handshake wins. On
   * failure, schedules a reconnect with exponential backoff (capped
   * at 30s). Idempotent — calling connect() while already connected
   * is a no-op.
   */
  connect() {
    // The operator asked for the rig: take it back from another device and
    // stop waiting out a retryable refusal.
    // A guest who gave the radio to their other device and now asks for it
    // here: a station with pass-state admits this PC waiting behind that
    // device, so claim it at once (#541 step 2) instead of a second click.
    if (this._yielded) this._claimPending = true;
    if (this._closed) this._closed = false; // re-arming
    this._yielded = false;
    this._retryAfterMs = null;
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    if (this._ws && this._ws.readyState <= WebSocket.OPEN) return;
    this._dial();
  }

  /**
   * Tear down the connection and stop reconnecting. After close()
   * the client can be discarded — re-connecting requires constructing
   * a new RemoteClient instance, since the target row may have
   * changed.
   */
  /** Ask the station again now, instead of waiting out a retryable auth-fail. */
  retryNow() {
    if (this._closed) return;
    this.connect();
  }

  /** Guest Pass "Use it here instead": take the radio from this guest's
   *  other device on the same pass, with no redial (#541 step 2). The station
   *  answers with pass-state either way. */
  passClaim() {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return false;
    this._send({ type: 'pass-claim' });
    return true;
  }

  /** Guest Pass "Take the radio": take it back after the owner's 5 idle
   *  minutes (waiting/owner-idle, #200 step 4). The station grants it only
   *  then, and answers with pass-state either way. */
  passTakeBack() {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return false;
    if (!this._passState || this._passState.state !== 'waiting' || this._passState.reason !== 'owner-idle') return false;
    this._send({ type: 'pass-take-back' });
    return true;
  }

  close() {
    this._closed = true;
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    this._teardownPing();
    if (this._ws) {
      try { this._ws.close(1000, 'client close'); } catch {}
      try { this._ws.terminate(); } catch {}
      this._ws = null;
    }
    this._authed = false;
    this._currentLeg = null;
  }

  /** Send a tune frame. Mirrors the renderer's IPC `tune` shape. */
  sendTune({ frequency, mode, bearing, pickSideband }) {
    if (!frequency) return;
    // Wire format: freqKhz as STRING (see docs/echocat-protocol.md Gap 5).
    const freqKhz = (Number(frequency) / 1000).toFixed(3);
    const msg = { type: 'tune', freqKhz: String(freqKhz) };
    if (mode) msg.mode = String(mode);
    if (typeof bearing === 'number') msg.bearing = bearing;
    // A band button or typed frequency: the shack picks the sideband (#445).
    if (!mode && pickSideband) msg.pickSideband = true;
    this._send(msg);
  }

  sendSetMode(mode) {
    if (!mode) return;
    this._send({ type: 'set-mode', mode: String(mode) });
  }

  sendPtt(state) {
    this._send({ type: 'ptt', state: !!state });
  }

  sendEstop() {
    this._send({ type: 'estop' });
  }

  sendSetVfo(vfo) {
    this._send({ type: 'set-vfo', vfo: String(vfo || 'A') });
  }

  sendSwapVfo() {
    this._send({ type: 'swap-vfo' });
  }

  sendRaw(msg) {
    if (!msg || typeof msg !== 'object' || !msg.type) return;
    this._send(msg);
  }

  // ── WebRTC audio (remote-desktop Phase 2 audio leg) ──────────────────
  // This desktop is the ANSWERER. We ask the shack to start its audio
  // bridge (it's the offerer), then relay our SDP answer + ICE candidates
  // back inside `signal` envelopes — the exact shape the phone/web client
  // uses, so the shack treats us identically and needs no changes. The
  // shack's TURN/STUN iceServers arrive via the `stun-config` message
  // (Model A: shack mints once, hands the same creds to whichever client
  // connects). See docs/remote-desktop-plan.md (Phase 2).
  sendStartAudio() {
    this._send({ type: 'signal', data: { type: 'start-audio' } });
  }

  // `data` is the inner WebRTC payload, e.g. { type:'sdp', sdp } or
  // { type:'ice', candidate }. Wrapped in a `signal` envelope on the wire.
  sendSignal(data) {
    if (!data || typeof data !== 'object' || !data.type) return;
    this._send({ type: 'signal', data });
  }

  // ───────────────────────── internal ─────────────────────────────

  _candidates() {
    const t = this._target;
    const out = [];
    if (t.lanHost) out.push({ leg: 'lan', wssUrl: t.lanHost, pin: t.fingerprint });
    // tsCertPublic: the shack serves a Tailscale-issued Let's Encrypt cert on
    // that name, so the CA chain authenticates it (pinning the LAN cert's
    // fingerprint there always failed and fell through to Cloud).
    if (t.tsHost) out.push({ leg: 'tailscale', wssUrl: tsWssUrl(t.tsHost), pin: t.tsCertPublic ? '' : t.fingerprint });
    if (t.cloudHost) out.push({ leg: 'cloud', wssUrl: `wss://${t.cloudHost}`, pin: '' });
    return out;
  }

  _dial() {
    if (this._closed) return;
    const candidates = this._candidates();
    if (candidates.length === 0) {
      this.emit('log', `[RemoteClient] No dialable legs on ${this._target.name || "this shack"}`);
      this._scheduleReconnect();
      return;
    }
    this._dialFailures = [];
    this._dialNext(candidates, 0);
  }

  // Plain words for why a leg did not connect, for the one summary line the
  // log gets when a later leg succeeds (or all of them fail).
  static _describeDialError(msg) {
    const m = String(msg || '');
    if (/ECONNREFUSED/i.test(m)) return 'refused (POTACAT not listening there)';
    if (/ETIMEDOUT|timed? ?out|handshake/i.test(m)) return 'no answer';
    if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(m)) return 'name not found';
    if (/EHOSTUNREACH|ENETUNREACH/i.test(m)) return 'unreachable';
    if (/certificate|fingerprint/i.test(m)) return 'certificate did not match';
    if (/401|403|auth/i.test(m)) return 'refused the credentials';
    // Cloudflare answers 530 when the shack's tunnel is not connected: the
    // shack computer is off, asleep, or POTACAT is not running there (#301:
    // "cloud Unexpected server response: 530" said nothing to the operator).
    if (/\b530\b/.test(m)) return 'the shack is offline (its cloud tunnel is not connected)';
    return m ? m.slice(0, 80) : 'closed';
  }

  _dialNext(candidates, idx) {
    if (this._closed) return;
    if (idx >= candidates.length) {
      if (this._dialFailures && this._dialFailures.length) {
        this.emit('log', `[RemoteClient] could not reach the shack: ${this._dialFailures.join('; ')}`);
      }
      this._scheduleReconnect();
      return;
    }
    const cand = candidates[idx];
    this._currentLeg = cand.leg;
    this.emit('connecting', { leg: cand.leg, host: cand.wssUrl });
    this.emit('log', `[RemoteClient] dialing ${cand.leg} ${cand.wssUrl}`);

    let httpsUrl;
    try {
      httpsUrl = new URL(cand.wssUrl.replace(/^wss:/i, 'https:'));
    } catch {
      this._dialNext(candidates, idx + 1);
      return;
    }

    // Cert-pinning agent for LAN / Tailscale legs. The shack's TLS
    // cert is self-signed or a Tailscale-issued LE cert; we
    // authenticate it by SHA-256 fingerprint we captured at pair
    // time. The `ws` library accepts an `agent` option via the
    // request options it forwards to https.
    let agent;
    if (cand.pin) {
      agent = new https.Agent({
        rejectUnauthorized: false, // we'll verify the fingerprint ourselves
      });
    }

    const ws = new WebSocket(cand.wssUrl, {
      agent,
      handshakeTimeout: DIAL_TIMEOUT_MS,
      headers: {
        'User-Agent': 'POTACAT-Desktop/' + this._clientVersion,
      },
    });

    let opened = false;
    let pinChecked = false;
    // A failed leg can report failure twice (fingerprint mismatch
    // terminates the socket, whose 'close' then also fires with
    // opened=false) — without this guard the next candidate got dialed
    // TWICE in parallel.
    let advanced = false;
    const advance = () => {
      if (advanced) return;
      advanced = true;
      this._dialNext(candidates, idx + 1);
    };

    // Verify the pin on first response. ws emits 'upgrade' carrying
    // the underlying http.IncomingMessage from which we can pull the
    // peer cert. Pre-upgrade is the only time we can refuse cleanly
    // before any frames flow.
    ws.on('upgrade', (res) => {
      if (!cand.pin) { pinChecked = true; return; }
      try {
        const cert = res.socket && res.socket.getPeerCertificate ? res.socket.getPeerCertificate() : null;
        const got = (cert && cert.fingerprint256 || '').toUpperCase().replace(/:/g, '');
        const want = String(cand.pin || '').toUpperCase().replace(/:/g, '');
        if (!got || got !== want) {
          this.emit('log', `[RemoteClient] ${cand.leg} fingerprint mismatch (got ${got.slice(0, 16) || 'none'}…, want ${want.slice(0, 16)}…)`);
          this._lastError = 'certificate fingerprint mismatch';
          try { ws.terminate(); } catch {}
          advance();
          return;
        }
        pinChecked = true;
      } catch (err) {
        this.emit('log', `[RemoteClient] ${cand.leg} cert read failed: ${err.message || err}`);
      }
    });

    ws.on('open', () => {
      opened = true;
      this._reconnectAttempts = 0;
      this._lastError = '';
      // Send our v1 client hello first; the server's auth-mode arrives
      // after its hello reply.
      this._ws = ws;
      this._send(protocol.buildClientHello({
        clientVersion: this._clientVersion,
        clientPlatform: this._clientPlatform,
        // Architecture B (v1.9): advertise inbound capabilities so
        // the host knows to forward auto-logged QSOs to us (via
        // qso-attributed) or send log-error when it can't. Without
        // this, the host's hard rule kicks in and the QSO is dropped
        // — never falls back to writing in the host's local ADIF.
        // 'diagnostic-snapshot': this desktop (in remote-client mode)
        // can answer a request-diagnostic from its host for the Unified
        // Bug Report, so the host short-circuits instead of timing out.
        // 'jtcat-qso-logged': the remote JTCAT window shows the shack's QSO logged card.
        // 'pass-state': on a Guest Pass, the station sends pass-state
        // {state, reason, ...} and lets a second device of the same guest
        // wait instead of taking the radio (#541 step 2).
        // 'aprs' (#868): the APRS window's listening switch runs on the
        // shack (aprs-listen), and the window shows the shack's aprs-state
        // and the stations its radio heard (aprs-stations), as ECHOCAT web.
        // 'mail-folders-v2' (#299): the Winlink window shows the shack's mailbox, Deleted
        // folder included, as ECHOCAT does (lib/winlink-remote-shack.js).
        capabilities: ['qso-attributed', 'log-error', 'diagnostic-snapshot', 'jtcat-qso-logged', 'pass-state', 'aprs', 'mail-folders-v2'],
      }));
    });

    ws.on('message', (raw) => this._handleMessage(raw));

    ws.on('close', (code, reasonBuf) => {
      const reason = reasonBuf ? reasonBuf.toString('utf8').slice(0, 200) : '';
      this._teardownPing();
      if (!opened) {
        // Dial failed before we ever got a frame — try the next leg.
        this.emit('log', `[RemoteClient] ${cand.leg} close before open (code=${code} reason="${reason}")`);
        if (this._dialFailures) this._dialFailures.push(`${cand.leg} ${RemoteClient._describeDialError(this._lastError || reason || ('code ' + code))}`);
        advance();
        return;
      }
      // We were live and lost it — emit and schedule reconnect.
      const wasAuthed = this._authed;
      this._authed = false;
      this._ws = null;
      this._currentLeg = null;
      this.emit('disconnected', { code, reason, wasAuthed, waiting: this._retryAfterMs != null, yielded: !!this._yielded });
      // Kicked by another of the owner's devices (a phone taking the rig):
      // reconnecting now would take it straight back and the two would fight
      // (W0EGR 2026-10-30, an office PC vs ECHOCAT: "switches for a second
      // and then goes back"). We yield until the operator reconnects.
      if (this._yielded) { this.emit('log', '[RemoteClient] yielded the rig to another device — not reconnecting until asked'); return; }
      if (!this._closed) this._scheduleReconnect();
    });

    ws.on('error', (err) => {
      this._lastError = err.message || String(err);
      this.emit('log', `[RemoteClient] ${cand.leg} error: ${this._lastError}`);
      // EventEmitter 'error' with no listener THROWS — which took down
      // the entire main process on the first unreachable leg (KE4EST's
      // laptop crash-looped on launch because the startup auto-dial hit
      // ECONNREFUSED every time). Only re-emit when someone is listening.
      if (this.listenerCount('error') > 0) this.emit('error', err);
      // Close handler runs after error; reconnect scheduling lives there.
    });
  }

  _handleMessage(raw) {
    let msg;
    try { msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')); }
    catch { return; }
    if (!msg || typeof msg !== 'object' || !msg.type) return;

    switch (msg.type) {
      case 'hello': {
        // Server hello — record protocol version and rigModel.
        const compat = protocol.checkCompatibility(msg.protocolVersion);
        if (!compat.compatible) {
          this.emit('log', `[RemoteClient] protocol incompatible: ${compat.reason}`);
          try { this._ws.close(protocol.CLOSE_CODES.PROTOCOL_VERSION_UNSUPPORTED, compat.reason); } catch {}
          return;
        }
        if (msg.rigModel) this._target.rigModel = String(msg.rigModel);
        // What the shack can do (hello capabilities): features an older shack
        // would mishandle are sent only when listed.
        this._serverCapabilities = Array.isArray(msg.capabilities) ? msg.capabilities.map(String) : [];
        this.emit('hello', { serverVersion: msg.serverVersion, rigModel: msg.rigModel, capabilities: this._serverCapabilities });
        break;
      }
      case 'auth-mode': {
        // Server asking for credentials. Two credential kinds:
        //  - Guest Pass target (kind:'pass'): present {passCode, sessionId}
        //    from cloud /redeem — the same envelope the iOS app sends. The
        //    shack keys on passCode, validates the 64-hex session id against
        //    the cloud, and loads PassEnforcement. NOTE: the advertised
        //    auth-mode says 'token' when the tunnel is exposed — that does
        //    NOT mean "send a device token"; the pass branch is separate.
        //  - Paired target: present the deviceToken minted at pair time.
        if (this._target.kind === 'pass') {
          this._send({
            type: 'auth',
            mode: 'pass',
            passCode: this._target.passCode,
            sessionId: this._target.passSessionId,
          });
        } else {
          this._send({ type: 'auth', token: this._target.deviceToken });
        }
        break;
      }
      case 'auth-ok': {
        this._authed = true;
        this._passState = null; // the station sends this connection's own pass-state next
        this._authRetryAttempts = 0;
        this._retryAfterMs = null;
        this._target.lastConnectedAt = Date.now();
        this._target.lastReachableLeg = this._currentLeg;
        // Architecture B (v1.9): cache the host's call so forwarded
        // QSOs (qso-attributed) can be pre-stamped with the correct
        // §97.119 STATION_CALLSIGN before saveQsoRecord runs. The
        // host's myCallsign rides the auth-ok envelope.
        if (msg.stationCallsign) {
          this._target.stationCallsign = String(msg.stationCallsign).toUpperCase();
        }
        this._setupPing();
        this._sendPing(); // a round-trip figure now, not 25 s from now
        if (this._dialFailures && this._dialFailures.length) {
          this.emit('log', `[RemoteClient] connected via ${this._currentLeg} after: ${this._dialFailures.join('; ')}`);
        }
        this._dialFailures = [];
        this.emit('connected', {
          expiresAt: msg.expiresAt,
          accountLinked: !!msg.accountLinked,
          trusted: !!msg.trusted,
          settings: msg.settings,
          stationCallsign: this._target.stationCallsign || null,
          // Guest Pass auth-ok carries the enforcement profile (privilege
          // class, power cap, expiry, attribution calls). Surfaced so the
          // renderer can show the session banner with the guardrails.
          passSession: msg.passSession || null,
          tsCertPublic: typeof msg.tsCertPublic === 'boolean' ? msg.tsCertPublic : undefined,
          // The shack's Remote CW Keyer switch + paddle availability, and its
          // VFO lock, as they stand at connect (later changes arrive as frames).
          cwAvailable: !!msg.cwAvailable,
          cwPaddleAvailable: !!msg.cwPaddleAvailable,
          cwPaddleReason: msg.cwPaddleReason || '',
          vfoLocked: !!msg.vfoLocked,
          // Another of the owner's devices has the shack audio (or null).
          audioHeldBy: (msg.audioHeldBy && typeof msg.audioHeldBy === 'object') ? msg.audioHeldBy : null,
        });
        break;
      }
      case 'pass-ended': {
        // The shack ended our Guest Pass session (expiry, revoke, owner
        // stop). Don't bounce-reconnect against a dead pass — close out
        // and let main.js surface it + clean up the target row.
        this.emit('log', `[RemoteClient] pass-ended: ${msg.reason || 'ended'}`);
        this.emit('pass-ended', { reason: msg.reason || 'ended', code: msg.code || '' });
        this._closed = true;
        try { this._ws.close(1000, 'pass ended'); } catch {}
        break;
      }
      case 'auth-fail': {
        const reason = msg.reason || 'unknown';
        const code = msg.code ? String(msg.code) : '';
        const by = msg.by ? String(msg.by) : '';
        // The owner is on the radio, another guest has it, or the station
        // could not reach Cloud to check a Guest Pass: the pass is fine, so
        // ask again on a timer (#541). Anything else (pass_not_valid, an
        // expired or unknown token, an older station's bare refusal) is over.
        const passReason = msg.passReason ? String(msg.passReason) : '';
        const passAt = msg.passAt ? String(msg.passAt) : '';
        const retryInMs = PassWording.isRetryableAuthFail(code, passReason)
          ? PassWording.retryDelayMs(code, this._authRetryAttempts, { reason: passReason, at: passAt }) : null;
        this.emit('log', `[RemoteClient] auth-fail: ${reason}${code ? ' (' + code + (by ? ' by ' + by : '') + ')' : ''}${retryInMs != null ? ' — asking again in ' + Math.round(retryInMs / 1000) + ' s' : ''}`);
        const passState = msg.passState && typeof msg.passState === 'object' ? passStateFields(msg.passState) : null;
        this.emit('auth-fail', {
          reason, code, by,
          passReason, passAt,
          retryInMs,
          passState,
        });
        if (retryInMs != null) {
          this._authRetryAttempts++;
          this._retryAfterMs = retryInMs;
          try { this._ws.close(1000, 'auth retry later'); } catch {}
          break;
        }
        this._closed = true;
        try { this._ws.close(1000, 'auth failed'); } catch {}
        break;
      }
      case 'pass-paused': {
        this.emit('pass-paused', { by: msg.by || 'owner', at: msg.at || null });
        break;
      }
      case 'pass-resumed': {
        this.emit('pass-resumed', { stationCallsign: typeof msg.stationCallsign === 'string' ? msg.stationCallsign : null });
        break;
      }
      case 'pass-state': {
        // The guest's state and its reason (lib/pass-state.js). Words:
        // lib/pass-wording.js describeState.
        this._passState = passStateFields(msg);
        const claim = this._claimPending;
        this._claimPending = false;
        if (claim && this._passState.state === 'waiting' && this._passState.reason === 'other-device') {
          this.emit('log', '[RemoteClient] Guest Pass: taking the radio from the other device, as asked');
          this.passClaim();
        }
        this.emit('pass-state', this._passState);
        break;
      }
      case 'revoked': {
        // The shack operator revoked our pairing while we were connected
        // (sent just before the server closes with 4004 AUTH_REVOKED).
        // The device token no longer exists — a reconnect would only hit
        // a terminal auth-fail. Close out and let main.js clean up the
        // target row. Same shape as pass-ended above.
        this.emit('log', `[RemoteClient] revoked: ${msg.reason || 'revoked'}`);
        this.emit('revoked', { reason: msg.reason || 'Access revoked' });
        this._closed = true;
        try { this._ws.close(1000, 'revoked'); } catch {}
        break;
      }
      case 'kicked': {
        this._yielded = true;
        this.emit('kicked', {
          reason: msg.reason || 'displaced',
          byPlatform: msg.byPlatform || '',
          byVersion: msg.byVersion || '',
          byHost: msg.byHost || '',
          byName: msg.byName || '',
        });
        // The shack will close the socket on its end momentarily.
        break;
      }
      case 'status': {
        this.emit('status', msg);
        break;
      }
      case 'rig-state': {
        this.emit('rig-state', msg);
        break;
      }
      case 'spots': {
        if (Array.isArray(msg.data)) this.emit('spots', msg.data);
        break;
      }
      case 'spots:update': {
        if (Array.isArray(msg.data)) this.emit('spots', msg.data);
        break;
      }
      case 'alt-hosts': {
        // Shack refreshed its alternate hostnames — update our row so
        // future reconnects use the new ones.
        if (msg.tsHost) this._target.tsHost = String(msg.tsHost);
        if (msg.cloudHost) this._target.cloudHost = String(msg.cloudHost);
        this.emit('alt-hosts', { tsHost: msg.tsHost, cloudHost: msg.cloudHost });
        break;
      }
      case 'tune-blocked': {
        this.emit('tune-blocked', { reason: msg.reason || 'blocked' });
        break;
      }
      case 'pong': {
        if (this._pingTimeoutTimer) {
          clearTimeout(this._pingTimeoutTimer);
          this._pingTimeoutTimer = null;
        }
        // The shack echoes our ts: the round trip is what an operator feels
        // between a click and the radio, so the status chip shows it.
        const ts = Number(msg.ts);
        if (Number.isFinite(ts) && ts > 0) {
          const rtt = Date.now() - ts;
          if (rtt >= 0 && rtt < 60000) { this._rttMs = rtt; this.emit('rtt', rtt); }
        }
        break;
      }
      case 'qso-attributed': {
        // Architecture B: host forwarded an auto-logged QSO to us.
        // RemoteClient just relays — main.js listens on this event
        // and calls saveQsoRecord with origin:'forwarded-from-host'
        // so the QSO actually lands in this desktop's logbook.
        if (msg.qso) this.emit('qso-attributed', msg.qso);
        break;
      }
      case 'log-error': {
        // Architecture B: host couldn't deliver a QSO we triggered
        // (no capability somewhere, sendToClient threw, WS dropped).
        // Surface to main.js → renderer modal so the operator can
        // write the QSO down by hand. Casey's hard rule: never
        // write to the host's ADIF as a fallback.
        this.emit('log-error', {
          qso: msg.qso || {},
          reason: msg.reason || 'unknown',
          message: msg.message || '',
        });
        break;
      }
      // ─── WebRTC audio signaling (remote-desktop Phase 2 audio leg) ─────
      // The shack (offerer) sends its SDP offer + ICE candidates wrapped in
      // `signal`, and the TURN/STUN iceServers in `stun-config`. Relay both
      // up so main → the answerer renderer can build the RTCPeerConnection,
      // answer, and play the rig audio. Mirrors how the web client
      // (renderer/remote.js) consumes these, but over the RemoteClient WS.
      case 'signal': {
        if (msg.data) this.emit('signal', msg.data);
        break;
      }
      case 'stun-config': {
        this.emit('stun-config', {
          useStun: msg.useStun !== false,
          iceServers: Array.isArray(msg.iceServers) ? msg.iceServers : null,
          iceTtlMs: typeof msg.iceTtlMs === 'number' ? msg.iceTtlMs : null,
          relayOnly: !!msg.relayOnly,
        });
        break;
      }
      default: {
        // Forward unhandled types so the renderer-side (if it cares)
        // can wire them in later. Keeps the wire bidirectional without
        // forcing this module to track every protocol message type.
        this.emit('message', msg);
      }
    }
  }

  _send(msg) {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return;
    try {
      this._ws.send(JSON.stringify(msg));
    } catch (err) {
      this.emit('log', `[RemoteClient] send failed: ${err.message || err}`);
    }
  }

  _setupPing() {
    this._teardownPing();
    this._pingTimer = setInterval(() => {
      if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return;
      this._sendPing();
      // Watch for pong arrival; if it doesn't land, the link is dead
      // and we tear the socket down so reconnect kicks in.
      if (this._pingTimeoutTimer) clearTimeout(this._pingTimeoutTimer);
      this._pingTimeoutTimer = setTimeout(() => {
        this.emit('log', '[RemoteClient] ping timeout — terminating');
        try { this._ws.terminate(); } catch {}
      }, PING_TIMEOUT_MS);
    }, PING_INTERVAL_MS);
  }

  _sendPing() { this._send({ type: 'ping', ts: Date.now() }); }

  _teardownPing() {
    if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null; }
    if (this._pingTimeoutTimer) { clearTimeout(this._pingTimeoutTimer); this._pingTimeoutTimer = null; }
  }

  _scheduleReconnect() {
    if (this._closed) return;
    if (this._reconnectTimer) return;
    let delay;
    if (this._retryAfterMs != null) {
      // A retryable auth-fail named its own wait (a minute for a busy rig,
      // 30 s up to 5 min when Cloud could not check the pass).
      delay = this._retryAfterMs;
      this._retryAfterMs = null;
    } else {
      this._reconnectAttempts++;
      const base = Math.min(RECONNECT_BASE_MS * Math.pow(2, this._reconnectAttempts - 1), RECONNECT_MAX_MS);
      // ±25% jitter so a fleet of laptops doesn't synchronize on the
      // shack after a network blip.
      const jitter = base * (0.75 + Math.random() * 0.5);
      delay = Math.floor(jitter);
    }
    this.emit('log', `[RemoteClient] reconnect in ${delay}ms (attempt ${this._reconnectAttempts})`);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._dial();
    }, delay);
  }
}

module.exports = { RemoteClient, tsWssUrl };
