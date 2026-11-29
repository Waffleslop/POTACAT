'use strict';

const { EventEmitter } = require('events');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const fs = require('fs');
const { cleanAdifFields } = require('./adif-clean');
const CloudRevoked = require('./cloud-revoked');
const CloudHeld = require('./cloud-held');

// A Cloud request that has not finished in this long is destroyed and rejected.
const REQUEST_DEADLINE_MS = 120000;
// A sync is many requests (push batches, pull pages); one still running after
// this long is stuck, and the skipped ticks behind it say so once.
const SYNC_STUCK_AFTER_MS = 10 * 60 * 1000;

/**
 * CloudSyncClient - Handles bidirectional sync between POTACAT and the cloud.
 *
 * Follows the same patterns as lib/sota.js (EventEmitter, _ensureAuth, token refresh)
 * and lib/qrz.js (raw https.request).
 *
 * Events:
 *   'status'  (status: 'idle'|'syncing'|'synced'|'error', detail?: string)
 *   'progress' (phase: 'push'|'pull'|'upload', current: number, total: number)
 *   'device-revoked' (err) - once per client: Cloud answered 401 device_revoked
 *              (this computer was removed from the account). Both tokens are
 *              already gone from this client; the owner signs the app out.
 */
class CloudSyncClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this._apiBase = options.apiBase || 'https://api.potacat.com';
    this._accessToken = options.accessToken || null;
    this._refreshToken = options.refreshToken || null;
    // Trust a provided access token indefinitely — expiry is handled
    // REACTIVELY: server 401s surface as AUTH_EXPIRED and the callers
    // (_authedRequest, downloadAdif) refresh + retry once. _tokenExpiry
    // only goes short (1 min) as a backoff after a FAILED refresh.
    this._tokenExpiry = options.accessToken ? Date.now() + (364 * 24 * 60 * 60 * 1000) : 0;
    this._deviceId = options.deviceId || null;
    this._lastSyncTimestamp = options.lastSyncTimestamp || null;
    this._syncing = false;
    this._syncStartedAt = 0;
    this._stuckReported = false;
    // A request that has not finished within this many ms is destroyed and
    // rejected, however slowly bytes trickle in (the 60 s idle timeout alone
    // never fires on a trickle), so no request can hold _syncing for good.
    this._requestDeadlineMs = options.requestDeadlineMs || REQUEST_DEADLINE_MS;
    this._syncTimer = null;
    this._onTokenRefresh = options.onTokenRefresh || null; // callback to persist new tokens
    // Set by a device_revoked answer (lib/cloud-revoked.js): no further call
    // leaves this client until a sign-in hands it new tokens.
    this._revoked = null;
  }

  // ── Configuration ────────────────────────────────────────────────

  configure(opts) {
    if (opts.apiBase) this._apiBase = opts.apiBase;
    if (opts.accessToken) {
      this._accessToken = opts.accessToken;
      this._tokenExpiry = Date.now() + (364 * 24 * 60 * 60 * 1000);
      this._revoked = null; // a fresh sign-in
    }
    if (opts.refreshToken) this._refreshToken = opts.refreshToken;
    if (opts.deviceId) this._deviceId = opts.deviceId;
    if (opts.lastSyncTimestamp !== undefined) this._lastSyncTimestamp = opts.lastSyncTimestamp;
    if (opts.onTokenRefresh) this._onTokenRefresh = opts.onTokenRefresh;
  }

  // ── Auth ──────────────────────────────────────────────────────────

  async _ensureAuth() {
    if (this._revoked) throw this._revoked;
    if (!this._accessToken && !this._refreshToken) throw new Error('Not authenticated');

    // If we have an access token and it hasn't expired, we're good
    if (this._accessToken && this._tokenExpiry > 0 && Date.now() < this._tokenExpiry) return;

    // If in backoff period (after a failed refresh), don't spam
    if (!this._accessToken && this._tokenExpiry > 0 && Date.now() < this._tokenExpiry) {
      throw new Error('Not authenticated');
    }

    // Otherwise try to refresh
    if (this._refreshToken) {
      await this._refreshTokens();
      return;
    }

    throw new Error('Not authenticated');
  }

  async _refreshTokens() {
    try {
      const result = await this._post('/v1/auth/refresh', {
        refreshToken: this._refreshToken,
        deviceId: this._deviceId,
      }, true); // skipAuth = true

      this._accessToken = result.accessToken;
      this._refreshToken = result.refreshToken;
      // Trust the fresh token until the next 401 (reactive refresh —
      // see the _tokenExpiry note in the constructor).
      this._tokenExpiry = Date.now() + (364 * 24 * 60 * 60 * 1000);

      // The refresh response carries a fresh `user` too — hand it over so
      // the cached profile (callsign, trial dates) doesn't stay frozen at
      // whatever it was at sign-in.
      if (this._onTokenRefresh) {
        this._onTokenRefresh(this._accessToken, this._refreshToken, result.user || null);
      }
    } catch (err) {
      // Removed from the account: the refresh token is dead for good, so it
      // is dropped (never retried) and the owner signs the app out.
      if (CloudRevoked.isDeviceRevoked(err)) throw err;
      // Don't wipe tokens on refresh failure -- keep refresh token so we can retry later.
      // Just clear the access token and set a backoff so we don't spam.
      this._accessToken = null;
      this._tokenExpiry = Date.now() + 60000; // back off 1 minute before retrying
      throw new Error('Token refresh failed: ' + err.message);
    }
  }

  // ── HTTP helpers (matching lib/qrz.js pattern) ────────────────────

  _request(method, path, body, skipAuth = false) {
    return new Promise((resolveOnce, rejectOnce) => {
      // Settle exactly once, whichever of end / aborted / error / close /
      // the deadline comes first.
      let settled = false;
      let deadline = null;
      const resolve = (v) => { if (settled) return; settled = true; clearTimeout(deadline); resolveOnce(v); };
      const reject = (e) => { if (settled) return; settled = true; clearTimeout(deadline); rejectOnce(e); };
      const parsed = new URL(this._apiBase + path);
      const transport = parsed.protocol === 'https:' ? https : http;
      const headers = { Accept: 'application/json' };

      if (!skipAuth && this._accessToken) {
        headers['Authorization'] = `Bearer ${this._accessToken}`;
      }

      let bodyStr;
      if (body != null) {
        bodyStr = typeof body === 'string' ? body : JSON.stringify(body);
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(bodyStr);
      }

      const options = {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method,
        headers,
      };

      const req = transport.request(options, (res) => {
        let data = '';
        let ended = false;
        res.on('data', (chunk) => { data += chunk; });
        // The connection dropped mid-reply: without these the promise never
        // settled and sync() stayed "in flight" until a restart.
        res.on('aborted', () => reject(new Error('POTACAT cloud connection lost mid-reply')));
        res.on('error', (err) => reject(new Error('POTACAT cloud connection lost mid-reply: ' + (err && err.message))));
        res.on('close', () => { if (!ended) reject(new Error('POTACAT cloud connection closed before the reply finished')); });
        res.on('end', () => {
          ended = true;
          // 5xx handling. Two sources: (a) the gateway (nginx 502/503/504)
          // when the API is down — body is HTML, not JSON; (b) the API
          // route itself catching its own error and returning JSON like
          // `{ error: 'provision_failed', message: '<actual reason>' }`.
          // (b) is the more useful case for diagnosing intermittent
          // provision/sync failures, so we try JSON first and only fall
          // back to the generic copy when the body is not JSON.
          if (res.statusCode >= 500 && res.statusCode < 600) {
            const gatewayLabel = res.statusCode === 503 ? 'temporarily unavailable'
                       : res.statusCode === 502 ? 'gateway error'
                       : res.statusCode === 504 ? 'gateway timeout'
                       : 'error';
            try {
              const parsed = JSON.parse(data);
              const detail = parsed && (parsed.message || parsed.error);
              if (detail) {
                reject(new Error(`POTACAT cloud error (HTTP ${res.statusCode}): ${detail}`));
                return;
              }
            } catch {}
            reject(new Error(`POTACAT cloud is ${gatewayLabel} (HTTP ${res.statusCode}). Please try again in a few minutes — if it keeps happening, email casey@potacat.com.`));
            return;
          }
          // 401 device_revoked, from any route, the refresh included
          // (skipAuth): this computer is signed out.
          if (CloudRevoked.classifyCloudResponse(res.statusCode, data) === CloudRevoked.DEVICE_REVOKED) {
            reject(this._markRevoked(data));
            return;
          }
          try {
            const result = JSON.parse(data);
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve(result);
            } else if (res.statusCode === 401 && !skipAuth) {
              // The message stays AUTH_EXPIRED (callers refresh on it); the
              // body rides along, because a 401 can also be Cloud refusing a
              // pairing code (token_unknown/used/expired), whose message and
              // hint the sign-in page shows (lib/cloud-pair-verify.js).
              const authErr = new Error('AUTH_EXPIRED');
              authErr.status = 401;
              authErr.body = (result && typeof result === 'object') ? result : {};
              reject(authErr);
            } else {
              // Server errors are `{ error: <code>, message?: <human text> }`.
              // The message is what the user should read (no_callsign →
              // "Add it in Settings › Cloud"); the code rides on err.code for
              // callers that branch on it. Only the bare code used to survive.
              const body = (result && typeof result === 'object') ? result : {};
              const err = new Error(body.message || body.error || `HTTP ${res.statusCode}`);
              if (body.error) err.code = body.error;
              err.status = res.statusCode;
              err.body = body;
              reject(err);
            }
          } catch {
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve(data);
            } else {
              reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
            }
          }
        });
      });

      req.on('error', reject);
      req.setTimeout(60000, () => {
        req.destroy(new Error('Request timeout'));
      });
      deadline = setTimeout(() => {
        const err = new Error(`POTACAT cloud request did not finish within ${Math.round(this._requestDeadlineMs / 1000)} s`);
        reject(err);
        req.destroy(err);
      }, this._requestDeadlineMs);
      if (deadline.unref) deadline.unref();
      if (bodyStr) req.write(bodyStr);
      req.end();
    });
  }

  /**
   * Cloud said device_revoked: drop both tokens on this client, refuse every
   * later call without touching the network, and tell the owner once.
   * @returns {Error} the error the call rejects with
   */
  _markRevoked(body) {
    const first = !this._revoked;
    const err = CloudRevoked.deviceRevokedError(body);
    if (first) this._revoked = err;
    this._accessToken = null;
    this._refreshToken = null;
    this._tokenExpiry = 0;
    this.stopInterval();
    if (first) {
      try { this.emit('device-revoked', err); } catch (e) { console.error('device-revoked listener failed:', e && e.message); }
    }
    return err;
  }

  get revoked() {
    return !!this._revoked;
  }

  async _get(path, skipAuth = false) {
    return this._request('GET', path, null, skipAuth);
  }

  async _post(path, body, skipAuth = false) {
    return this._request('POST', path, body, skipAuth);
  }

  async _put(path, body, skipAuth = false) {
    return this._request('PUT', path, body, skipAuth);
  }

  /**
   * Make an authenticated request with auto-retry on token expiration.
   */
  async _authedRequest(method, path, body) {
    await this._ensureAuth();
    try {
      return await this._request(method, path, body);
    } catch (err) {
      if (err.message === 'AUTH_EXPIRED' && this._refreshToken) {
        await this._refreshTokens();
        return this._request(method, path, body);
      }
      throw err;
    }
  }

  // ── Sync operations ───────────────────────────────────────────────

  /**
   * Push local changes to the server, 200 per request.
   *
   * The server resolves EVERY change it is sent (each lands in exactly one of
   * accepted/conflicts, routes/sync.js) and commits each request as its own
   * transaction. So once a batch returns, all of its entries are done with:
   * `onBatch(batch, result)` lets the caller retire them right then, and a
   * failure on batch 3 no longer re-sends batches 1 and 2.
   *
   * @param {Array} changes - journal entries [{ uuid, action, adifFields, version }]
   * The reply's `held` list (deletes the Cloud is holding for the member to
   * review, lib/cloud-held.js) is collected and returned; it changes nothing
   * here — the batch is retired whatever the lists say.
   *
   * @param {(batch: Array, result: {accepted, conflicts}) => (void|Promise)} [onBatch] awaited;
   *   a throw stops the push before the next batch
   * @returns {object} { accepted: [uuid], conflicts: [...], held: [uuid] }
   */
  async push(changes, onBatch) {
    if (!changes || changes.length === 0) return { accepted: [], conflicts: [], held: [] };

    const batches = [];
    for (let i = 0; i < changes.length; i += 200) {
      batches.push(changes.slice(i, i + 200));
    }

    const allAccepted = [];
    const allConflicts = [];
    const allHeld = [];

    for (let i = 0; i < batches.length; i++) {
      // Cleaned on the way out as well as at write time: a journal entry
      // written before the clean (or by an older build) would otherwise
      // 500 the batch for ever (lib/adif-clean.js).
      const batch = batches[i].map((c) => ({
        uuid: c.uuid,
        adifFields: cleanAdifFields(c.adifFields),
        version: c.version,
        isDeleted: c.action === 'delete',
      }));

      const result = await this._authedRequest('POST', '/v1/sync/push', {
        deviceId: this._deviceId,
        changes: batch,
      });

      const accepted = result.accepted || [];
      const conflicts = result.conflicts || [];
      allAccepted.push(...accepted);
      allConflicts.push(...conflicts);
      allHeld.push(...CloudHeld.heldFromPush(result));
      if (onBatch) await onBatch(batches[i], { accepted, conflicts });

      this.emit('progress', 'push', i + 1, batches.length);
    }

    return { accepted: allAccepted, conflicts: allConflicts, held: allHeld };
  }

  // ── Held deletes (Cloud handoff 2026-11-26, lib/cloud-held.js) ──────

  /** GET /v1/sync/held: { held: [...], total }. */
  async getHeld(limit = CloudHeld.LIST_LIMIT) {
    const n = Math.max(1, Math.min(Math.floor(Number(limit) || CloudHeld.LIST_LIMIT), 5000));
    return this._authedRequest('GET', `/v1/sync/held?limit=${n}`);
  }

  /**
   * POST /v1/sync/held/resolve, in chunks of at most 5000 uuids.
   * Only `delete` and `keep` (lib/cloud-held.js ACTIONS).
   * @returns {{ resolved: string[], action: string }}
   */
  async resolveHeld(action, sel) {
    const resolved = [];
    for (const body of CloudHeld.resolveBodies(action, sel)) {
      const res = await this._authedRequest('POST', '/v1/sync/held/resolve', body);
      for (const u of (res && Array.isArray(res.resolved)) ? res.resolved : []) resolved.push(String(u));
    }
    return { resolved, action };
  }

  /**
   * Pull remote changes from the server.
   * @returns {Array} Array of { uuid, adifFields, version, isDeleted, updatedAt }
   */
  async pull() {
    const { qsos, through } = await this._pullPages();
    if (through) this._lastSyncTimestamp = through;
    return qsos;
  }

  /**
   * Fetch every page since the cursor WITHOUT moving it. `through` is where
   * the cursor goes once the rows are safely merged: sync() moves it only
   * after onPulled resolved, so a merge that fails re-pulls the same rows.
   */
  async _pullPages() {
    const allQsos = [];
    let cursor = null;
    let page = 0;

    do {
      let path = `/v1/sync/pull?limit=500&deviceId=${encodeURIComponent(this._deviceId || '')}`;
      if (this._lastSyncTimestamp) {
        path += `&since=${encodeURIComponent(this._lastSyncTimestamp)}`;
      }
      if (cursor) {
        path += `&cursor=${encodeURIComponent(cursor)}`;
      }

      const result = await this._authedRequest('GET', path);
      allQsos.push(...(result.qsos || []));
      cursor = result.cursor;
      page++;

      this.emit('progress', 'pull', allQsos.length, allQsos.length + (result.hasMore ? 500 : 0));

      if (!result.hasMore) break;
    } while (cursor);

    const through = allQsos.length > 0 ? allQsos[allQsos.length - 1].updatedAt : null;
    return { qsos: allQsos, through };
  }

  // ── Device registry (desktop-to-desktop initiative, v1.9) ──────────
  //
  // Backs the Cloud-attested pairing flow. The shack registers itself
  // here so signed-in laptops on the same account can find it without
  // QR scans. The laptop registers itself too — so the shack can
  // verify pairToken redemption is account-attested. See
  // potacat-cloudlog/routes/devices.js + docs/remote-desktop-plan.md.

  async registerDevice(payload) {
    await this._ensureAuth();
    return this._request('POST', '/v1/devices', payload);
  }

  async listDevices(type) {
    await this._ensureAuth();
    const qs = type ? ('?type=' + encodeURIComponent(type)) : '';
    return this._request('GET', '/v1/devices' + qs);
  }

  async authorizePair(shackId, payload) {
    await this._ensureAuth();
    return this._request('POST', '/v1/devices/' + encodeURIComponent(shackId) + '/authorize', payload);
  }

  async verifyPairToken(token, shackDeviceId) {
    await this._ensureAuth();
    return this._request('POST', '/v1/devices/pair-tokens/verify', { token, shackDeviceId });
  }

  // body: { appVersion } from lib/cloud-device-version.js (Cloud ask 2026-11-26).
  async heartbeatDevice(deviceId, body) {
    await this._ensureAuth();
    return this._request('POST', '/v1/devices/' + encodeURIComponent(deviceId) + '/heartbeat', body || {});
  }

  async revokeDevice(deviceId) {
    await this._ensureAuth();
    return this._request('DELETE', '/v1/devices/' + encodeURIComponent(deviceId));
  }

  // --- Public API keys (Settings > Cloud > API keys) ---
  // JWT-authenticated like everything else here; an API key itself can never
  // mint keys. Shapes: potacat-cloudlog
  // CLOUD_TO_DESKTOP_HANDOFF_2026-10-20_PUBLIC_API_REPLY.md §1. Errors keep
  // the server's code (callsign_required, too_many_keys, validation_error)
  // on err.code so the card can branch on it.

  async listApiKeys() {
    await this._ensureAuth();
    return this._request('GET', '/v1/api-keys');
  }

  async createApiKey(body) {
    await this._ensureAuth();
    return this._request('POST', '/v1/api-keys', body);
  }

  async revokeApiKey(id) {
    await this._ensureAuth();
    return this._request('DELETE', '/v1/api-keys/' + encodeURIComponent(id));
  }

  // Embeddable Widgets consent (Phase 2 reply §3): users.embed_public.
  // Off = widgets say "turned off by its owner", publishable keys get 403.
  async getEmbedSettings() {
    await this._ensureAuth();
    return this._request('GET', '/v1/embed-settings');
  }

  async putEmbedSettings(isPublic) {
    await this._ensureAuth();
    return this._request('PUT', '/v1/embed-settings', { public: !!isPublic });
  }

  // Settings > Cloud > Delete account: Cloud emails a one-time link; nothing
  // is deleted until the member confirms on the web page.
  async requestAccountDeletion() {
    return this._authedRequest('POST', '/v1/account/deletion-request', null);
  }

  /**
   * Bulk upload QSOs for initial onboarding.
   * @param {Array} qsos - Array of { uuid, adifFields }
   * @param {function} onProgress - Progress callback (imported, total)
   * @returns {object} { imported, duplicates }
   */
  async bulkUpload(qsos, onProgress) {
    let totalImported = 0;
    let totalDuplicates = 0;
    // 250 / chunk (down from 500) — KK4DF reported ECONNRESET / SSL
    // bad_record_mac on a 12,933-QSO upload, classic large-payload-flaky-
    // mid-stream symptom. Smaller chunks reduce per-request time and the
    // odds of any one chunk hitting a stale keep-alive / middlebox idle
    // timeout. Retry below covers the rest.
    const chunkSize = 250;
    const totalChunks = Math.ceil(qsos.length / chunkSize);

    for (let i = 0; i < qsos.length; i += chunkSize) {
      const chunk = qsos.slice(i, i + chunkSize).map((q) => (q && q.adifFields ? { ...q, adifFields: cleanAdifFields(q.adifFields) } : q));
      const chunkNum = Math.floor(i / chunkSize) + 1;

      // Retry transport-level failures up to 3 times with exponential
      // backoff. Don't retry on auth errors (token won't get less expired)
      // or on 4xx (the chunk itself is rejected — retrying just hits the
      // same wall and burns time on a 12k-QSO upload). Server outages
      // (5xx) and network blips (ECONNRESET, SSL alerts, timeouts) are
      // exactly the cases where retry succeeds.
      let result = null;
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          result = await this._authedRequest('POST', '/v1/sync/bulk-upload', {
            qsos: chunk,
          });
          break;
        } catch (err) {
          lastErr = err;
          const msg = err && err.message ? err.message : String(err);
          if (msg === 'AUTH_EXPIRED') throw err;
          if (CloudRevoked.isDeviceRevoked(err)) throw err; // signed out: never retried
          if (/^HTTP 4\d\d/.test(msg)) throw err;
          // Transport / 5xx — back off and retry
          const wait = 1000 * Math.pow(3, attempt); // 1s, 3s, 9s
          this.emit('progress', 'upload-retry', chunkNum, totalChunks);
          await new Promise((r) => setTimeout(r, wait));
        }
      }
      if (!result) {
        const msg = lastErr && lastErr.message ? lastErr.message : 'unknown error';
        throw new Error(`Upload stopped at chunk ${chunkNum} of ${totalChunks} (${totalImported} of ${qsos.length} QSOs uploaded so far). ${msg}. Click Initial Upload again — already-uploaded QSOs will be detected as duplicates and skipped, so progress is not lost.`);
      }

      totalImported += result.imported || 0;
      totalDuplicates += result.duplicates || 0;

      this.emit('progress', 'upload', chunkNum, totalChunks);
      if (onProgress) onProgress(totalImported, qsos.length);
    }

    return { imported: totalImported, duplicates: totalDuplicates };
  }

  /**
   * Which of these uuids does the cloud NOT hold for this account?
   * POST /v1/sync/missing, 5000 per request (cloud handoff 2026-09-18).
   * A soft-deleted row counts as held — a tombstone is the server's truth,
   * and re-uploading would resurrect a QSO deleted on another device.
   * Malformed uuids 400 the whole batch, so callers filter first.
   *
   * @param {string[]} uuids
   * @returns {Promise<Set<string>>} lower-cased uuids with no row
   */
  async checkMissing(uuids) {
    const missing = new Set();
    for (let i = 0; i < uuids.length; i += 5000) {
      const res = await this._authedRequest('POST', '/v1/sync/missing', { uuids: uuids.slice(i, i + 5000) });
      for (const u of (res && res.missing) || []) missing.add(String(u).toLowerCase());
    }
    return missing;
  }

  /**
   * Full sync cycle: push local changes, then pull remote changes.
   * @param {object} journal - SyncJournal instance
   * @param {object} callbacks - { onPulled(qsos), onConflicts(conflicts), onSynced(summary) }
   * @returns {object} { pushed, pulled, conflicts }
   */
  async sync(journal, callbacks = {}) {
    if (this._syncing) {
      // Skipped ticks used to be silent; one that has been skipping far too
      // long says so once (status 'error' reaches the session log).
      const runningMs = Date.now() - this._syncStartedAt;
      if (this._syncStartedAt && runningMs > SYNC_STUCK_AFTER_MS && !this._stuckReported) {
        this._stuckReported = true;
        this.emit('status', 'error', `the previous sync is still running after ${Math.round(runningMs / 60000)} min; this one was skipped`);
      }
      return { pushed: 0, pulled: 0, conflicts: 0, skipped: true };
    }
    this._syncing = true;
    this._syncStartedAt = Date.now();
    this._stuckReported = false;
    this.emit('status', 'syncing');

    try {
      // Phase 1: Push local changes
      let pushed = 0;
      let conflicts = 0;
      let held = [];
      if (journal.hasPending) {
        const pushResult = await this.push(journal.getAll(), async (batch, result) => {
          pushed += result.accepted.length;
          conflicts += result.conflicts.length;
          // The server's copy wins a conflict; the merge is awaited BEFORE the
          // entries are retired, so a merge that throws leaves them to be
          // pushed again and the cycle ends as an error (onSynced skipped).
          if (result.conflicts.length > 0 && callbacks.onConflicts) {
            await callbacks.onConflicts(result.conflicts);
          }
          journal.removeEntries(batch);
        });
        held = (pushResult && pushResult.held) || [];
      }

      // Phase 2: Pull remote changes
      // The cursor moves only after the merge resolved: a merge that throws
      // leaves it where it was (the next cycle asks for the same rows) and
      // the cycle ends as an error, so onSynced never saves a moved cursor.
      const { qsos: pulledQsos, through } = await this._pullPages();

      if (pulledQsos.length > 0 && callbacks.onPulled) {
        await callbacks.onPulled(pulledQsos);
      }
      if (through) this._lastSyncTimestamp = through;

      this.emit('status', 'synced');
      const summary = { pushed, pulled: pulledQsos.length, conflicts };
      if (held.length) summary.held = held.length;
      if (callbacks.onSynced) callbacks.onSynced(summary);
      return summary;
    } catch (err) {
      this.emit('status', 'error', err.message);
      throw err;
    } finally {
      this._syncing = false;
    }
  }

  // ── Sync status ───────────────────────────────────────────────────

  async getStatus() {
    return this._authedRequest('GET', `/v1/sync/status?deviceId=${encodeURIComponent(this._deviceId || '')}`);
  }

  // ── Subscription ──────────────────────────────────────────────────

  async getSubscriptionStatus() {
    return this._authedRequest('GET', '/v1/subscription/status');
  }

  async verifySubscription() {
    return this._authedRequest('POST', '/v1/subscription/verify');
  }

  // ── Account ───────────────────────────────────────────────────────

  async getMe() {
    return this._authedRequest('GET', '/v1/auth/me');
  }

  /**
   * Set or change the callsign on the Cloud account. The server enforces
   * uniqueness (409 callsign_taken) and one change per 30 days (429
   * callsign_change_limited). Resolves { user, trialGranted }.
   */
  async setCallsign(callsign) {
    return this._authedRequest('PUT', '/v1/auth/callsign', { callsign });
  }

  // ── Export ─────────────────────────────────────────────────────────

  /**
   * Download the user's entire cloud log as an ADIF file.
   *
   * Auth note: the export endpoint is deliberately auth-only on the
   * server (data portability — works with a lapsed subscription), so a
   * 401 here only ever means an expired/invalid access token. Like
   * _authedRequest, we refresh + retry once. The download streams to
   * `<destPath>.download` and renames into place on success — ADIF has
   * no footer, so a mid-stream disconnect would otherwise leave a
   * silently truncated log at the user's chosen path.
   *
   * @param {string} destPath - Local file path to save the ADIF
   */
  async downloadAdif(destPath) {
    await this._ensureAuth();
    try {
      return await this._downloadAdifOnce(destPath);
    } catch (err) {
      if (err.message === 'AUTH_EXPIRED' && this._refreshToken) {
        await this._refreshTokens();
        return this._downloadAdifOnce(destPath);
      }
      throw err;
    }
  }

  _downloadAdifOnce(destPath) {
    return new Promise((resolve, reject) => {
      const tmpPath = destPath + '.download';
      const cleanup = () => { try { fs.unlinkSync(tmpPath); } catch { /* already gone */ } };

      const parsed = new URL(this._apiBase + '/v1/sync/export/adif');
      const transport = parsed.protocol === 'https:' ? https : http;

      const options = {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname,
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this._accessToken}`,
        },
      };

      const req = transport.request(options, (res) => {
        if (res.statusCode !== 200) {
          let data = '';
          res.on('data', (chunk) => { data += chunk; });
          // 404 = account deleted server-side (doc: "User not found") —
          // distinguishable so the UI can prompt a re-sign-in instead of
          // showing a generic failure.
          res.on('end', () => reject(
            CloudRevoked.classifyCloudResponse(res.statusCode, data) === CloudRevoked.DEVICE_REVOKED ? this._markRevoked(data) : new Error(
            res.statusCode === 401 ? 'AUTH_EXPIRED'
              : res.statusCode === 404 ? 'ACCOUNT_NOT_FOUND'
                : `Export failed: HTTP ${res.statusCode}`)));
          return;
        }

        const ws = fs.createWriteStream(tmpPath);
        let failed = false;
        const fail = (err) => {
          if (failed) return;
          failed = true;
          try { ws.destroy(); } catch { /* ignore */ }
          cleanup();
          reject(err);
        };
        res.pipe(ws);
        // 'aborted' fires when the server drops mid-stream WITHOUT a
        // proper close frame — pipe() alone would leave a truncated file
        // and our 'finish' may still fire on some Node versions.
        res.on('aborted', () => fail(new Error('Export interrupted — connection lost mid-download')));
        res.on('error', fail);
        ws.on('error', fail);
        ws.on('finish', () => {
          if (failed) return;
          try {
            fs.renameSync(tmpPath, destPath);
            resolve(destPath);
          } catch (err) {
            fail(err);
          }
        });
      });

      req.on('error', (err) => { cleanup(); reject(err); });
      req.setTimeout(120000, () => {
        req.destroy(new Error('Export timeout'));
      });
      req.end();
    });
  }

  // ── Background sync timer ─────────────────────────────────────────

  startInterval(seconds, journal, callbacks) {
    this.stopInterval();
    this._syncTimer = setInterval(async () => {
      try {
        await this.sync(journal, callbacks);
      } catch (err) {
        console.error('Cloud sync interval error:', err.message);
      }
    }, seconds * 1000);
  }

  stopInterval() {
    if (this._syncTimer) {
      clearInterval(this._syncTimer);
      this._syncTimer = null;
    }
  }

  get isSyncing() {
    return this._syncing;
  }

  /** Forget the pull cursor: the next pull is the account's whole history. */
  resetPullCursor() {
    this._lastSyncTimestamp = null;
  }

  get lastSyncTimestamp() {
    return this._lastSyncTimestamp;
  }
}

module.exports = CloudSyncClient;
