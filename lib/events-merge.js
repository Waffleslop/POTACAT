/**
 * The event list the app runs on: the potacat.com feed (events/active.json,
 * or its cached copy) plus every built-in event the feed does not carry.
 *
 * The feed used to REPLACE the built-in list, so an event that shipped in a
 * release stayed invisible on every install until someone also published it
 * to the feed: the 12 Days of Christmas board (#1298) was in the build and
 * in no view at all, because the feed held only Route 66, America 250,
 * 13 Colonies and WRTC (Casey, 2026-12-14).
 *
 * Rules:
 * - The feed wins on every id it carries (it can correct a built-in).
 * - A built-in event the feed does not carry is added, unless it has ended
 *   (a past event stays gone once the feed drops it) or the feed lists its
 *   id under `withdrawn` (the way to take a built-in down without a release).
 *   Older clients ignore `withdrawn`.
 * - With no feed at all, the built-in list as it is.
 */
'use strict';

function eventEndMs(ev) {
  const sched = ev && Array.isArray(ev.schedule) ? ev.schedule : [];
  let end = null;
  for (const s of sched) {
    const t = s && Date.parse(s.end);
    if (Number.isFinite(t) && (end === null || t > end)) end = t;
  }
  return end; // null: no schedule, never ends
}

/**
 * @param {Array|null} feedEvents events from the feed or its cache (null when none)
 * @param {Array} builtinEvents BUILTIN_EVENTS.events
 * @param {{withdrawn?: string[], now?: number}} [opts]
 * @returns {Array} the list to run on
 */
function mergeEvents(feedEvents, builtinEvents, opts) {
  const builtins = Array.isArray(builtinEvents) ? builtinEvents.filter((e) => e && e.id) : [];
  if (!Array.isArray(feedEvents)) return builtins.slice();
  const o = opts || {};
  const now = Number.isFinite(o.now) ? o.now : Date.now();
  const withdrawn = new Set(Array.isArray(o.withdrawn) ? o.withdrawn.filter((x) => typeof x === 'string') : []);
  const out = feedEvents.filter((e) => e && e.id);
  const have = new Set(out.map((e) => e.id));
  for (const ev of builtins) {
    if (have.has(ev.id) || withdrawn.has(ev.id)) continue;
    const end = eventEndMs(ev);
    if (end !== null && end < now) continue;
    out.push(ev);
  }
  return out;
}

module.exports = { mergeEvents, eventEndMs };
