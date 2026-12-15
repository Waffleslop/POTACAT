'use strict';
/**
 * Event announcements from the events feed (potacat.com/events/active.json).
 *
 * The feed may carry an `announce` block on an event, or at the top level
 * (one object or a list of them):
 *
 *   announce: {
 *     id:    "solstice-2026",            required, letters/digits/._- (max 80)
 *     from:  "2026-12-16T00:00:00Z",     required, ISO instant: shown from here
 *     until: "2026-12-21T23:59:59Z",     optional; on an event it defaults to the
 *                                         event's last schedule end, at the top
 *                                         level it is required
 *     title: "Save the sun from the wolf", required, plain text (max 120)
 *     body:  "Line one\nLine two",        plain text, \n for a new line (max 2000)
 *     link:  { label, url },              optional, url https only
 *     cta:   "I'm in"                     optional button word (max 40)
 *   }
 *
 * The main window shows each announcement once per install (its id), inside
 * its from/until window. Every word comes from the feed, so everything here is
 * plain text: the renderer sets it with textContent, never as HTML. Anything
 * that does not validate is dropped, never half-shown.
 *
 * Pure: main.js hands in the feed and the clock; the tests do the same.
 */

const ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const LIMITS = { title: 120, body: 2000, cta: 40, linkLabel: 60 };
/** Button words when the feed gives none. */
const DEFAULT_CTA_EVENT = 'Track this event';
const DEFAULT_CTA_PLAIN = 'OK';

/** Plain text: control characters gone (a newline stays in the body), trimmed. */
function cleanText(v, max, keepNewlines) {
  if (typeof v !== 'string') return '';
  let s = v.replace(/\r\n?/g, '\n');
  // eslint-disable-next-line no-control-regex
  s = keepNewlines ? s.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '') : s.replace(/[\u0000-\u001f\u007f]/g, ' ');
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return s.length > max ? s.slice(0, max).trim() : s;
}

function parseInstant(v) {
  if (typeof v !== 'string' || !v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** The latest schedule end of an event (ms), or null. */
function lastScheduleEnd(ev) {
  let end = null;
  for (const s of (ev && Array.isArray(ev.schedule) ? ev.schedule : [])) {
    const t = s && parseInstant(s.end);
    if (t !== null && (end === null || t > end)) end = t;
  }
  return end;
}

/**
 * One announce block, checked and cleaned, or null when it cannot be shown.
 * @param {object} raw  the feed's block
 * @param {object} [ev] the event it sits on (none for a top-level block)
 * @returns {{id,eventId,from,until,title,body,link,cta}|null} from/until as ISO strings
 */
function validateAnnounce(raw, ev) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!ID_RE.test(id)) return null;
  const from = parseInstant(raw.from);
  if (from === null) return null;
  let until = raw.until === undefined || raw.until === null || raw.until === '' ? null : parseInstant(raw.until);
  if (until === null && raw.until !== undefined && raw.until !== null && raw.until !== '') return null; // present but unreadable
  if (until === null && ev) until = lastScheduleEnd(ev);
  if (until === null || until <= from) return null;
  const title = cleanText(raw.title, LIMITS.title, false);
  if (!title) return null;
  const body = cleanText(raw.body, LIMITS.body, true);
  let link = null;
  if (raw.link && typeof raw.link === 'object') {
    const url = typeof raw.link.url === 'string' ? raw.link.url.trim() : '';
    const label = cleanText(raw.link.label, LIMITS.linkLabel, false);
    if (/^https:\/\/[^\s"'<>]+$/i.test(url) && url.length <= 500) link = { label: label || url, url };
  }
  const cta = cleanText(raw.cta, LIMITS.cta, false) || (ev ? DEFAULT_CTA_EVENT : DEFAULT_CTA_PLAIN);
  return {
    id,
    eventId: ev && typeof ev.id === 'string' ? ev.id : null,
    from: new Date(from).toISOString(),
    until: new Date(until).toISOString(),
    title,
    body,
    link,
    cta,
  };
}

/**
 * Every valid announcement in the feed: the top-level block(s) first, then
 * each event's, in feed order. A repeated id keeps its first copy.
 * @param {*} topLevel the feed's top-level `announce` (object, array or nothing)
 * @param {Array} events the event list the app runs on
 */
function collectAnnouncements(topLevel, events) {
  const out = [];
  const seen = new Set();
  const add = (a) => { if (a && !seen.has(a.id)) { seen.add(a.id); out.push(a); } };
  const tops = Array.isArray(topLevel) ? topLevel : (topLevel ? [topLevel] : []);
  for (const raw of tops) add(validateAnnounce(raw, null));
  for (const ev of (Array.isArray(events) ? events : [])) {
    if (ev && ev.announce) add(validateAnnounce(ev.announce, ev));
  }
  return out;
}

/** Is `now` inside the announcement's window (from inclusive, until exclusive)? */
function inWindow(a, now) {
  if (!a) return false;
  return now >= Date.parse(a.from) && now < Date.parse(a.until);
}

/** The announcements in their window now (what is relayed to ECHOCAT). */
function currentAnnouncements(list, now) {
  return (list || []).filter((a) => inWindow(a, now));
}

/**
 * The one announcement the main window should show now, or null: in its
 * window, not seen on this install, earliest `from` first.
 * @param {Array} list collectAnnouncements()
 * @param {object} seen settings.announceSeen ({ id: ms })
 */
function pickAnnouncement(list, seen, now) {
  const done = seen && typeof seen === 'object' ? seen : {};
  const open = currentAnnouncements(list, now).filter((a) => !done[a.id]);
  open.sort((x, y) => Date.parse(x.from) - Date.parse(y.from));
  return open[0] || null;
}

/** Every https link the announcements carry (for the open-external gate). */
function announceUrls(list) {
  return (list || []).map((a) => a && a.link && a.link.url).filter(Boolean);
}

module.exports = {
  validateAnnounce,
  collectAnnouncements,
  currentAnnouncements,
  pickAnnouncement,
  inWindow,
  announceUrls,
  lastScheduleEnd,
  DEFAULT_CTA_EVENT,
  DEFAULT_CTA_PLAIN,
  LIMITS,
};
