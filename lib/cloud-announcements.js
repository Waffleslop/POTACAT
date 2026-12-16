'use strict';
/**
 * POTACAT Cloud announcements: GET https://api.potacat.com/v1/announcements,
 * polled by every desktop (signed in or not) 30 s after launch and every hour.
 *
 * Contract (agreed with Cloud, 2026-12-15):
 *   Request: a plain GET. Headers: User-Agent POTACAT/<version>, If-None-Match
 *   (the last ETag, kept in memory only), and, when this desktop is signed in
 *   to Cloud and the URL is exactly DEFAULT_URL, Authorization: Bearer <the
 *   Cloud access token sync uses>. Never a token to a preview URL or a file.
 *   200: { "announcements": [ { id, from, until, title, body, link, cta,
 *          audience: "desktop"|"phone"|"both", eventId, test } ] } + ETag.
 *        id is "cloud-<n>" and never reused; link is { label, url }, https only;
 *        cta and eventId are null when unset; unknown fields are ignored.
 *   304: unchanged.
 *   Anything else (another status, bad JSON, a 10 s timeout, offline): ignored,
 *   one log line per failure streak, tried again next hour.
 *
 * Each item is checked by the same validator as the events feed's `announce`
 * block (lib/event-announce.js) and shown by the same dialog, once per device:
 * its seen-store id is "cloud:<id>", a namespace no feed id can use (the feed's
 * ids allow no colon). If Cloud's answer ever changes shape, parseAnnouncements
 * is the one place to change.
 *
 * Pure apart from the injected fetch / readFile in createPoller.
 */

const EventAnnounce = require('./event-announce');
const { resolveFeedSource } = require('./events-feed-source');

const DEFAULT_URL = 'https://api.potacat.com/v1/announcements';
const ENV_NAME = 'POTACAT_ANNOUNCEMENTS_URL';
const NS = 'cloud:';
const TIMEOUT_MS = 10000;
const FIRST_POLL_MS = 30000;
const POLL_EVERY_MS = 3600000;

/** Where the poll goes: Cloud, or a preview (POTACAT_ANNOUNCEMENTS_URL). */
function resolveSource(value, cwd) {
  return resolveFeedSource(value, cwd, { defaultUrl: DEFAULT_URL, envName: ENV_NAME });
}

/** The one log line for a preview source ('' for Cloud itself). */
function previewLogLine(src) {
  if (!src || !src.preview) return '';
  return `[announce] PREVIEW announcements in use (${ENV_NAME}): ${src.kind === 'file' ? src.file : src.url}. No Cloud token is sent.`;
}

/** The token goes only to Cloud's own URL, over https, never to a preview. */
function tokenAllowed(url) {
  return url === DEFAULT_URL;
}

/**
 * The request headers for one poll.
 * @param {{ url: string, etag?: string|null, version?: string, token?: string|null }} o
 */
function requestHeaders(o) {
  const h = { 'User-Agent': `POTACAT/${o.version || '0'}`, Accept: 'application/json' };
  if (o.etag) h['If-None-Match'] = o.etag;
  if (o.token && typeof o.token === 'string' && tokenAllowed(o.url)) h.Authorization = `Bearer ${o.token}`;
  return h;
}

/**
 * Cloud's body to the list this desktop may show, or null when the body is
 * not the agreed shape (counted as a failure). Phone-only items and items
 * that do not validate are dropped, never half-shown.
 * @returns {Array<{id,cloudId,eventId,from,until,title,body,link,cta,test,ctaDefaulted}>|null}
 */
function parseAnnouncements(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.announcements)) return null;
  const out = [];
  const seen = new Set();
  for (const raw of data.announcements) {
    if (!raw || typeof raw !== 'object') continue;
    if (raw.audience !== 'desktop' && raw.audience !== 'both') continue;
    const v = EventAnnounce.validateAnnounce({
      id: raw.id, from: raw.from, until: raw.until, title: raw.title,
      body: raw.body, link: raw.link, cta: raw.cta,
    }, null);
    if (!v || seen.has(v.id)) continue;
    seen.add(v.id);
    const eventId = typeof raw.eventId === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(raw.eventId) ? raw.eventId : null;
    const ctaDefaulted = !(typeof raw.cta === 'string' && raw.cta.trim());
    out.push({
      ...v,
      id: NS + v.id,
      cloudId: v.id,
      eventId,
      cta: ctaDefaulted && eventId ? EventAnnounce.DEFAULT_CTA_EVENT : v.cta,
      ctaDefaulted,
      test: raw.test === true,
    });
  }
  return out;
}

/**
 * Ties an item to an event only when this desktop has that event; otherwise
 * the item is a plain notice ("OK" when Cloud gave no button word).
 * @param {Array} list parseAnnouncements()
 * @param {Iterable<string>} eventIds the ids of activeEvents
 */
function linkEvents(list, eventIds) {
  const known = new Set(eventIds || []);
  return (list || []).map((a) => {
    if (!a.eventId || known.has(a.eventId)) return a;
    return { ...a, eventId: null, cta: a.ctaDefaulted ? EventAnnounce.DEFAULT_CTA_PLAIN : a.cta };
  });
}

/** A namespaced id (the seen-store key) is a Cloud one. */
function isCloudId(id) {
  return typeof id === 'string' && id.startsWith(NS);
}

/**
 * One response to an outcome.
 * @param {{ status: number, etag?: string|null, text?: string }} res
 * @returns {{ kind: 'updated', list: Array, etag: string|null } | { kind: 'unchanged' } | { kind: 'failed', reason: string }}
 */
function interpretResponse(res) {
  if (!res) return { kind: 'failed', reason: 'no response' };
  if (res.status === 304) return { kind: 'unchanged' };
  if (res.status !== 200) return { kind: 'failed', reason: `HTTP ${res.status}` };
  let data;
  try { data = JSON.parse(res.text || ''); } catch { return { kind: 'failed', reason: 'not JSON' }; }
  const list = parseAnnouncements(data);
  if (!list) return { kind: 'failed', reason: 'unexpected payload' };
  return { kind: 'updated', list, etag: res.etag || null };
}

/**
 * The poll itself, with everything outside injected.
 * @param {object} d
 * @param {object} d.source      resolveSource()
 * @param {Function} d.fetch     (url, { headers, signal }) => Promise<Response-like>
 * @param {Function} d.readFile  (file) => Promise<string>, for a file preview
 * @param {Function} [d.getToken] () => Cloud access token or null
 * @param {string} [d.version]
 * @param {Function} [d.log]     one line
 * @param {Function} [d.onList]  (list) after a 200 that parsed
 * @param {number} [d.timeoutMs]
 */
function createPoller(d) {
  const log = d.log || (() => {});
  let etag = null;
  let list = [];
  let failStreak = 0;
  let busy = false;

  function failed(reason) {
    failStreak++;
    if (failStreak === 1) log(`[announce] Cloud announcements not read (${reason}); trying again in an hour`);
  }

  async function pollOnce() {
    if (busy) return 'busy';
    busy = true;
    try {
      let res;
      if (d.source.kind === 'file') {
        res = { status: 200, etag: null, text: await d.readFile(d.source.file) };
      } else {
        const url = d.source.url;
        const headers = requestHeaders({
          url, etag, version: d.version,
          token: tokenAllowed(url) && d.getToken ? d.getToken() : null,
        });
        const r = await d.fetch(url, { headers, signal: AbortSignal.timeout(d.timeoutMs || TIMEOUT_MS) });
        const status = r.status;
        const text = status === 200 ? await r.text() : '';
        if (status !== 200) { try { if (r.body && typeof r.body.cancel === 'function') r.body.cancel().catch(() => {}); } catch {} }
        res = { status, etag: r.headers && typeof r.headers.get === 'function' ? r.headers.get('etag') : null, text };
      }
      const out = interpretResponse(res);
      if (out.kind === 'failed') { failed(out.reason); return 'failed'; }
      if (failStreak > 0) log('[announce] Cloud announcements read again');
      failStreak = 0;
      if (out.kind === 'unchanged') return 'unchanged';
      etag = out.etag;
      list = out.list;
      if (d.onList) d.onList(list);
      return 'updated';
    } catch (e) {
      failed((e && (e.name === 'TimeoutError' ? 'timed out' : e.message)) || 'error');
      return 'failed';
    } finally {
      busy = false;
    }
  }

  return {
    pollOnce,
    list: () => list,
    etag: () => etag,
    failStreak: () => failStreak,
  };
}

module.exports = {
  DEFAULT_URL,
  ENV_NAME,
  NS,
  TIMEOUT_MS,
  FIRST_POLL_MS,
  POLL_EVERY_MS,
  resolveSource,
  previewLogLine,
  tokenAllowed,
  requestHeaders,
  parseAnnouncements,
  linkEvents,
  isCloudId,
  interpretResponse,
  createPoller,
};
