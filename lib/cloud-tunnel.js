'use strict';

// POTACAT Cloud — desktop-side tunnel manager.
//
// Owns:
//   - persisted state file (userData/cloud-tunnel.json)
//   - in-memory state machine: off | provisioning | connecting | live | reconnecting | error
//   - 5-min health-check poll against GET /v1/cloud-tunnel/status
//   - (later, #35) the cloudflared child process + provision/revoke API calls
//
// Emits 'change' on every state transition. Consumers (tray indicator,
// Settings panel, pairing QR) read getState() and listen to 'change'.
//
// Hard guardrails:
//   1. Health-check interval is 300_000 ms (5 min). NEVER 60s — cost
//      guardrail, the cloud's Workers free tier overflows at 60s × 1000
//      users.
//   2. Hostname pattern (<callsign>.potacat.com) is returned by
//      the cloud /provision endpoint; never constructed client-side.
//   3. JWT auth is owned by lib/cloud-sync.js; this module never rolls
//      its own auth path — it calls into the shared CloudSyncClient.

const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const TunnelClaim = require('./tunnel-claim');
const CloudShacks = require('./cloud-shacks');

const HEALTH_CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 min — see guardrail #1 above.
const CONFIG_FILENAME = 'cloud-tunnel.json';
// The claim poll (lib/tunnel-claim.js): a database-only GET, every 60 s while
// OUR connector runs, so a shack another one took over stops within a minute.
// Not the 5-min /status tick (guardrail #1), which costs a Cloudflare API call.
const CLAIM_POLL_MS = 60 * 1000;

// Spawn restart backoff (#35): exponential 1s → 30s cap, up to 5 attempts.
const SPAWN_RESTART_MAX = 5;
const SPAWN_RESTART_BASE_MS = 1000;
const SPAWN_RESTART_CAP_MS = 30000;

// DNS-degraded detection (tunnel-dns-degraded-notice; KE4EST 2026-06-12).
// cloudflared keeps its edge connections alive by periodically
// re-resolving region*.v2.argotunnel.com through the MACHINE's resolver
// (the home router, usually). When that resolver stops answering, the
// refresh fails and the tunnel decays — but cloudflared does NOT exit,
// so _status stays 'live' and the user sees "it just quit, nothing
// changed". We watch stderr for the DNS-failure lines and, after a
// couple inside the window, flip a `degraded` modifier (NOT a status —
// the tunnel is still nominally up) so the UI can show an actionable
// notice. Cleared on the next successful connection-registered line or
// once the errors age out of the window.
const DNS_DEGRADE_WINDOW_MS = 5 * 60 * 1000; // 5 min
const DNS_DEGRADE_THRESHOLD = 2;             // ≥2 DNS errors in the window
const DNS_DEGRADE_HINT =
  "Your computer's DNS server (usually your router) stopped responding, so the " +
  'Cloud Tunnel can\'t stay connected. Set the desktop\'s DNS to 1.1.1.1 and 8.8.8.8, ' +
  'or reboot the router, then turn the tunnel off and on.';

// Cloud answered that this shack has no address any more (#1386).
const ADDRESS_GONE_TEXT =
  'POTACAT Cloud no longer has an address for this computer, so your phone cannot reach it through Cloud. ' +
  'This happens when Cloud access ends, or when the address is removed. ' +
  'To get an address again, press Turn on Cloud Tunnel in Settings > Cloud.';
const ACCESS_BACK_TEXT =
  'Cloud access is back, but this computer has no Cloud address yet. ' +
  'To get one, press Turn on Cloud Tunnel in Settings > Cloud.';

class CloudTunnelManager extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.userDataPath - app.getPath('userData')
   * @param {() => object} opts.getCloudSync - returns the shared CloudSyncClient (auth + http)
   * @param {() => string|null} opts.getCloudflaredPath - resolveCloudflaredPath() from lib/cloudflared
   * @param {(msg: string) => void} [opts.log] - optional logger
   * @param {object} [opts.safeStorage] - Electron safeStorage (if available)
   */
  constructor(opts) {
    super();
    this._userDataPath = opts.userDataPath;
    // Honor a caller-supplied (profile-scoped) config path. main.js passes
    // profiles/<CALL>/cloud-tunnel.json; the profile migration moves the file
    // there and deletes the root copy, so hardcoding the root path here meant
    // loadFromDisk silently found nothing and the tunnel never auto-started
    // (and enable() persisted back to the root — the "config drift" the
    // migration was papering over). Fall back to the root path for callers
    // (and tests) that don't specify one. K3SBP 2026-07-15.
    this._configPath = opts.configPath || path.join(this._userDataPath, CONFIG_FILENAME);
    this._getCloudSync = opts.getCloudSync;
    this._getCloudflaredPath = opts.getCloudflaredPath;
    this._log = opts.log || (() => {});
    this._safeStorage = opts.safeStorage || null;
    this._spawn = opts.spawn || spawn; // injectable for tests
    // Origin self-test (K5AWJ 2026-09-17). The cloud can only say whether
    // cloudflared is connected; whether THIS app is answering behind it is
    // main.js's to know (lib/origin-health.js). `probeOrigin` returns the
    // decided { state, label, reason }; it runs after every healthy tick
    // and whenever main calls recheckOrigin(). Never faster than the tick
    // on its own — it is local, but the tick cadence is a cost guardrail.
    this._probeOrigin = typeof opts.probeOrigin === 'function' ? opts.probeOrigin : null;
    this._origin = null; // { state, label, reason, actionable, checkedAt } | null when off
    this._originProbeRunning = false;
    // Who this desktop is to the cloud: { deviceId, name, rigModel }.
    this._getDeviceInfo = typeof opts.getDeviceInfo === 'function' ? opts.getDeviceInfo : () => ({});
    this._claimPollMs = opts.claimPollMs || CLAIM_POLL_MS;
    this._claimTimer = null;
    this._claimUnsupportedLogged = false;
    // held: enabled, but not running because another shack holds the address
    // and the operator has not chosen yet (conflict) or chose Cancel.
    this._held = false;
    this._conflict = null;    // { connectors, unclaimed, source } awaiting a choice
    this._others = null;      // { connectors, unclaimed } also on the address while we run
    this._othersKey = '';
    this._superseded = null;  // { by: { deviceId, name }, at } — we were asked to stop
    // A Cloud address per shack (lib/cloud-shacks.js). The name this shack
    // asks for when it needs an address of its own (settings.cloudShackName).
    this._getShackName = typeof opts.getShackName === 'function' ? opts.getShackName : () => '';
    // Set when the server needs something before this shack gets an address:
    // { state: 'name-required'|'name-taken'|'name-invalid'|'limit', prefix,
    //   suffix, limit, shacks, message }. Cleared by a successful enable().
    this._ownAddress = null;
    this._perShack = false;   // the server gave this shack an address of its own

    // Persisted state (mirrors what lives in cloud-tunnel.json on disk).
    // tunnelToken is kept in memory ONLY after decrypt; never logged.
    this._enabled = false;
    this._cloudHost = '';
    this._tunnelId = '';
    this._tunnelToken = '';
    this._createdAt = '';

    // Volatile runtime state.
    this._status = 'off'; // off | provisioning | connecting | live | reconnecting | error
    this._lastError = '';
    this._lastCheckAt = 0;
    this._addressGone = false;    // Cloud has no address for this shack (#1386)
    this._offs = 0;     // times it was turned off: an answer asked for before that is stale
    this._asks = 0;     // times enable() asked for an address
    this._child = null;
    this._healthTimer = null;
    this._restartAttempts = 0;
    this._restartTimer = null;
    this._stopping = false;
    // DNS-degraded modifier (see DNS_DEGRADE_* above). A boolean ON TOP
    // of _status — the tunnel may still be 'live' while degraded.
    this._degraded = false;
    this._degradedReason = '';
    this._dnsErrorTimes = []; // timestamps of recent cloudflared DNS errors
  }

  // ── Public API ────────────────────────────────────────────────────

  getState() {
    return {
      enabled: this._enabled,
      cloudHost: this._addressGone ? '' : this._cloudHost,
      tunnelId: this._tunnelId,
      addressGone: this._addressGone,
      status: this._status,
      lastError: this._lastError,
      lastCheckAt: this._lastCheckAt,
      // What the server needs before this shack gets its own address (null = nothing).
      ownAddress: this._ownAddress,
      perShack: this._perShack,
      // degraded: the tunnel is nominally up (status may be 'live') but
      // cloudflared can't refresh DNS — surface an actionable notice.
      degraded: this._degraded,
      degradedReason: this._degradedReason,
      // origin: whether POTACAT's own server is answering behind the
      // tunnel. `state === 'ok'` is the only value that earns a green
      // "Live" and a clickable <callsign>.potacat.com link.
      origin: this._origin,
      // One shack per Cloud address (lib/tunnel-claim.js).
      held: this._held,
      conflict: this._conflict,
      others: this._others,
      superseded: this._superseded,
      keptFor: this._keptFor || null, // last Off left the address to these shacks
      // tunnelToken is NEVER returned — it's a secret.
    };
  }

  /**
   * Re-run the origin self-test now — main.js calls this when the local
   * server binds, fails to bind, or stops, so the card flips within a
   * second instead of at the next 5-minute tick.
   */
  async recheckOrigin() {
    if (!this._enabled || !this._probeOrigin) {
      if (this._origin) { this._origin = null; this.emit('change', this.getState()); }
      return null;
    }
    if (this._originProbeRunning) return this._origin;
    this._originProbeRunning = true;
    try {
      const next = await this._probeOrigin();
      const prevState = this._origin && this._origin.state;
      this._origin = next ? Object.assign({}, next, { checkedAt: Date.now() }) : null;
      const nextState = this._origin && this._origin.state;
      if (nextState !== prevState) {
        if (nextState && nextState !== 'ok' && nextState !== 'pending' && nextState !== 'off') {
          this._log(`[cloud-tunnel] ORIGIN: ${this._origin.label} — ${this._origin.reason}`);
        } else if (prevState && prevState !== 'ok' && nextState === 'ok') {
          this._log('[cloud-tunnel] origin recovered — POTACAT is answering behind the tunnel again');
        }
        this.emit('change', this.getState());
      }
    } catch (err) {
      this._log('[cloud-tunnel] origin probe failed: ' + (err && err.message ? err.message : err));
    } finally {
      this._originProbeRunning = false;
    }
    return this._origin;
  }

  /**
   * Classify a single cloudflared stderr line. Pure + static so the
   * detection is unit-testable without spawning the binary.
   *   'registered' → an edge connection came up (recovery signal)
   *   'dns-error'  → the local resolver failed to resolve the CF edge
   *   null         → anything else
   */
  static _classifyCloudflaredLine(line) {
    const s = String(line || '').toLowerCase();
    if (/connection registered|registered tunnel connection/.test(s)) return 'registered';
    if (/failed to refresh dns/.test(s)) return 'dns-error';
    // Generic resolver failure against the CF edge hostname.
    if (/argotunnel\.com/.test(s) &&
        /(i\/o timeout|no such host|server misbehaving|lookup .* timeout)/.test(s)) {
      return 'dns-error';
    }
    return null;
  }

  _recordDnsError(now) {
    this._dnsErrorTimes.push(now);
    const cutoff = now - DNS_DEGRADE_WINDOW_MS;
    this._dnsErrorTimes = this._dnsErrorTimes.filter((t) => t >= cutoff);
    if (this._dnsErrorTimes.length >= DNS_DEGRADE_THRESHOLD) {
      this._setDegraded(true, DNS_DEGRADE_HINT);
    }
  }

  /** Recovery: DNS is answering again — drop the error history + flag. */
  _clearDnsDegraded() {
    this._dnsErrorTimes = [];
    this._setDegraded(false, '');
  }

  _setDegraded(next, reason) {
    if (this._degraded === next) return;
    this._degraded = next;
    this._degradedReason = next ? reason : '';
    if (next) {
      // Land the operator-facing guidance in the same log the raw
      // cloudflared DNS errors are streaming into.
      this._log('[cloud-tunnel] DEGRADED: ' + reason);
    } else {
      this._log('[cloud-tunnel] DNS recovered — tunnel no longer degraded');
    }
    this.emit('change', this.getState());
  }

  /** Cloud host string for the pairing QR, or '' when LAN-only. */
  /**
   * What the Remote Launcher needs to run its own connector on this tunnel
   * (scripts/launcher.js CloudReplica; docs/remote-launcher-anywhere-scope.md):
   * the token and the host, or null when the tunnel is off. main.js copies
   * it into launcher-config.json (Casey 2026-10-27, option A) and listens
   * for 'credentials' to keep that copy current.
   */
  launcherCredentials() {
    if (!this._enabled || !this._tunnelToken || !this._cloudHost) return null;
    return { tunnelToken: this._tunnelToken, cloudHost: this._cloudHost };
  }

  getCloudHost() {
    return (this._enabled && this._cloudHost && !this._addressGone) ? this._cloudHost : '';
  }

  /**
   * Read cloud-tunnel.json at startup. If the file says enabled, the
   * health-check + child process come up automatically (#35 handles
   * the spawn; #38 starts the health-check).
   */
  loadFromDisk() {
    try {
      if (!fs.existsSync(this._configPath)) {
        this._setStatus('off');
        return false;
      }
      const raw = fs.readFileSync(this._configPath, 'utf8');
      const cfg = JSON.parse(raw);
      this._enabled = !!cfg.enabled;
      this._cloudHost = String(cfg.cloudHost || '');
      this._tunnelId = String(cfg.tunnelId || '');
      this._createdAt = String(cfg.createdAt || '');
      this._tunnelToken = this._decryptToken(cfg.tunnelToken, !!cfg.tokenEncrypted);
      // Auto-start child + health-check on app launch when a token is
      // persisted. A failed safeStorage decrypt used to park the state at
      // 'connecting' forever with no spawn and no explanation — surface it
      // as an error so the Settings panel says WHY and offers re-enable.
      if (this._enabled && !this._tunnelToken) {
        this._lastError = 'saved tunnel token could not be decrypted — click Enable to re-provision';
        this._setStatus('error');
        this._log('[cloud-tunnel] enabled config found but token decrypt failed — re-enable to re-provision');
        return this._enabled;
      }
      this._setStatus(this._enabled ? 'connecting' : 'off');
      if (this._enabled && this._tunnelToken) {
        // Ask first: another shack may hold the address (KQ5O). Never two
        // started silently. The claim cannot block on a server without it.
        this._startConnector('launch').catch((err) => this._log('[cloud-tunnel] start failed: ' + (err.message || err)));
      }
      return this._enabled;
    } catch (err) {
      this._log('[cloud-tunnel] loadFromDisk failed: ' + (err.message || err));
      this._setStatus('off');
      return false;
    }
  }

  // ── Health check (#38) ────────────────────────────────────────────

  startHealthCheck() {
    if (this._healthTimer) return;
    if (!this._enabled) return;
    // First check fires on next tick so callers see the initial state
    // settle before the network call lands.
    this._healthTimer = setInterval(() => this._checkOnce(), HEALTH_CHECK_INTERVAL_MS);
    // Fire an immediate check so the tray doesn't sit in 'connecting'
    // for the full 5 minutes after enable.
    setImmediate(() => this._checkOnce());
  }

  stopHealthCheck() {
    if (this._healthTimer) {
      clearInterval(this._healthTimer);
      this._healthTimer = null;
    }
  }

  async _checkOnce() {
    if (!this._enabled) return;
    // Held for another shack: not running is the point, so no respawn.
    if (this._held) return;
    // Quiet recovery: if the DNS errors have aged out of the window with
    // no new ones, clear the degraded flag even without a fresh
    // "registered" line (the stderr path clears it immediately on
    // reconnect; this covers a recovery that produced no new log lines).
    const cutoff = Date.now() - DNS_DEGRADE_WINDOW_MS;
    this._dnsErrorTimes = this._dnsErrorTimes.filter((t) => t >= cutoff);
    if (this._degraded && this._dnsErrorTimes.length === 0) this._setDegraded(false, '');
    const sync = this._getCloudSync && this._getCloudSync();
    if (!sync) {
      this._log('[cloud-tunnel] health-check skipped — no cloud-sync client');
      return;
    }
    try {
      // `_authedRequest` is the existing client helper — see the
      // top-of-file guardrail #3 (no new auth path).
      // deviceId: a server with per-shack addresses answers for THIS shack's
      // tunnel; an older one ignores it and answers for the account's.
      const dev = this._device();
      const askedFor = this._tunnelId;
      const res = await sync._authedRequest('GET', '/v1/cloud-tunnel/status' + (dev.deviceId ? '?deviceId=' + encodeURIComponent(dev.deviceId) : ''));
      this._lastCheckAt = Date.now();
      if (CloudTunnelManager._noAddress(res)) {
        // Turned off, or a new address on its way, while the check was out:
        // the answer is about the old one.
        if (!this._enabled || this._status === 'provisioning' || this._tunnelId !== askedFor) return;
        this._onAddressGone();
        return;
      }
      if (this._addressGone) { this._addressGone = false; this._lastError = ''; }
      if (res && res.healthy) {
        this._lastError = '';
        this._setStatus('live');
        // The cloud counts connectors, and the Remote Launcher runs one of
        // its own on this tunnel: "healthy" no longer proves OURS is up.
        // A connector of ours that died is restarted here whatever the
        // count says (before the launcher replica, an unhealthy tunnel was
        // the only way this path ran).
        if (this._enabled && !this._child && !this._restartTimer && !this._stopping) {
          this._log('[cloud-tunnel] healthy, but our cloudflared is not running — respawn');
          this._restartAttempts = 0;
          this._spawnCloudflared();
        }
        // Cloud is the source of truth for cloudHost — refresh in case
        // we drifted (e.g. after a server-side rebuild).
        if (res.cloudHost && res.cloudHost !== this._cloudHost) {
          this._cloudHost = res.cloudHost;
          this._persist();
        }
        // The cloud vouches for cloudflared; now check the origin it
        // forwards to. Healthy tunnel + dead origin was the invisible case.
        await this.recheckOrigin();
      } else {
        this._setStatus('reconnecting');
        // If the child has already exited, restart it (#35). The
        // health-check is the recovery path that picks up where the
        // immediate spawn-restart backoff gave up.
        if (this._enabled && !this._child) {
          this._log('[cloud-tunnel] status unhealthy + no child running — respawn');
          this._spawnCloudflared();
        }
      }
    } catch (err) {
      this._lastCheckAt = Date.now();
      // Turned off while the check was out (a device_revoked answer signs
      // this computer out and stops the tunnel, stopSignedOut): stay off.
      if (!this._enabled) return;
      this._lastError = err.message || String(err);
      // Network errors / 401s are not fatal — keep showing
      // 'reconnecting' so the user knows something's off, and the
      // next poll re-tries.
      this._setStatus('reconnecting');
      this._log('[cloud-tunnel] health-check error: ' + this._lastError);
    }
  }

  /**
   * Did /status say this shack has no address? The server sends an explicit
   * null tunnelId for that; a tunnel that is only down keeps its id.
   */
  static _noAddress(res) {
    return !!res && !res.healthy && res.tunnelId === null && !res.cloudHost;
  }

  /**
   * Cloud removed this shack's address (#1386). Our connector can never
   * connect again, so it stops and the card says why. Nothing here asks for a
   * new address: it may have been removed on purpose from another computer,
   * and with two shacks the first to ask gets the main address. The operator
   * presses Turn on Cloud Tunnel.
   */
  _onAddressGone() {
    const first = !this._addressGone;
    this._addressGone = true;
    if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }
    this._restartAttempts = 0;
    this._killCloudflared();
    this._clearDnsDegraded();
    this._origin = null;
    if (first) this._log('[cloud-tunnel] POTACAT Cloud has no address for this computer any more: connector stopped');
    if (first) this._lastError = ADDRESS_GONE_TEXT;
    if (this._status === 'error') { if (first) this.emit('change', this.getState()); }
    else this._setStatus('error');
  }

  /**
   * The account has Cloud access again while the tunnel is on. If the address
   * went with the access, the card says so and what to press. It never asks
   * for an address itself (_onAddressGone).
   */
  async accessReturned() {
    if (!this._enabled) return;
    if (!this._addressGone) await this._checkOnce(); // it may have gone since the last check
    if (!this._enabled || !this._addressGone || this._status !== 'error') return;
    this._lastError = ACCESS_BACK_TEXT;
    this.emit('change', this.getState());
  }

  // ── Provision / Revoke / Child process (#35) ──────────────────────

  /**
   * Provision (or reuse — endpoint is idempotent) the user's tunnel,
   * persist the token, and spawn the cloudflared child process.
   *
   * Throws:
   *   - 'entitlement-required' when the cloud returns 402 — caller
   *     should route the user to the IAP/web-checkout paywall.
   *   - 'cloudflared-missing' when no binary is on disk.
   *   - 'auth-required' when no JWT is configured.
   *   - other Error.message strings for unexpected failures.
   */
  async enable(opts = {}) {
    const sync = this._getCloudSync && this._getCloudSync();
    if (!sync) throw new Error('auth-required');
    const cfPath = this._getCloudflaredPath && this._getCloudflaredPath();
    if (!cfPath) throw new Error('cloudflared-missing');

    const offs = this._offs;
    const ask = ++this._asks;
    this._setStatus('provisioning');
    // Refused: off, or still "no address" when Cloud had removed it (#1386).
    const refused = this._addressGone ? 'error' : 'off';
    let res;
    try {
      // Idempotent — cloud returns this shack's existing tunnel, mints a new
      // one otherwise. deviceId + name (+ shackName when the operator gave
      // one) let a server with per-shack addresses give a second shack its
      // own; an older server ignores them and answers as before.
      const dev = this._device();
      let shackName = opts && opts.shackName != null ? opts.shackName : '';
      if (!shackName) { try { shackName = this._getShackName() || ''; } catch { shackName = ''; } }
      shackName = CloudShacks.sanitizeShackName(shackName);
      const body = dev.deviceId ? { deviceId: dev.deviceId, name: dev.name, ...(shackName ? { shackName } : {}) } : {};
      res = await sync._authedRequest('POST', '/v1/cloud-tunnel/provision', body);
    } catch (err) {
      if (offs !== this._offs) return this.getState(); // turned off meanwhile: stay off
      // The server needs a name for this shack's own address, or the
      // membership's shack addresses are all in use. Not a failure to shout
      // about: the Cloud card asks for the name (or a shack to remove).
      const p = CloudShacks.interpretProvision(null, err);
      if (p.state !== 'error') {
        this._ownAddress = { ...p, message: CloudShacks.provisionMessage(p) };
        this._lastError = '';
        this._log('[cloud-tunnel] ' + this._ownAddress.message);
        this._setStatus(refused);
        this.emit('change', this.getState());
        return this.getState();
      }
      // 402 lands here as Error('Cloud subscription required') (or
      // similar) — the cloud's status middleware sets that message.
      // Normalize to the canonical 'entitlement-required' code so the
      // renderer doesn't have to string-match.
      const msg = String(err.message || err);
      if (err.code === 'subscription_required' || /402|entitlement|subscription/i.test(msg)) {
        this._lastError = msg;
        this._setStatus(refused);
        const e = new Error('entitlement-required');
        e.cause = err;
        throw e;
      }
      this._lastError = msg;
      this._setStatus(refused);
      throw err;
    }

    if (offs !== this._offs) {
      // Turned off while the request was out: stay off. Disable's own /revoke
      // may have run before this address existed, so give it back the same way.
      // Not after a local stop (its calls would be refused, or another shack
      // has the address), nor when a newer Turn on is using it.
      this._log('[cloud-tunnel] turned off while the address was on its way: staying off');
      if (this._offRevokes && ask === this._asks) await this._giveBack(false);
      return this.getState();
    }
    if (!res || !res.tunnelToken || !res.cloudHost) {
      this._setStatus(refused);
      throw new Error('Provision response missing tunnelToken/cloudHost');
    }
    // If a child is already running, it was spawned with a previous
    // token. After re-provisioning (e.g. drift recovery — cloud
    // returned a brand-new tunnelId because our old one was revoked
    // server-side), the OLD child will keep retrying "Unauthorized:
    // Tunnel not found" forever because cloudflared exponential-
    // backoffs without ever exiting on auth errors. Kill it
    // explicitly so the next _spawnCloudflared actually spawns.
    const tunnelChanged =
      this._tunnelId && res.tunnelId && this._tunnelId !== String(res.tunnelId);
    if (this._child && tunnelChanged) {
      this._log(`[cloud-tunnel] tunnel changed (${this._tunnelId} → ${res.tunnelId}); killing stale cloudflared before respawn`);
      this._killChild();
    }
    this._enabled = true;
    this._addressGone = false;
    this._cloudHost = String(res.cloudHost);
    this._tunnelId = String(res.tunnelId || '');
    this._tunnelToken = String(res.tunnelToken);
    this._createdAt = new Date().toISOString();
    this._lastError = '';
    this._superseded = null;
    this._ownAddress = null;
    {
      const p = CloudShacks.interpretProvision(res, null);
      this._perShack = p.perShack && !p.primary;
      if (p.perShack) this._log(`[cloud-tunnel] this shack's Cloud address is ${this._cloudHost}${p.primary ? '' : ' (its own)'}`);
    }
    this._persist();
    this._setStatus('connecting');
    await this._startConnector('enable');
    return this.getState();
  }

  // ── One shack per Cloud address (lib/tunnel-claim.js) ─────────────

  _device() {
    let d = {};
    try { d = this._getDeviceInfo() || {}; } catch { d = {}; }
    return { deviceId: d.deviceId || '', name: d.name || '', rigModel: d.rigModel || '' };
  }

  async _claim(takeover) {
    const sync = this._getCloudSync && this._getCloudSync();
    const dev = this._device();
    if (!sync || !dev.deviceId) return { state: 'unsupported', connectors: [], unclaimed: 0 };
    try {
      const res = await sync._authedRequest('POST', '/v1/cloud-tunnel/claim', { ...dev, takeover: !!takeover });
      return TunnelClaim.interpretClaim(res, null, dev.deviceId);
    } catch (err) {
      return TunnelClaim.interpretClaim(null, err, dev.deviceId);
    }
  }

  /**
   * Claim the address, then run the connector — or hold and ask. Used by
   * enable() and the launch auto-start. A server without the claim route or
   * no network starts the tunnel as before: the check never keeps it down.
   */
  async _startConnector(source) {
    const offs = this._offs;
    const r = await this._claim(false);
    if (offs !== this._offs) return; // turned off meanwhile: do not start
    if (r.state === 'in-use') {
      this._held = true;
      this._conflict = { connectors: r.connectors, unclaimed: r.unclaimed, source, ownAddress: r.ownAddress || null };
      this._log(`[cloud-tunnel] ${TunnelClaim.describeOthers(r.connectors, r.unclaimed)} is already on ${this._cloudHost || 'the Cloud address'} — not starting until you choose`);
      this._setStatus('held');
      this.emit('conflict', this._conflict);
      return;
    }
    if (r.state === 'unsupported' && !this._claimUnsupportedLogged) {
      this._claimUnsupportedLogged = true;
      this._log('[cloud-tunnel] the cloud has no shack claim yet — starting without the second-shack check');
    } else if (r.state === 'error') {
      this._log('[cloud-tunnel] shack claim failed (' + r.error + ') — starting anyway');
    }
    this._run();
  }

  _run() {
    this._held = false;
    this._conflict = null;
    this._spawnCloudflared();
    this.startHealthCheck();
    this._startClaimPoll();
  }

  /**
   * The operator's answer to the conflict question.
   *   'takeover' — claim with takeover (the other shack is told to stop), run.
   *   'keep'     — leave the address to the other shack: this computer's
   *                tunnel turns off WITHOUT /revoke (that would delete the
   *                address the other shack is using).
   *   'cancel'   — stay held for this session; asked again next launch.
   */
  async resolveConflict(choice) {
    if (!this._conflict) return this.getState();
    if (choice === 'own') {
      // Give this shack an address of its own (a server with per-shack
      // addresses offered it on the 409). With a name already chosen it is
      // provisioned now; without one the Cloud card asks for it (main opens
      // it), and this shack stays off the other shack's address meanwhile.
      const offer = this._conflict.ownAddress || {};
      let name = '';
      try { name = CloudShacks.sanitizeShackName(this._getShackName() || ''); } catch { name = ''; }
      this._log('[cloud-tunnel] giving this shack its own Cloud address' + (name ? ` (${name})` : ' — asking for its name'));
      this._stopLocally();
      if (name) {
        try { return await this.enable({ shackName: name }); } catch (err) {
          this._lastError = err.message || String(err);
          this._setStatus('off');
          return this.getState();
        }
      }
      const p = { state: 'name-required', prefix: offer.prefix || '', suffix: offer.suffix || '', limit: offer.limit || CloudShacks.SHACK_LIMIT, shacks: [] };
      this._ownAddress = { ...p, message: CloudShacks.provisionMessage(p) };
      this.emit('change', this.getState());
      return this.getState();
    }
    if (choice === 'takeover') {
      const r = await this._claim(true);
      if (r.state === 'in-use') {
        // The server refused even a takeover: say so, stay held.
        this._lastError = 'the cloud would not hand the address over';
        this._setStatus('held');
        return this.getState();
      }
      this._log('[cloud-tunnel] taking the Cloud address over from ' + TunnelClaim.describeOthers(this._conflict.connectors, this._conflict.unclaimed));
      this._setStatus('connecting');
      this._run();
      return this.getState();
    }
    if (choice === 'keep') {
      this._log('[cloud-tunnel] leaving the Cloud address to ' + TunnelClaim.describeOthers(this._conflict.connectors, this._conflict.unclaimed) + ' — this shack\'s tunnel is off (the address is not removed)');
      this._stopLocally();
      return this.getState();
    }
    this._log('[cloud-tunnel] Cloud Tunnel held: another shack is on the address (asked again next launch)');
    this._setStatus('held');
    return this.getState();
  }

  /** Off on THIS computer only: no /revoke, the account's address stays. */
  _stopLocally() {
    this._offs++;
    this._offRevokes = false;
    this._stopping = true;
    this._stopClaimPoll();
    this.stopHealthCheck();
    this._killCloudflared();
    if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }
    this._restartAttempts = 0;
    this._enabled = false;
    this._addressGone = false;
    this._held = false;
    this._conflict = null;
    this._others = null;
    this._othersKey = '';
    this._persist();
    this._setStatus('off');
    this._stopping = false;
  }

  /**
   * This computer was signed out of Cloud because it was removed from the
   * account (device_revoked, lib/cloud-revoked.js). Stop serving the address
   * here: cloudflared, the launcher's copy (the 'credentials' event), the
   * health check, the claim poll and any restart. Local only: no Cloud call
   * (they would all be refused) and the address stays on the account. Saved
   * as off, so it does not start again at launch; the operator turns it on
   * after signing in again.
   * @returns {boolean} true when something was running or enabled
   */
  stopSignedOut() {
    const wasOn = !!(this._enabled || this._child || this._healthTimer || this._claimTimer || this._restartTimer);
    this._offs++; // also when a first Turn on is still waiting for its answer
    this._offRevokes = false;
    this._superseded = null;
    this._ownAddress = null;
    if (wasOn) {
      this._log('[cloud-tunnel] signed out of POTACAT Cloud (this computer was removed from the account): POTACAT Tunnel stopped on this computer');
      this._lastError = '';
      this._stopLocally();
    }
    return wasOn;
  }

  _startClaimPoll() {
    if (this._claimTimer) return;
    this._claimTimer = setInterval(() => { this._pollClaim().catch(() => {}); }, this._claimPollMs);
  }

  _stopClaimPoll() {
    if (this._claimTimer) { clearInterval(this._claimTimer); this._claimTimer = null; }
  }

  async _pollClaim() {
    if (!this._enabled || this._held) return;
    const sync = this._getCloudSync && this._getCloudSync();
    const dev = this._device();
    if (!sync || !dev.deviceId) return;
    let r;
    try {
      const res = await sync._authedRequest('GET', '/v1/cloud-tunnel/claim?deviceId=' + encodeURIComponent(dev.deviceId));
      r = TunnelClaim.interpretPoll(res, null, dev.deviceId);
    } catch (err) {
      r = TunnelClaim.interpretPoll(null, err, dev.deviceId);
    }
    if (r.state === 'unsupported') { this._stopClaimPoll(); return; }
    if (r.state === 'error') return; // next poll
    if (r.state === 'superseded') {
      this._log(`[cloud-tunnel] ${r.by.name} took over the Cloud address — stopping this shack's connector (the address is not removed)`);
      this._stopLocally();
      this._superseded = { by: r.by, at: new Date().toISOString() };
      this.emit('superseded', this._superseded);
      this.emit('change', this.getState());
      return;
    }
    const key = r.state === 'shared' ? TunnelClaim.othersKey(r.connectors, r.unclaimed) : '';
    if (key === this._othersKey) return;
    this._othersKey = key;
    this._others = key ? { connectors: r.connectors, unclaimed: r.unclaimed } : null;
    if (this._others) this._log('[cloud-tunnel] ' + TunnelClaim.sharedNotice(r.connectors, r.unclaimed));
    this.emit('others', this._others);
    this.emit('change', this.getState());
  }

  /** Best-effort: give the address back (no revoke). */
  async _release() {
    const sync = this._getCloudSync && this._getCloudSync();
    const dev = this._device();
    if (!sync || !dev.deviceId) return;
    try { await sync._authedRequest('POST', '/v1/cloud-tunnel/release', { deviceId: dev.deviceId }); } catch { /* best effort */ }
  }

  /** Kill the current cloudflared child if any. Safe to call when
   *  there's no child. SIGTERM first, SIGKILL if it doesn't exit
   *  within 3s. Called by enable() on token rotation and by disable()
   *  on user-initiated teardown. */
  _killChild() {
    const child = this._child;
    if (!child) return;
    this._child = null; // detach immediately so on('exit') doesn't re-schedule
    try {
      child.kill('SIGTERM');
    } catch (err) {
      this._log(`[cloud-tunnel] SIGTERM failed: ${err.message || err}`);
    }
    setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      } catch { /* already gone */ }
    }, 3000);
  }

  /**
   * Release our claim and tell the cloud to remove the address.
   * @returns {Promise<string|null>} who the address stays for, if anyone
   */
  async _giveBack(force) {
    const sync = this._getCloudSync && this._getCloudSync();
    if (!sync) return null;
    await this._release();
    const dev = this._device();
    try {
      // deviceId: our own claim never counts as another shack on the address.
      await sync._authedRequest('POST', '/v1/cloud-tunnel/revoke', { ...(dev.deviceId ? { deviceId: dev.deviceId } : {}), ...(force ? { force: true } : {}) });
      if (force) this._log('[cloud-tunnel] Cloud address removed (every shack on it is off the address)');
    } catch (err) {
      if (!force && (err.status === 409 || err.code === 'tunnel_in_use')) {
        const r = TunnelClaim.interpretClaim(null, { status: 409, body: err.body || {} }, dev.deviceId);
        const keptFor = TunnelClaim.describeOthers(r.connectors, r.unclaimed);
        this._log(`[cloud-tunnel] off on this computer; the Cloud address stays for ${keptFor}`);
        return keptFor;
      }
      this._log('[cloud-tunnel] revoke failed (continuing locally): ' + (err.message || err));
    }
    return null;
  }

  /**
   * Disable the tunnel — kill the child, best-effort tell the cloud to
   * revoke (DNS + CF tunnel deletion), wipe the persisted token. The
   * cloud-side revoke is best-effort because users on broken networks
   * still need the OFF state to take effect locally; the cloud's daily
   * stale-tunnel sweep handles orphans (cloud task #47).
   */
  /**
   * Turn the tunnel off on THIS computer (Casey 2026-11-03). The claim is
   * released and our connector stops; the account's address is removed
   * (/revoke) only when no other shack is on it — the server answers 409
   * tunnel_in_use otherwise and the address stays for that shack. Turning a
   * laptop off used to delete the address the home shack was serving (KQ5O).
   * An older server ignores the claim and revokes, as before.
   * @param {{force?: boolean}} [opts] force: remove the address even with
   *   other shacks on it — only from removeAddress(), the confirmed action.
   */
  async disable(opts = {}) {
    const force = !!(opts && opts.force);
    this._offs++;
    this._offRevokes = true;
    this._stopping = true;
    this._stopClaimPoll();
    this._held = false;
    this._conflict = null;
    this._others = null;
    this._othersKey = '';
    this._superseded = null;
    this.stopHealthCheck();
    this._killCloudflared();
    if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }
    this._restartAttempts = 0;

    const keptFor = this._enabled ? await this._giveBack(force) : null;
    this._wipe();
    this._keptFor = keptFor;
    this._lastError = '';
    this._setStatus('off');
    this._stopping = false;
    return this.getState();
  }

  /**
   * "Remove my Cloud address": the confirmed action that deletes the address
   * even while other shacks are on it. main.js confirms first, naming them
   * (otherShacks()).
   */
  async removeAddress() {
    return this.disable({ force: true });
  }

  /**
   * The other shacks on the address right now, for the Remove confirmation:
   * a fresh database-only poll; [] when none, unknown or the server has no
   * claim route.
   */
  async otherShacks() {
    const sync = this._getCloudSync && this._getCloudSync();
    const dev = this._device();
    if (!sync || !dev.deviceId) return { connectors: [], unclaimed: 0 };
    try {
      const res = await sync._authedRequest('GET', '/v1/cloud-tunnel/claim?deviceId=' + encodeURIComponent(dev.deviceId));
      const r = TunnelClaim.interpretPoll(res, null, dev.deviceId);
      return { connectors: r.connectors || [], unclaimed: r.unclaimed || 0 };
    } catch {
      return { connectors: [], unclaimed: 0 };
    }
  }

  /**
   * The account's shacks and their Cloud addresses (GET /v1/cloud-tunnel/shacks).
   * { supported:false } on a server without per-shack addresses.
   */
  async listShacks() {
    const sync = this._getCloudSync && this._getCloudSync();
    if (!sync) return { supported: false, limit: CloudShacks.SHACK_LIMIT, shacks: [] };
    const dev = this._device();
    try {
      const res = await sync._authedRequest('GET', '/v1/cloud-tunnel/shacks');
      const shacks = CloudShacks.cleanShacks(res && res.shacks).map((x) => ({ ...x, self: !!dev.deviceId && x.deviceId === dev.deviceId }));
      return { supported: true, limit: Number(res && res.limit) > 0 ? Math.floor(Number(res.limit)) : CloudShacks.SHACK_LIMIT, shacks };
    } catch (err) {
      if (TunnelClaim.isUnsupported(err)) return { supported: false, limit: CloudShacks.SHACK_LIMIT, shacks: [] };
      return { supported: true, limit: CloudShacks.SHACK_LIMIT, shacks: [], error: String(err.message || err) };
    }
  }

  /**
   * Remove one shack's Cloud address (DELETE /v1/cloud-tunnel/shacks/:id) to
   * free a slot. This shack's own is turned off here first, like disable().
   */
  async removeShack(deviceId) {
    const sync = this._getCloudSync && this._getCloudSync();
    if (!sync) throw new Error('auth-required');
    const id = String(deviceId || '');
    if (!id) throw new Error('no shack named');
    const dev = this._device();
    if (dev.deviceId && id === dev.deviceId) {
      await this.disable({ force: true });
      return { ok: true, state: this.getState() };
    }
    await sync._authedRequest('DELETE', '/v1/cloud-tunnel/shacks/' + encodeURIComponent(id));
    this._log('[cloud-tunnel] removed the Cloud address of another shack (' + id + ')');
    // A slot is free now: the next Enable can give this shack an address.
    if (this._ownAddress && this._ownAddress.state === 'limit') {
      this._ownAddress = null;
      this.emit('change', this.getState());
    }
    return { ok: true, state: this.getState() };
  }

  _spawnCloudflared() {
    if (this._child) return;
    if (!this._tunnelToken) {
      this._log('[cloud-tunnel] _spawnCloudflared skipped — no token');
      return;
    }
    const cfPath = this._getCloudflaredPath && this._getCloudflaredPath();
    if (!cfPath) {
      this._lastError = 'cloudflared binary missing';
      this._setStatus('error');
      return;
    }
    // --protocol http2 pins the tunnel to TCP/TLS instead of QUIC. QUIC's
    // default behavior tears down the control stream when the local box
    // can't service the UDP socket within QUIC's tight latency budget —
    // K3SBP's 2026-06-02 session showed the failure-retry cycle firing
    // every ~30s under sustained VITA-49 audio load. http2 trades ~10–30 ms
    // of stream latency for a connection that survives renderer CPU stalls.
    const cfArgs = ['tunnel', 'run', '--protocol', 'http2', '--token', this._tunnelToken];
    const spawnOpts = { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true };
    // Try the bundled binary; if it fails with an architecture mismatch
    // (EBADARCH/-86 on Mac, ENOEXEC on Linux — the binary's CPU type
    // doesn't match this machine), fall back to a system-installed
    // cloudflared, then give a CLEAR error instead of "Unknown system
    // error -86". N3VD 2026-06-12.
    let lazyCloudflared = null;
    try { lazyCloudflared = require('./cloudflared'); } catch { /* optional */ }
    const tryPaths = [cfPath];
    let child = null;
    let archFailed = false;
    let lastErr = null;
    for (let i = 0; i < tryPaths.length; i++) {
      const p = tryPaths[i];
      this._log(`[cloud-tunnel] spawn ${p} tunnel run --protocol http2 --token <redacted>`);
      try {
        child = this._spawn(p, cfArgs, spawnOpts);
        break;
      } catch (err) {
        lastErr = err;
        if (lazyCloudflared && lazyCloudflared.isArchSpawnError(err)) {
          archFailed = true;
          const sys = lazyCloudflared.findSystemCloudflared && lazyCloudflared.findSystemCloudflared();
          if (sys && !tryPaths.includes(sys)) {
            this._log(`[cloud-tunnel] bundled cloudflared is the wrong CPU arch — trying system binary at ${sys}`);
            tryPaths.push(sys);
            continue;
          }
        }
        break;
      }
    }
    if (!child) {
      if (archFailed || (lazyCloudflared && lazyCloudflared.isArchSpawnError(lastErr))) {
        this._lastError = "The Cloud Tunnel helper (cloudflared) doesn't match this computer's processor. "
          + 'Install it with "brew install cloudflared", or reinstall POTACAT for your Mac\'s chip '
          + '(Apple Silicon vs Intel). If LAN + Tailscale already work for you, you don\'t need the tunnel.';
      } else {
        this._lastError = 'spawn failed: ' + ((lastErr && lastErr.message) || lastErr || 'unknown');
      }
      this._setStatus('error');
      return;
    }
    this._child = child;

    // cloudflared emits its informational lines to stderr (notably
    // "Registered tunnel connection" / "Connection registered"). The
    // exact wording has drifted across versions — match both
    // variants. Stdout is reserved for explicit JSON output modes
    // we don't use.
    const onStderr = (chunk) => {
      const s = chunk.toString('utf8');
      for (const line of s.split(/\r?\n/)) {
        if (!line) continue;
        const kind = CloudTunnelManager._classifyCloudflaredLine(line);
        if (kind === 'registered') {
          this._lastError = '';
          this._restartAttempts = 0;
          this._clearDnsDegraded(); // DNS is clearly working again
          this._setStatus('live');
        } else if (kind === 'dns-error') {
          this._recordDnsError(Date.now());
        }
      }
      // Don't spam the full stderr — pass through compact lines only.
      const compact = s.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ').slice(0, 240);
      if (compact) this._log('[cloudflared] ' + compact);
    };
    child.stderr.on('data', onStderr);
    child.stdout.on('data', () => {}); // drain

    child.on('exit', (code, signal) => {
      this._log(`[cloud-tunnel] cloudflared exited code=${code} signal=${signal}`);
      this._child = null;
      if (this._stopping || !this._enabled) return;
      this._scheduleRestart();
    });
    child.on('error', (err) => {
      this._log('[cloud-tunnel] cloudflared error: ' + (err.message || err));
      // Some Node/macOS versions surface an arch mismatch here (async)
      // rather than as a sync throw above — give the same clear message.
      if (lazyCloudflared && lazyCloudflared.isArchSpawnError(err)) {
        this._lastError = "The Cloud Tunnel helper (cloudflared) doesn't match this computer's processor. "
          + 'Install it with "brew install cloudflared", or reinstall POTACAT for your Mac\'s chip '
          + '(Apple Silicon vs Intel). If LAN + Tailscale already work for you, you don\'t need the tunnel.';
        this._setStatus('error');
      }
    });
  }

  _scheduleRestart() {
    if (this._restartAttempts >= SPAWN_RESTART_MAX) {
      this._lastError = `cloudflared failed to stay up after ${SPAWN_RESTART_MAX} restarts`;
      this._setStatus('error');
      return;
    }
    const delay = Math.min(
      SPAWN_RESTART_BASE_MS * Math.pow(2, this._restartAttempts),
      SPAWN_RESTART_CAP_MS
    );
    this._restartAttempts += 1;
    this._setStatus('reconnecting');
    this._log(`[cloud-tunnel] restart attempt ${this._restartAttempts}/${SPAWN_RESTART_MAX} in ${delay}ms`);
    if (this._restartTimer) clearTimeout(this._restartTimer);
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      this._spawnCloudflared();
    }, delay);
  }

  _killCloudflared() {
    if (!this._child) return;
    try {
      this._child.removeAllListeners();
      // On Windows, kill() sends SIGTERM-equivalent via TerminateProcess
      // (no graceful shutdown). On POSIX, SIGTERM gives cloudflared a
      // moment to close tunnel connections cleanly before we walk away.
      this._child.kill();
    } catch {}
    this._child = null;
  }

  // ── Persistence ───────────────────────────────────────────────────

  _persist() {
    const cfg = {
      enabled: this._enabled,
      cloudHost: this._cloudHost,
      tunnelId: this._tunnelId,
      createdAt: this._createdAt,
    };
    if (this._tunnelToken) {
      const enc = this._encryptToken(this._tunnelToken);
      cfg.tunnelToken = enc.value;
      cfg.tokenEncrypted = enc.encrypted;
    }
    try {
      const tmp = this._configPath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this._configPath);
      // chmod is a no-op on Windows but harmless.
      try { fs.chmodSync(this._configPath, 0o600); } catch {}
    } catch (err) {
      this._log('[cloud-tunnel] persist failed: ' + (err.message || err));
    }
    this.emit('credentials', this.launcherCredentials());
  }

  _wipe() {
    this._enabled = false;
    this._addressGone = false;
    this._perShack = false;
    this._cloudHost = '';
    this._tunnelId = '';
    this._tunnelToken = '';
    this._createdAt = '';
    try {
      if (fs.existsSync(this._configPath)) fs.unlinkSync(this._configPath);
    } catch (err) {
      this._log('[cloud-tunnel] wipe failed: ' + (err.message || err));
    }
    this.emit('credentials', null);
  }

  _encryptToken(plain) {
    if (this._safeStorage && this._safeStorage.isEncryptionAvailable && this._safeStorage.isEncryptionAvailable()) {
      try {
        const buf = this._safeStorage.encryptString(plain);
        return { value: buf.toString('base64'), encrypted: true };
      } catch (err) {
        this._log('[cloud-tunnel] safeStorage.encrypt failed, falling back to plaintext: ' + (err.message || err));
      }
    }
    return { value: plain, encrypted: false };
  }

  _decryptToken(stored, encrypted) {
    if (!stored) return '';
    if (!encrypted) return stored;
    if (this._safeStorage && this._safeStorage.isEncryptionAvailable && this._safeStorage.isEncryptionAvailable()) {
      try {
        return this._safeStorage.decryptString(Buffer.from(stored, 'base64'));
      } catch (err) {
        this._log('[cloud-tunnel] safeStorage.decrypt failed: ' + (err.message || err));
        return '';
      }
    }
    // Persisted as encrypted but safeStorage is no longer available
    // (e.g. user moved profile dir). Caller will need to re-provision.
    return '';
  }

  // ── Internals ─────────────────────────────────────────────────────

  _setStatus(next) {
    if (this._status === next) return;
    // Turning off clears any DNS-degraded state in the same change
    // emit (no separate event) — a stopped tunnel isn't "degraded".
    if (next === 'off' && this._degraded) {
      this._degraded = false;
      this._degradedReason = '';
      this._dnsErrorTimes = [];
    }
    if (next === 'off') this._origin = null; // nothing to be behind
    const prev = this._status;
    this._status = next;
    this._log(`[cloud-tunnel] status ${prev} → ${next}` + (this._lastError ? ` (err: ${this._lastError.slice(0, 80)})` : ''));
    this.emit('change', this.getState());
  }

  // For tests + clean shutdown.
  shutdown() {
    this._stopping = true;
    this._stopClaimPoll();
    this.stopHealthCheck();
    this._killCloudflared();
    if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }
    this.removeAllListeners();
  }

  /**
   * Like shutdown(), but resolves only once the cloudflared child has actually
   * EXITED — not merely been signalled. This matters on Windows during an OTA
   * update: cloudflared.exe lives inside the install tree, and Windows holds an
   * image lock on a running .exe until the process fully exits (TerminateProcess
   * returns before that). If the NSIS installer overwrites the folder while the
   * lock is still held, Windows can only replace the file on the next boot and
   * forces a reboot mid-install (reported on 1.10.1). Awaiting the real exit
   * before quitAndInstall() closes that race. Times out so quit can never hang.
   * @param {number} timeoutMs
   * @returns {Promise<void>}
   */
  shutdownAndWait(timeoutMs = 2500) {
    this._stopping = true;
    this._stopClaimPoll();
    this.stopHealthCheck();
    if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }
    const child = this._child;
    this._child = null;
    if (!child) { this.removeAllListeners(); return Promise.resolve(); }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        try { this.removeAllListeners(); } catch { /* ignore */ }
        resolve();
      };
      try {
        child.removeAllListeners();      // drop the manager's own exit/respawn handlers first
        child.once('exit', finish);      // resolve the instant the image lock will release
        child.once('error', finish);
        child.kill();
      } catch { finish(); return; }
      const t = setTimeout(finish, timeoutMs);
      if (typeof t.unref === 'function') t.unref();
    });
  }
}

module.exports = {
  CloudTunnelManager,
  ADDRESS_GONE_TEXT,
  ACCESS_BACK_TEXT,
  HEALTH_CHECK_INTERVAL_MS,
  SPAWN_RESTART_MAX,
  SPAWN_RESTART_BASE_MS,
  SPAWN_RESTART_CAP_MS,
};
