'use strict';
// Anonymous onboarding events (a shorter first run, the measuring part).
//
// Five events, each sent at most once per install:
//   first-run       the first Welcome screen was finished (settings.firstRun
//                   turned false); per UTC day on the Cloud side, that is the
//                   daily count of new installs that share statistics
//   cloud-shown     the first run's Cloud step was shown
//   cloud-skipped   "Home network only" was chosen on it
//   cloud-accepted  a Cloud trial was started from it
//   cloud-signin    an existing Cloud account was signed in from it
//
// Sent only when main.js telemetryAllowed() says so: "Share anonymous usage
// statistics" is on and the operator has already seen that choice. The body is
// { id, version, os, event } and nothing else: id is the random install id the
// usage ping already sends (settings.telemetryId), never a callsign, email,
// grid or anything about the station or the log.
//
// One POST to ONBOARDING_EVENTS_URL, fire-and-forget: a 5 s timeout, never
// awaited by the UI, never retried, nothing shown to the operator. An event is
// remembered as sent BEFORE the request goes out, so any answer (204, a 401
// before the Cloud route is deployed, a 400, a 429, a timeout, no network)
// counts as done and a resumed flow or the next launch does not send it again.
// Cloud answers 204 on success and on a repeat (idempotent per id + event).
//
// Pure apart from postJson, which takes the https module as an argument so the
// test can drive it.

const ONBOARDING_EVENTS_URL = 'https://api.potacat.com/v1/onboarding/events';
const EVENTS = ['first-run', 'cloud-shown', 'cloud-skipped', 'cloud-accepted', 'cloud-signin'];
// The ones the main window may ask for. first-run is main's own: it is sent
// from the settings save that turns firstRun false, never on request.
const RENDERER_EVENTS = ['cloud-shown', 'cloud-skipped', 'cloud-accepted', 'cloud-signin'];
const TIMEOUT_MS = 5000;

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OS_RE = /^[a-z0-9]{2,16}$/;

function isEvent(e) { return typeof e === 'string' && EVENTS.includes(e); }

/** The sent record from settings (missing, old or damaged): { event: ms }. */
function normalizeSent(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const e of EVENTS) {
    const t = Number(raw[e]);
    if (Number.isFinite(t) && t > 0) out[e] = t;
  }
  return out;
}

function markSent(raw, event, now) {
  const out = normalizeSent(raw);
  if (isEvent(event) && !out[event]) out[event] = Number(now) || Date.now();
  return out;
}

/** The request body, exactly four keys, or null when any part is not what it should be. */
function buildPayload({ id, version, os, event } = {}) {
  if (!isEvent(event)) return null;
  if (typeof id !== 'string' || !ID_RE.test(id)) return null;
  const v = typeof version === 'string' ? version.trim().slice(0, 40) : '';
  if (!v) return null;
  const o = typeof os === 'string' && OS_RE.test(os) ? os : 'unknown';
  return { id, version: v, os: o, event };
}

/**
 * What to do with one event: { send: true } or { send: false, why } with why
 * 'unknown' | 'not-allowed' | 'already'.
 */
function plan(sentRaw, event, allowed) {
  if (!isEvent(event)) return { send: false, why: 'unknown' };
  if (!allowed) return { send: false, why: 'not-allowed' };
  if (normalizeSent(sentRaw)[event]) return { send: false, why: 'already' };
  return { send: true };
}

/**
 * The tracker main.js keeps.
 *   allowed()    main.js telemetryAllowed()
 *   getSent()    settings.onboardingEventsSent
 *   setSent(v)   saves it (machine-scoped)
 *   getId()      settings.telemetryId, made if missing
 *   version()    the app's display version
 *   os           process.platform
 *   post(url, body)  fire-and-forget; its promise is never awaited by track
 *   now()        clock, for tests
 * track(event) returns 'sent' | 'unknown' | 'not-allowed' | 'already' | 'bad-payload'.
 */
function createOnboardingEvents({ allowed, getSent, setSent, getId, version, os, post, now } = {}) {
  const clock = typeof now === 'function' ? now : () => Date.now();
  return {
    track(event) {
      let ok = false;
      try { ok = !!allowed(); } catch { ok = false; }
      const p = plan(getSent(), event, ok);
      if (!p.send) return p.why;
      const body = buildPayload({ id: getId(), version: typeof version === 'function' ? version() : version, os, event });
      if (!body) return 'bad-payload';
      // Remembered first: whatever the answer, it is not sent again.
      setSent(markSent(getSent(), event, clock()));
      try {
        const r = post(ONBOARDING_EVENTS_URL, body);
        if (r && typeof r.catch === 'function') r.catch(() => {});
      } catch { /* fire-and-forget */ }
      return 'sent';
    },
  };
}

/**
 * One JSON POST with a timeout. Resolves with the HTTP status, 'timeout' or
 * 'error'; never rejects, never retries.
 */
function postJson({ https, url, body, timeoutMs } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const u = new URL(url);
      const payload = JSON.stringify(body);
      const req = https.request({
        hostname: u.hostname,
        path: u.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
        timeout: timeoutMs || TIMEOUT_MS,
      }, (res) => {
        if (res && typeof res.resume === 'function') res.resume(); // drain; the body is not read
        finish(res ? res.statusCode : 'error');
      });
      req.on('error', () => finish('error'));
      req.on('timeout', () => { try { req.destroy(); } catch {} finish('timeout'); });
      req.write(payload);
      req.end();
    } catch { finish('error'); }
  });
}

module.exports = {
  ONBOARDING_EVENTS_URL, EVENTS, RENDERER_EVENTS, TIMEOUT_MS,
  isEvent, normalizeSent, markSent, buildPayload, plan, createOnboardingEvents, postJson,
};
