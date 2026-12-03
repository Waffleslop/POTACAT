// QRZ.com XML API client — callsign lookup with session management and caching
const https = require('https');
const { baseCall } = require('../renderer/jtcat-parser'); // shared with every window

const BASE_URL = 'https://xmldata.qrz.com/xml/current/';
const AGENT = 'POTACAT/0.9';
const LOGIN_BACKOFF_MS = 5 * 60 * 1000; // 5 minutes after auth failure
const LOOKUP_DELAY_MS = 250; // delay between sequential lookups, and between request starts in the queue
// The lookup queue (CQ WW CW review, 2026-11-25): spot bursts in a contest put
// dozens of new calls a second through lookup(), each on the operator's own
// QRZ.com account. At most LOOKUP_CONCURRENCY run at once, starts are at least
// LOOKUP_DELAY_MS apart, and at most LOOKUP_QUEUE_MAX wait; past that the oldest
// spot-placement lookup is dropped. Lookups the operator asked for are never dropped.
const LOOKUP_CONCURRENCY = 2;
const LOOKUP_QUEUE_MAX = 200;
// A network error or timeout is remembered this long for spot lookups, so one
// call is not asked again on every spot. Separate from the not-found cache.
const LOOKUP_FAIL_MS = 2 * 60 * 1000;
// Bumped when parseQrzCallsign() keeps more fields, so lookupDetails() refreshes
// a record cached (on disk too) before them.
const DETAIL_VERSION = 2;
// A call QRZ gave nothing for (not found, or an error page) stays null in the
// cache for spot lookups. Contact details is the operator asking about one
// station, so it asks QRZ again once this long has passed (logbook QRZ, 2026-12-02).
const DETAIL_NULL_RETRY_MS = 10 * 60 * 1000;

/**
 * Normalize a name field from QRZ. Some operators have their first/last
 * name on QRZ as ALL CAPS ("CASEY") which looks shouty in the spot table
 * and on the phone. Convert those to title case ("Casey").
 *
 * Rules:
 *   - Trim + drop a trailing single-letter middle initial ("Larry P" → "Larry")
 *   - If the name is fully uppercase OR fully lowercase, title-case it
 *     across word boundaries — including hyphens and apostrophes — so
 *     "MARY-ANN" → "Mary-Ann" and "O'BRIEN" → "O'Brien"
 *   - If the name has any mixed case ("McDonald", "O'Brien", "diSilva"),
 *     leave it alone — the operator typed it that way deliberately
 *
 * Source-of-truth normalization happens here in the QRZ client so every
 * consumer (spot table, ECHOCAT phone, ADIF logger, voice macros) gets
 * clean names without each one having to remember to call this.
 */
function cleanQrzName(raw) {
  if (!raw) return '';
  const parts = String(raw).trim().split(/\s+/);
  if (parts.length > 1 && /^[A-Za-z]\.?$/.test(parts[parts.length - 1])) parts.pop();
  const joined = parts.join(' ');
  const hasLower = /[a-z]/.test(joined);
  const hasUpper = /[A-Z]/.test(joined);
  if (hasLower && hasUpper) return joined;
  return joined.toLowerCase().replace(/(^|[\s\-'])([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase());
}

class QrzClient {
  constructor() {
    this._sessionKey = null;
    this._username = null;
    this._password = null;
    this._cache = new Map(); // callsign -> { fname, name, state, country, addr2 }
    this._pending = new Map(); // callsign -> Promise (dedup in-flight lookups)
    this._loggedIn = false;
    this._loginFailed = false; // true after bad credentials — suppresses retries
    this._loginFailedAt = 0;   // timestamp of last login failure
    this._loginError = '';     // last login error message
    this._subExp = '';         // QRZ XML subscription expiry (e.g. "2026-12-31" or "non-subscriber")
    this._onLog = null;        // optional user-visible log sink (CAT log) — see setLogger()
    this._qHigh = [];          // queued lookups the operator asked for: { call, resolve }
    this._qLow = [];           // queued spot-placement lookups (priority 'low')
    this._inFlight = 0;        // lookups past the queue, not yet settled
    this._lastStart = 0;       // when the last queued lookup started
    this._pumpTimer = null;    // waits out LOOKUP_DELAY_MS before the next start
    this._loginPromise = null; // the one login() every concurrent lookup waits on
    this._failedAt = new Map(); // callsign -> time of a network error or timeout
    this._nullAt = new Map();   // callsign -> when QRZ last gave nothing for it (see DETAIL_NULL_RETRY_MS)
  }

  /**
   * Route login outcomes to a user-visible log (the CAT log panel). Without
   * this, XML login failures only hit console.error and a user with wrong
   * credentials / no subscription sees lookups silently do nothing
   * (KJ5BYZ 2026-07-17 — "what else could I be doing wrong?" with no error
   * surface anywhere, not even in a bug report).
   */
  setLogger(fn) { this._onLog = typeof fn === 'function' ? fn : null; }

  /**
   * Configure credentials. Call this when settings change.
   * Clears the session so next lookup triggers a fresh login.
   */
  configure(username, password) {
    if (username === this._username && password === this._password) return;
    this._username = username;
    this._password = password;
    this._sessionKey = null;
    this._loggedIn = false;
    this._loginFailed = false;
    this._loginFailedAt = 0;
    this._loginError = '';
    this._subExp = '';
  }

  get configured() {
    return !!(this._username && this._password);
  }

  /**
   * Clear the login-failure backoff without touching credentials. Called on
   * an explicit Settings save: configure() early-returns when creds are
   * unchanged (keeping the backoff), but a deliberate re-save is user intent
   * to retry NOW — the backoff exists to stop automated lookup retries from
   * hammering QRZ, not to block the operator.
   */
  retryNow() {
    this._loginFailed = false;
    this._loginFailedAt = 0;
  }

  /**
   * Login to QRZ and obtain a session key.
   */
  async login() {
    if (!this._username || !this._password) {
      throw new Error('QRZ credentials not configured');
    }

    // If login previously failed with bad credentials, enforce backoff
    if (this._loginFailed && Date.now() - this._loginFailedAt < LOGIN_BACKOFF_MS) {
      throw new Error(`QRZ login suppressed — ${this._loginError} (retry in ${Math.ceil((LOGIN_BACKOFF_MS - (Date.now() - this._loginFailedAt)) / 60000)}m)`);
    }

    // QRZ's legacy XML endpoint compares the password WITHOUT standard
    // percent-decoding: a space sent as %20 (correct per spec) arrives as
    // the literal three characters "%20" and fails, and a real '%' sent as
    // %25 fails the same way (QRZ's own password-change page trips on it).
    // Try the spec-correct encoding first, then a legacy variant with the
    // space as '+' and '%' left raw — if the second succeeds, the operator
    // logs a line proving where the fault lives.
    const variants = [enc(this._password)];
    if (/[ %]/.test(this._password)) variants.push(encQrzLegacy(this._password));
    let xml = null, key = null, error = null;
    for (const pw of variants) {
      const params = `username=${enc(this._username)}&password=${pw}&agent=${enc(AGENT)}`;
      try {
        xml = await httpGet(`${BASE_URL}?${params}`);
      } catch (err) {
        throw new Error('QRZ login network error: ' + err.message);
      }
      key = extractTag(xml, 'Key');
      error = extractTag(xml, 'Error');
      if (key) {
        if (pw !== variants[0] && this._onLog) {
          this._onLog('[QRZ] Login succeeded using legacy password encoding — the QRZ XML API does not percent-decode passwords (space/% are compared literally). No action needed.');
        }
        break;
      }
    }
    if (!key) {
      // Credential errors — set backoff to prevent hammering
      this._loginFailed = true;
      this._loginFailedAt = Date.now();
      this._loginError = error || 'no session key returned';
      this._sessionKey = null;
      // QRZ's server currently mishandles '%' in passwords (it also breaks
      // QRZ's own password-change page). POTACAT URL-encodes correctly, so
      // there's nothing to fix here — just point the user at the cause.
      const hint = /[ %]/.test(this._password)
        ? ' — note: the QRZ XML API mishandles passwords containing spaces or "%" (both encodings were tried); changing your QRZ password to avoid them resolves it'
        : '';
      console.error(`[QRZ] Login failed: ${this._loginError} — suppressing retries for ${LOGIN_BACKOFF_MS / 60000}m`);
      if (this._onLog) {
        this._onLog(`[QRZ] Login failed: ${this._loginError}${hint} — retries paused for ${LOGIN_BACKOFF_MS / 60000} min (re-saving Settings retries immediately). ` +
          'Username must be the QRZ account\'s callsign (the account holding the XML subscription) — it does NOT have to match your operator callsign.');
      }
      throw new Error('QRZ login failed: ' + this._loginError + hint);
    }
    // Success — clear failure state
    this._sessionKey = key;
    this._loggedIn = true;
    this._loginFailed = false;
    this._loginFailedAt = 0;
    this._loginError = '';
    this._subExp = extractTag(xml, 'SubExp') || '';
    // One user-visible line on success too — the SubExp field is the answer
    // to "I have a subscription, why is my data thin?": a non-subscriber
    // account logs in FINE but gets limited lookup fields.
    if (this._onLog) {
      const sub = (!this._subExp || this._subExp === 'non-subscriber')
        ? 'NO XML subscription on this account — lookups will return limited data'
        : `XML subscription active through ${this._subExp}`;
      this._onLog(`[QRZ] Logged in as ${this._username} — ${sub}`);
    }
    return key;
  }

  /** QRZ XML subscription expiry string (e.g. "2026-12-31" or "non-subscriber") */
  get subscriptionExpiry() { return this._subExp; }

  /** Whether the user has an active (non-expired) QRZ XML subscription */
  get isSubscriber() {
    if (!this._subExp || this._subExp === 'non-subscriber') return false;
    return new Date(this._subExp) > new Date();
  }

  /**
   * Check a QRZ Logbook API key via the STATUS action.
   * Returns { ok: true, message } or { ok: false, reason }.
   */
  static async checkApiKey(apiKey, callsign) {
    const version = require('../package.json').version;
    const ua = `POTACAT/${version} (${callsign || 'unknown'})`.slice(0, 128);
    const body = `KEY=${enc(apiKey)}&ACTION=STATUS`;
    try {
      const resp = await httpPost('https://logbook.qrz.com/api', body, ua);
      const parsed = parseQrzResponse(resp);
      if (parsed.RESULT === 'OK') {
        return { ok: true, message: parsed.LOGID ? `Logbook: ${parsed.COUNT || 0} QSOs` : 'API key valid' };
      }
      return { ok: false, reason: parsed.REASON || 'Unknown error' };
    } catch (err) {
      return { ok: false, reason: 'Network error: ' + err.message };
    }
  }

  /**
   * Upload a single ADIF record to QRZ Logbook.
   * Returns { ok: true, logId } or throws on failure.
   */
  static async uploadQso(apiKey, adifRecord, callsign) {
    const version = require('../package.json').version;
    const ua = `POTACAT/${version} (${callsign || 'unknown'})`.slice(0, 128);
    const body = `KEY=${enc(apiKey)}&ACTION=INSERT&ADIF=${enc(adifRecord)}`;
    const resp = await httpPost('https://logbook.qrz.com/api', body, ua);
    const parsed = parseQrzResponse(resp);
    if (parsed.RESULT === 'OK') {
      return { ok: true, logId: parsed.LOGID || '' };
    }
    const reason = parsed.REASON || 'Unknown error';
    // Treat duplicates as non-fatal
    if (/duplicate/i.test(reason)) {
      return { ok: true, logId: '', duplicate: true };
    }
    throw new Error(reason);
  }

  /**
   * Fetch one raw QRZ Logbook page for diagnostic purposes.
   * Returns the entire HTTP response body unparsed — the caller is expected
   * to dump this to a file so we can see exactly what QRZ sent.
   */
  static async fetchLogbookRaw(apiKey, callsign, max = 5) {
    const version = require('../package.json').version;
    const ua = `POTACAT/${version} (${callsign || 'unknown'})`.slice(0, 128);
    const option = `TYPE:adif,MAX:${max}`;
    const body = `KEY=${enc(apiKey)}&ACTION=FETCH&OPTION=${option}`;
    return httpPost('https://logbook.qrz.com/api', body, ua, 30000);
  }

  /**
   * Download QSOs from QRZ Logbook as ADIF text.
   * Returns ADIF string or throws on failure.
   */
  static async fetchLogbook(apiKey, callsign, log) {
    const version = require('../package.json').version;
    const ua = `POTACAT/${version} (${callsign || 'unknown'})`.slice(0, 128);
    const _log = log || console.log;
    let allAdif = '';
    let afterLogId = 0;
    const PAGE_SIZE = 250;
    // Dedup by app_qrzlog_logid across pages. QRZ's AFTERLOGID is inclusive,
    // so the boundary record of one page reappears as the first record of
    // the next. Strip those so downstream counts match QRZ's UI.
    const seenLogIds = new Set();

    // Paginate through entire logbook
    for (;;) {
      const option = `TYPE:adif,MAX:${PAGE_SIZE}${afterLogId ? ',AFTERLOGID:' + afterLogId : ''}`;
      const body = `KEY=${enc(apiKey)}&ACTION=FETCH&OPTION=${option}`;
      _log(`[QRZ] Logbook request: OPTION=${option}`);
      const resp = await httpPost('https://logbook.qrz.com/api', body, ua, 30000);
      _log(`[QRZ] Raw response (${(resp || '').length} bytes): ${(resp || '').substring(0, 300).replace(/[\r\n]+/g, ' ')}`);
      const parsed = parseQrzResponse(resp);
      _log(`[QRZ] Parsed: RESULT=${parsed.RESULT || '?'} COUNT=${parsed.COUNT || '?'} LOGIDS=${parsed.LOGIDS || '?'}`);

      if (parsed.RESULT === 'FAIL') {
        throw new Error(parsed.REASON || 'QRZ logbook fetch failed');
      }

      const count = parseInt(parsed.COUNT, 10) || 0;
      if (count === 0) break; // no more records

      // Extract ADIF by finding 'ADIF=' in raw response and taking everything after it.
      // QRZ's Logbook API returns ADIF with HTML-entity-encoded angle brackets
      // (<tag:len> becomes &lt;tag:len&gt;) so that & doesn't conflict with the
      // form-urlencoded field separator. Decode entities before handing to the
      // ADIF stream parser. Documented QRZ behavior, confirmed via raw dump.
      const adifIdx = (resp || '').indexOf('ADIF=');
      const adifRawEncoded = adifIdx >= 0 ? resp.slice(adifIdx + 5) : '';
      const adifRaw = decodeQrzAdif(adifRawEncoded);
      _log(`[QRZ] ADIF data: ${adifRaw.length} bytes, first 200: ${adifRaw.substring(0, 200).replace(/[\r\n]+/g, ' ')}`);
      const { kept, dupes } = dedupAdifByLogId(adifRaw, seenLogIds);
      if (dupes) _log(`[QRZ] Stripped ${dupes} cross-page duplicate(s) by app_qrzlog_logid`);
      if (kept) allAdif += kept + '\n';

      // Get highest logid — try LOGIDS field first, then extract from ADIF records
      if (parsed.LOGIDS) {
        const parts = parsed.LOGIDS.split(':');
        afterLogId = parseInt(parts[parts.length - 1], 10) || 0;
      } else {
        // Extract max app_qrzlog_logid from ADIF data
        const logIdMatches = adifRaw.match(/<app_qrzlog_logid:\d+>(\d+)/gi) || [];
        let maxId = 0;
        for (const m of logIdMatches) {
          const id = parseInt(m.replace(/<app_qrzlog_logid:\d+>/i, ''), 10) || 0;
          if (id > maxId) maxId = id;
        }
        if (maxId > 0) {
          afterLogId = maxId;
        } else {
          break; // no logid means no more pages
        }
      }

      _log(`[QRZ] Fetched page: ${count} QSOs (afterLogId=${afterLogId})`);
      if (count < PAGE_SIZE) break; // last page
    }

    return allAdif;
  }

  /**
   * Look up a single callsign. Returns cached result if available.
   * Returns null if lookup fails (not found, network error, etc).
   *
   * opts.priority: 'low' for background spot placement (map grid, spot-table
   * names). Those wait behind every lookup the operator asked for, may be
   * dropped when the queue is full, and skip a call whose last lookup hit a
   * network error in the past LOOKUP_FAIL_MS. Default: the operator's own
   * lookup (Log QSO, Contact details, a typed call), never dropped.
   */
  async lookup(callsign, opts) {
    if (!callsign) return null;
    const upper = baseCall(callsign); // the station's own call: M/NT6B -> NT6B, NT6B/P -> NT6B
    const low = !!(opts && opts.priority === 'low');

    // Return cached
    if (this._cache.has(upper)) return this._cache.get(upper);

    // Don't attempt lookups if login is in backoff
    if (this._loginFailed && Date.now() - this._loginFailedAt < LOGIN_BACKOFF_MS) return null;

    // Dedup concurrent lookups for same callsign. The operator asking for a
    // call already waiting as a spot lookup moves it up to their place.
    if (this._pending.has(upper)) {
      if (!low) this._promote(upper);
      return this._pending.get(upper);
    }

    // A recent network error for this call: spot lookups do not ask again yet.
    const failedAt = this._failedAt.get(upper);
    if (failedAt !== undefined) {
      if (Date.now() - failedAt < LOOKUP_FAIL_MS) { if (low) return null; }
      else this._failedAt.delete(upper);
    }

    const promise = this._enqueue(upper, low);
    this._pending.set(upper, promise);
    try {
      return await promise;
    } finally {
      this._pending.delete(upper);
    }
  }

  /**
   * The full record for the Contact details window. A record cached by a
   * POTACAT from before that window (no `detail` mark, so no street address,
   * photo or QSL flags) is looked up again once; a call QRZ gave nothing for
   * is asked again once DETAIL_NULL_RETRY_MS has passed; otherwise this is lookup().
   */
  async lookupDetails(callsign) {
    if (!callsign) return null;
    const upper = baseCall(callsign);
    const hit = this._cache.get(upper);
    if (hit && hit.detail >= DETAIL_VERSION) return hit;
    if (hit === null) {
      const at = this._nullAt.get(upper);
      if (at !== undefined && Date.now() - at < DETAIL_NULL_RETRY_MS) return null;
    }
    if (hit !== undefined) this._cache.delete(upper);
    const fresh = await this.lookup(upper);
    // A failed refresh keeps what was there rather than losing the name.
    if (!fresh && hit && !this._cache.has(upper)) this._cache.set(upper, hit);
    return fresh || hit || null;
  }

  // --- The lookup queue ---

  /** A promise for one lookup that waits its turn in the queue. */
  _enqueue(call, low) {
    return new Promise((resolve) => {
      if (this._qHigh.length + this._qLow.length >= LOOKUP_QUEUE_MAX) {
        // Full: drop the oldest spot lookup. With none waiting, a new spot
        // lookup is the one dropped; the operator's own always gets in.
        if (this._qLow.length) this._qLow.shift().resolve(null);
        else if (low) { resolve(null); return; }
      }
      (low ? this._qLow : this._qHigh).push({ call, resolve });
      this._pump();
    });
  }

  /** Move a waiting spot lookup for this call to the back of the operator's queue. */
  _promote(call) {
    const i = this._qLow.findIndex((e) => e.call === call);
    if (i >= 0) this._qHigh.push(this._qLow.splice(i, 1)[0]);
  }

  /** Start queued lookups while a slot is free and the spacing allows. */
  _pump() {
    if (this._pumpTimer) return;
    while (this._inFlight < LOOKUP_CONCURRENCY && (this._qHigh.length || this._qLow.length)) {
      // A login failure while these waited: answer them now, no request.
      if (this._loginFailed && Date.now() - this._loginFailedAt < LOGIN_BACKOFF_MS) {
        (this._qHigh.length ? this._qHigh : this._qLow).shift().resolve(null);
        continue;
      }
      const wait = this._lastStart + LOOKUP_DELAY_MS - Date.now();
      if (wait > 0) {
        this._pumpTimer = setTimeout(() => { this._pumpTimer = null; this._pump(); }, wait);
        return;
      }
      const entry = (this._qHigh.length ? this._qHigh : this._qLow).shift();
      this._inFlight++;
      this._lastStart = Date.now();
      this._doLookup(entry.call).catch(() => null).then((r) => {
        this._inFlight--;
        entry.resolve(r);
        this._pump();
      });
    }
  }

  /** login(), shared: lookups that need a session at the same time wait on one. */
  _sharedLogin() {
    if (!this._loginPromise) {
      this._loginPromise = this.login().finally(() => { this._loginPromise = null; });
    }
    return this._loginPromise;
  }

  /** Remember a network error or timeout for this call (spot lookups skip it for LOOKUP_FAIL_MS). */
  _netFailed(callsign) {
    const now = Date.now();
    if (this._failedAt.size >= 2000) { // a long outage: forget the expired ones
      for (const [k, t] of this._failedAt) if (now - t >= LOOKUP_FAIL_MS) this._failedAt.delete(k);
    }
    this._failedAt.set(callsign, now);
    return null;
  }

  /** QRZ gave nothing for this call: null in the cache, and when (lookupDetails asks again later). */
  _cacheNull(callsign) {
    if (this._nullAt.size >= 5000) this._nullAt.clear(); // a session that saw thousands of unknown calls
    this._cache.set(callsign, null);
    this._nullAt.set(callsign, Date.now());
    return null;
  }

  async _doLookup(callsign) {
    // Ensure logged in
    if (!this._sessionKey) {
      try { await this._sharedLogin(); } catch (err) {
        return /network error/i.test(err && err.message) ? this._netFailed(callsign) : null;
      }
    }

    let xml;
    try {
      xml = await httpGet(`${BASE_URL}?s=${enc(this._sessionKey)}&callsign=${enc(callsign)}`);
    } catch {
      return this._netFailed(callsign);
    }

    // Check for session expiry
    const error = extractTag(xml, 'Error');
    if (error && /session/i.test(error)) {
      // Re-login and retry once
      this._sessionKey = null;
      try {
        await this._sharedLogin();
      } catch (err) {
        return /network error/i.test(err && err.message) ? this._netFailed(callsign) : null;
      }
      try {
        xml = await httpGet(`${BASE_URL}?s=${enc(this._sessionKey)}&callsign=${enc(callsign)}`);
      } catch {
        return this._netFailed(callsign);
      }
      const retryError = extractTag(xml, 'Error');
      if (retryError) {
        return this._cacheNull(callsign);
      }
    } else if (error) {
      // Any other error (not found, etc) — cache as null to avoid retrying
      return this._cacheNull(callsign);
    }

    const result = parseQrzCallsign(xml);
    if (!result) {
      return this._cacheNull(callsign);
    }

    this._failedAt.delete(callsign);
    this._nullAt.delete(callsign);
    this._cache.set(callsign, result);
    return result;
  }

  /**
   * Batch lookup multiple callsigns. Skips already-cached ones.
   * Lookups are sequential with a delay to be polite to QRZ.
   * Returns Map of callsign -> result.
   */
  async batchLookup(callsigns) {
    if (!this.configured) return new Map();
    // Don't attempt batch if login is in backoff
    if (this._loginFailed && Date.now() - this._loginFailedAt < LOGIN_BACKOFF_MS) return new Map();

    const results = new Map();
    const todo = [];
    for (const cs of callsigns) {
      const upper = baseCall(cs);
      if (this._cache.has(upper)) {
        results.set(upper, this._cache.get(upper));
      } else {
        todo.push(upper);
      }
    }
    // Dedupe
    const unique = [...new Set(todo)];
    for (const cs of unique) {
      const result = await this.lookup(cs, { priority: 'low' }); // spot-table names: background
      results.set(cs, result);
      // Delay between lookups to avoid hammering QRZ
      if (unique.length > 1) await sleep(LOOKUP_DELAY_MS);
      // Abort batch if login failed during this cycle
      if (this._loginFailed) break;
    }
    return results;
  }

  /** Drop one call from the cache, so the next lookup asks QRZ again (Contact details: Refresh). */
  forget(callsign) {
    if (callsign) { this._cache.delete(baseCall(callsign)); this._failedAt.delete(baseCall(callsign)); this._nullAt.delete(baseCall(callsign)); }
  }

  /** Number of cached entries */
  get cacheSize() { return this._cache.size; }

  /** Clear the cache (e.g. on credential change) */
  clearCache() { this._cache.clear(); this._failedAt.clear(); }

  /**
   * The cached answer for a call without a network lookup: the record,
   * null (looked up, not found), or undefined (never looked up). Lets a
   * bounded batch (the WAS state backfill) spend its lookups only on calls
   * the cache cannot answer.
   */
  cached(callsign) {
    if (!callsign) return undefined;
    const upper = baseCall(callsign);
    return this._cache.has(upper) ? this._cache.get(upper) : undefined;
  }

  /**
   * Load cache from a JSON file on disk.
   * Silently skips if file doesn't exist or is corrupt.
   */
  loadCache(filePath) {
    try {
      const raw = require('fs').readFileSync(filePath, 'utf-8');
      const entries = JSON.parse(raw);
      if (Array.isArray(entries)) {
        for (const [key, value] of entries) {
          this._cache.set(key, value);
        }
      }
    } catch {
      // File doesn't exist or is corrupt — start with empty cache
    }
  }

  /**
   * Save cache to a JSON file on disk.
   * Only saves non-null entries (skip failed lookups).
   */
  saveCache(filePath) {
    try {
      const entries = [];
      for (const [key, value] of this._cache) {
        if (value) entries.push([key, value]);
      }
      require('fs').writeFileSync(filePath, JSON.stringify(entries), 'utf-8');
    } catch {
      // Ignore write errors
    }
  }
}

// --- Helpers ---

/**
 * One QRZ XML callsign answer as POTACAT keeps it; null when it names no
 * call (not found, or an error page). Pure: tests feed it a fixture.
 *
 * A login with no XML Data subscription gets only the name and the city /
 * state / country lines from QRZ; every other field is then '' here.
 * Flags (eqsl, mqsl, lotw) are '1', '0' or '' (unknown) as QRZ sends them.
 */
function parseQrzCallsign(xml) {
  if (!xml || typeof xml !== 'string') return null;
  // Only the <Callsign> block: <Session> has tags of its own.
  const open = xml.indexOf('<Callsign>');
  const close = open >= 0 ? xml.indexOf('</Callsign>', open) : -1;
  const body = open < 0 ? xml : (close < 0 ? xml.slice(open) : xml.slice(open, close));
  const t = (tag) => extractTag(body, tag);
  const call = t('call');
  if (!call) return null;
  return {
    call,
    // Name fields normalized at the source — QRZ entries with ALL-CAPS
    // names ("CASEY") get title-cased ("Casey") before caching, so every
    // downstream consumer (spot table, ECHOCAT, ADIF logger) gets a
    // clean name without having to remember to re-process it.
    fname: cleanQrzName(t('fname')),
    name: cleanQrzName(t('name')),
    nickname: cleanQrzName(t('nickname')),
    attn: t('attn'),
    addr1: t('addr1'),
    addr2: t('addr2'),
    state: t('state'),
    zip: t('zip'),
    county: t('county'),
    country: t('country'),
    // <land> is the DXCC entity; <country> is the mailing address's, which
    // is "United States" for an Alaska or American Samoa call (jgedmond).
    land: t('land'),
    dxcc: t('dxcc'),
    grid: t('grid'),
    lat: t('lat'),
    lon: t('lon'),
    // How QRZ placed lat/lon: user, geocode, grid, zip, state, dxcc or none.
    geoloc: t('geoloc'),
    cqzone: t('cqzone'),
    ituzone: t('ituzone'),
    iota: t('iota'),
    image: t('image'),
    email: t('email'),
    url: t('url'),
    qslmgr: t('qslmgr'),
    eqsl: t('eqsl'),
    mqsl: t('mqsl'),
    lotw: t('lotw'),
    class: t('class'),
    aliases: t('aliases'),
    timezone: t('TimeZone'),
    gmtOffset: t('GMTOffset'),
    dst: t('DST'),
    detail: DETAIL_VERSION,
  };
}


function enc(s) { return encodeURIComponent(s); }

/** Legacy variant for QRZ's non-decoding parser: space as '+', '%' raw,
 *  only URL-structural characters escaped. See the login retry ladder. */
function encQrzLegacy(s) {
  return String(s).replace(/[&#=?+]/g, (c) => encodeURIComponent(c)).replace(/ /g, '+');
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function extractTag(xml, tag) {
  const re = new RegExp(`<${tag}>([^<]*)</${tag}>`);
  const m = xml.match(re);
  return m ? decodeXmlEntities(m[1].trim()) : '';
}

function decodeXmlEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
}

function httpGet(url, timeout) {
  return new Promise((resolve, reject) => {
    // The timeout option only emits 'timeout'; without the handler a stalled socket
    // never gives up, and a phone's QSO waits on this lookup for its "logged" reply.
    const req = https.get(url, { timeout: timeout || 10000 }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve(data));
    });
    req.on('timeout', () => { req.destroy(new Error('QRZ request timed out')); });
    req.on('error', reject);
  });
}

function httpPost(url, body, userAgent, timeout) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const options = {
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname,
      method: 'POST',
      timeout: timeout || 15000,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': userAgent,
      },
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve(data));
    });
    req.on('timeout', () => { req.destroy(new Error('QRZ request timed out')); });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/**
 * Split a QRZ ADIF payload on <eor> and drop any record whose
 * app_qrzlog_logid is already in `seen`. Returns the concatenated kept
 * records (with their <eor> markers preserved) and the number of dupes.
 * New logids are added to `seen` as a side effect.
 *
 * Used because QRZ's AFTERLOGID parameter is inclusive: the boundary
 * record of page N reappears as the first record of page N+1.
 */
function dedupAdifByLogId(adif, seen) {
  if (!adif) return { kept: '', dupes: 0 };
  const parts = adif.split(/(<eor>)/i);
  let kept = '';
  let dupes = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const record = parts[i] || '';
    const sep = parts[i + 1] || '';
    if (!record.trim() && !sep) continue;
    const idMatch = /<app_qrzlog_logid:\d+>(\d+)/i.exec(record);
    const id = idMatch ? idMatch[1] : null;
    if (id && seen.has(id)) { dupes++; continue; }
    if (id) seen.add(id);
    kept += record + sep;
  }
  return { kept, dupes };
}

/**
 * Decode HTML entities in QRZ Logbook ADIF payload.
 * QRZ deliberately encodes <, >, and & in the ADIF field so the outer
 * form-urlencoded response can keep using & as its field separator.
 */
function decodeQrzAdif(text) {
  if (!text) return '';
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** Parse QRZ Logbook API response (key=value&key=value format) */
function parseQrzResponse(text) {
  const result = {};
  if (!text) return result;
  // ADIF data can contain '&' characters — parse only the header before ADIF=
  const adifIdx = text.indexOf('ADIF=');
  const header = adifIdx >= 0 ? text.slice(0, adifIdx) : text;
  for (const part of header.split('&')) {
    const eq = part.indexOf('=');
    if (eq >= 0) {
      result[part.slice(0, eq)] = decodeURIComponent(part.slice(eq + 1));
    }
  }
  // Also check for fields AFTER the ADIF data (some responses append LOGIDS at the end)
  if (adifIdx >= 0) {
    const tail = text.slice(adifIdx + 5);
    // Find the last <EOR> or <eor> and check for trailing key=value pairs
    const eorIdx = Math.max(tail.lastIndexOf('<EOR>'), tail.lastIndexOf('<eor>'));
    if (eorIdx >= 0) {
      const afterAdif = tail.slice(eorIdx + 5).trim();
      if (afterAdif) {
        for (const part of afterAdif.split('&')) {
          const eq = part.indexOf('=');
          if (eq >= 0) {
            const key = part.slice(0, eq);
            if (key && !result[key]) result[key] = decodeURIComponent(part.slice(eq + 1));
          }
        }
      }
    }
  }
  return result;
}

/**
 * What the Settings > Logging QRZ status line says (K0DHW 2026-11-04: it
 * "says I have no account"). A login that WORKS on an account with no XML
 * Data subscription used to read "No active QRZ XML subscription", which
 * reads as "no account"; a rejected password showed QRZ's raw text. Three
 * different situations, three plain sentences.
 * @param {{loggedIn?: boolean, error?: string, subExp?: string, username?: string, now?: Date}} r
 * @returns {{ok: boolean, subscriber: boolean, text: string}}
 */
function describeQrzLogin(r) {
  r = r || {};
  const who = r.username ? ` as ${String(r.username).toUpperCase()}` : '';
  if (!r.loggedIn) {
    const e = String(r.error || '').replace(/^QRZ login failed:\s*/i, '');
    if (/network|ENOTFOUND|ECONN|timed? ?out|socket/i.test(e)) {
      return { ok: false, subscriber: false, text: `Could not reach QRZ (${e}). Check the internet connection, then press Recheck.` };
    }
    if (/not found|no such user|unknown user/i.test(e)) {
      return { ok: false, subscriber: false, text: `QRZ has no account with the username ${String(r.username || '').toUpperCase() || 'entered'}. The username is the callsign you log in to qrz.com with.` };
    }
    if (/password|incorrect|invalid|denied/i.test(e)) {
      return { ok: false, subscriber: false, text: 'QRZ did not accept the username and password. Use the callsign and password you log in to qrz.com with.' };
    }
    return { ok: false, subscriber: false, text: `QRZ refused the login${e ? ': ' + e : ''}.` };
  }
  const exp = String(r.subExp || '');
  const now = r.now || new Date();
  if (exp && exp !== 'non-subscriber' && new Date(exp) > now) {
    return { ok: true, subscriber: true, text: `Signed in to QRZ${who}. XML Data subscription active through ${exp}.` };
  }
  if (exp && exp !== 'non-subscriber') {
    return { ok: true, subscriber: false, text: `Signed in to QRZ${who}. The XML Data subscription ended ${exp}, so lookups return only name and location.` };
  }
  return { ok: true, subscriber: false, text: `Signed in to QRZ${who}. This account has no XML Data subscription, so lookups return only name and location. The login itself is fine.` };
}

module.exports = { QrzClient, describeQrzLogin, parseQrzCallsign, DETAIL_VERSION, DETAIL_NULL_RETRY_MS };
// For tests only: the two request helpers, so a stalled socket can be proven to give up.
module.exports._http = { httpGet, httpPost };
