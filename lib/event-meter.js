'use strict';
/**
 * The counter-with-a-target event (the Solstice "save the sun from the wolf"
 * day, 2026-12-21): which contacts count, how many, and what the meter says.
 *
 * Feed fields on a counter event (board / tracking.type "counter"), all
 * optional; without tracking.target the event is a plain counter as before:
 *
 *   tracking.target  10                         the goal (1..10000)
 *   tracking.unique  "station-band-mode-day"    the unique-contact rule below;
 *                                               absent = every logged record counts
 *   autoJoin         true                       counts for everyone, no opt-in
 *   meter            { label, progress, done, celebration, badgeLine }
 *                    the words; {count} {target} {left} {badge} {name} are filled in
 *   profileBadge     { name }                   the potacat.com badge's name, words only
 *                    (`badge` is already the banner's short tag)
 *
 * The unique-contact rule, "station-band-mode-day": one contact per station,
 * band, mode and UTC day, counted from the log over the event's window.
 *   station  the CALL, upper case, with portable and operating designators
 *            dropped: K1ABC, K1ABC/P, K1ABC/M, K1ABC/QRP, K1ABC/7, VE3/K1ABC and
 *            K1ABC/VE3 are one station. The designators dropped are P, M, MM,
 *            AM, QRP, QRPP, R, A, B, LH and a lone digit; of what is left the
 *            longest part that looks like a callsign (a digit followed by a
 *            letter) is the station. One operator worked again as /P is the
 *            same person, so it does not count twice.
 *   band     the BAND field, else the band of FREQ (lib/bands.js).
 *   mode     MODE/SUBMODE as the app reads them (lib/adif-mode.js), with USB
 *            and LSB folded into SSB.
 *   day      the QSO's UTC date (QSO_DATE).
 * The window is the event's schedule, to the second when the record has
 * TIME_ON, by UTC day when it has none.
 *
 * An n-fer needs no rule of its own: it is saved as one record per park, and
 * every record of one contact has the same call, band, mode and day, so it
 * counts once. Dupes count once for the same reason. Because the count is
 * taken from the log each time, a deleted or edited record is never counted
 * from memory, and nothing counts twice after a restart.
 *
 * Pure: main.js hands in the parsed log, the event and the clock.
 */

const { adifAppMode } = require('./adif-mode');
const { freqToBand } = require('./bands');

const UNIQUE_RULE = 'station-band-mode-day';
const MAX_TARGET = 10000;
const DESIGNATORS = new Set(['P', 'M', 'MM', 'AM', 'QRP', 'QRPP', 'R', 'A', 'B', 'LH']);
const WORD_MAX = 120;
/** How long after the event's end the celebration may still play (a late log edit, an import). */
const CELEBRATE_GRACE_MS = 6 * 3600000;

/** The station a CALL belongs to (see the rule above). '' for none. */
function normalizeStation(call) {
  const up = String(call == null ? '' : call).toUpperCase().replace(/\s+/g, '');
  if (!up) return '';
  const parts = up.split('/').filter(Boolean);
  const keep = parts.filter((p) => !DESIGNATORS.has(p) && !/^\d$/.test(p));
  const callish = keep.filter((p) => /^[A-Z0-9]+$/.test(p) && /\d[A-Z]/.test(p));
  const pool = callish.length ? callish : keep;
  if (!pool.length) return parts[0] || '';
  return pool.reduce((best, p) => (p.length > best.length ? p : best));
}

/** The mode a record counts under: the app's mode, USB/LSB as SSB. */
function normalizeMode(mode, submode) {
  const m = adifAppMode(mode, submode);
  return m === 'USB' || m === 'LSB' ? 'SSB' : m;
}

/** The band a record counts under: BAND, else the band of FREQ (MHz). */
function normalizeBand(band, freq) {
  const b = String(band == null ? '' : band).trim().toLowerCase();
  if (b) return b;
  const f = parseFloat(freq);
  return Number.isFinite(f) && f > 0 ? (freqToBand(f) || '') : '';
}

/** { day: 'YYYY-MM-DD', at: ms|null } from QSO_DATE / TIME_ON, or null. */
function qsoTime(rec) {
  const d = String((rec && rec.QSO_DATE) || '').trim();
  if (!/^\d{8}$/.test(d)) return null;
  const day = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
  const t = String((rec && rec.TIME_ON) || '').trim();
  if (!/^\d{4}(\d{2})?$/.test(t)) return { day, at: null };
  const at = Date.parse(`${day}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.length === 6 ? t.slice(4, 6) : '00'}Z`);
  return { day, at: Number.isFinite(at) ? at : null };
}

/** Is the record inside one of the event's schedule entries? */
function inEventWindow(when, schedule) {
  if (!when) return false;
  for (const s of (Array.isArray(schedule) ? schedule : [])) {
    const start = Date.parse(s && s.start);
    const end = Date.parse(s && s.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (when.at !== null) {
      if (when.at >= start && when.at <= end) return true;
    } else {
      const sd = new Date(start).toISOString().slice(0, 10);
      const ed = new Date(end).toISOString().slice(0, 10);
      if (when.day >= sd && when.day <= ed) return true;
    }
  }
  return false;
}

/** The target of a counter event, or 0 when it has none. */
function targetOf(ev) {
  const board = ev && (ev.board || (ev.tracking && ev.tracking.type));
  if (board !== 'counter') return 0;
  const t = ev.tracking && ev.tracking.target;
  return Number.isInteger(t) && t > 0 && t <= MAX_TARGET ? t : 0;
}

function word(v) {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return s.length > WORD_MAX ? s.slice(0, WORD_MAX).trim() : s;
}

/**
 * The meter's settings for an event, or null when the event has no target.
 * @returns {null|{ target, unique, autoJoin, badgeName, words: {label, progress, done, celebration, badgeLine} }}
 */
function meterConfig(ev) {
  const target = targetOf(ev);
  if (!target) return null;
  const m = ev.meter && typeof ev.meter === 'object' ? ev.meter : {};
  const badgeName = word(ev.profileBadge && ev.profileBadge.name);
  return {
    target,
    unique: ev.tracking.unique === UNIQUE_RULE ? UNIQUE_RULE : '',
    autoJoin: ev.autoJoin === true,
    badgeName,
    words: {
      label: word(m.label) || word(ev.name) || 'Event',
      progress: word(m.progress) || '{count} of {target}',
      done: word(m.done) || '{count} of {target}',
      celebration: word(m.celebration) || word(m.done) || '{target} of {target}',
      badgeLine: badgeName ? (word(m.badgeLine) || '{target} contacts earn the {badge} badge in your POTACAT Cloud logbook once your log is synced or uploaded') : '',
    },
  };
}

/** A feed template with {count} {target} {left} {badge} {name} filled in. Plain text. */
function fillWords(template, vars) {
  const v = vars || {};
  return String(template || '').replace(/\{(count|target|left|badge|name)\}/g, (_, k) => (v[k] == null ? '' : String(v[k])));
}

/**
 * Count an event's contacts from the log.
 * @param {object[]} records parsed ADIF records (parseAllRawQsos)
 * @param {object} ev the event
 * @returns {{ count: number, contacts: object[] }} contacts newest first:
 *   { key, call, station, band, mode, date (YYYYMMDD), time (HHMM) }
 */
function countContacts(records, ev) {
  const cfg = meterConfig(ev);
  const unique = cfg && cfg.unique === UNIQUE_RULE;
  const schedule = ev && ev.schedule;
  const seen = new Map();
  let n = 0;
  for (const rec of (Array.isArray(records) ? records : [])) {
    if (!rec) continue;
    const call = String(rec.CALL || '').toUpperCase().trim();
    if (!call) continue;
    const when = qsoTime(rec);
    if (!inEventWindow(when, schedule)) continue;
    const station = normalizeStation(call);
    const band = normalizeBand(rec.BAND, rec.FREQ);
    const mode = normalizeMode(rec.MODE, rec.SUBMODE);
    const key = unique ? `${station}|${band}|${mode}|${when.day}` : `r${n++}`;
    if (seen.has(key)) continue;
    seen.set(key, {
      key, call, station, band, mode,
      date: String(rec.QSO_DATE || ''),
      time: String(rec.TIME_ON || '').slice(0, 4),
      at: when.at,
    });
  }
  const contacts = [...seen.values()].sort((a, b) =>
    (b.date + b.time).localeCompare(a.date + a.time));
  return { count: contacts.length, contacts };
}

/** Does this event count for this operator? (autoJoin, or tracked) */
function isCounting(ev, st) {
  const cfg = meterConfig(ev);
  return !!cfg && (cfg.autoJoin || !!(st && st.optedIn));
}

function scheduleBounds(ev) {
  let start = null, end = null;
  for (const s of ((ev && ev.schedule) || [])) {
    const a = Date.parse(s && s.start), b = Date.parse(s && s.end);
    if (Number.isFinite(a) && (start === null || a < start)) start = a;
    if (Number.isFinite(b) && (end === null || b > end)) end = b;
  }
  return { start, end };
}

function isLive(ev, now) {
  return ((ev && ev.schedule) || []).some((s) => now >= Date.parse(s.start) && now <= Date.parse(s.end));
}

/**
 * What the meter shows, for the main window, the JTCAT window and ECHOCAT.
 * @param {object} ev
 * @param {{count:number}|undefined} counted countContacts() (undefined when not counting)
 * @param {object} st settings.events[ev.id]
 * @param {number} now
 */
function meterState(ev, counted, st, now) {
  const cfg = meterConfig(ev);
  if (!cfg) return null;
  const counting = isCounting(ev, st);
  const count = counting && counted ? counted.count : 0;
  const done = count >= cfg.target;
  const vars = { count, target: cfg.target, left: Math.max(0, cfg.target - count), badge: cfg.badgeName, name: word(ev.name) };
  return {
    eventId: ev.id,
    count,
    target: cfg.target,
    done,
    counting,
    autoJoin: cfg.autoJoin,
    unique: cfg.unique,
    live: isLive(ev, now),
    hidden: !!(st && st.meterHidden),
    label: fillWords(cfg.words.label, vars),
    text: fillWords(done ? cfg.words.done : cfg.words.progress, vars),
    badgeLine: cfg.words.badgeLine ? fillWords(cfg.words.badgeLine, vars) : '',
    celebration: fillWords(cfg.words.celebration, vars),
  };
}

/** Should the target's celebration play now? Once per event per install. */
function shouldCelebrate(ev, state, st, now) {
  if (!state || !state.counting || !state.done) return false;
  if (st && st.celebratedAt) return false;
  const { start, end } = scheduleBounds(ev);
  if (start === null || end === null) return false;
  return now >= start && now <= end + CELEBRATE_GRACE_MS;
}

/** Is a recount worth doing now (the event is near: a day before to a week after)? */
function isNear(ev, now) {
  const { start, end } = scheduleBounds(ev);
  if (start === null || end === null) return false;
  return now >= start - 24 * 3600000 && now <= end + 7 * 24 * 3600000;
}

/**
 * Problems with an event's meter fields, for scripts/validate-events.js.
 * @returns {string[]}
 */
function validateMeterFields(ev) {
  const out = [];
  const tr = ev && ev.tracking;
  if (tr && tr.target !== undefined) {
    if (!Number.isInteger(tr.target) || tr.target < 1 || tr.target > MAX_TARGET) out.push(`tracking.target must be an integer 1..${MAX_TARGET}`);
    if ((ev.board || tr.type) !== 'counter') out.push('tracking.target is for a counter board');
  }
  if (tr && tr.unique !== undefined && tr.unique !== UNIQUE_RULE) out.push(`tracking.unique must be "${UNIQUE_RULE}"`);
  if (ev && ev.autoJoin !== undefined && typeof ev.autoJoin !== 'boolean') out.push('autoJoin must be true or false');
  if (ev && ev.meter !== undefined) {
    if (!ev.meter || typeof ev.meter !== 'object' || Array.isArray(ev.meter)) out.push('meter must be an object');
    else for (const k of Object.keys(ev.meter)) {
      if (!['label', 'progress', 'done', 'celebration', 'badgeLine'].includes(k)) out.push(`meter.${k} is not a known field`);
      else if (typeof ev.meter[k] !== 'string' || !ev.meter[k].trim()) out.push(`meter.${k} must be text`);
    }
  }
  if (ev && ev.profileBadge !== undefined) {
    if (!ev.profileBadge || typeof ev.profileBadge.name !== 'string' || !ev.profileBadge.name.trim()) out.push('profileBadge.name must be text');
  }
  return out;
}

module.exports = {
  UNIQUE_RULE,
  normalizeStation,
  normalizeMode,
  normalizeBand,
  qsoTime,
  inEventWindow,
  meterConfig,
  fillWords,
  countContacts,
  isCounting,
  isLive,
  isNear,
  meterState,
  shouldCelebrate,
  validateMeterFields,
  CELEBRATE_GRACE_MS,
};
