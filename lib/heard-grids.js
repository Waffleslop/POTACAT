'use strict';
// The grid each station last SAID on the air (Casey, via the echocat session,
// 2026-11-02): a QSO started by clicking a station's RR73 or report carried no
// grid, because the grid came only from the clicked message's own text, even
// when that station's CQ with a grid was decoded minutes earlier. Main notes
// every decoded grid here and fills a QSO's missing grid from it (reply
// handlers and jtcatAutoLog). A grid heard is a grid said by them, so it
// counts as `gridHeard` like one in the clicked message.

const DEFAULT_TTL_MS = 3 * 60 * 60 * 1000; // a station rarely moves within an activation
// The decode badge (Casey 2026-11-30): a station's RR73, 73 or report carries
// no grid, so its G (new grid) mark comes from the grid it said in the last
// 30 minutes. Shorter than the log fill above so a rover who has moved on
// stops showing the old grid; a newly decoded grid replaces it at once.
const BADGE_TTL_MS = 30 * 60 * 1000;
const GRID_RE = /^[A-R]{2}[0-9]{2}([A-Xa-x]{2})?$/;
// The grid at the end of a message ("CQ K1ABC FN42", "W9XYZ K1ABC FN42"),
// never an RR73 / RR99 exchange.
const MSG_GRID_RE = /\b([A-R]{2}\d{2})\s*$/i;
const key = (call) => String(call || '').trim().toUpperCase().replace(/^<|>$/g, '');

class HeardGrids {
  constructor({ ttlMs = DEFAULT_TTL_MS, max = 2000, now = () => Date.now() } = {}) {
    this._ttl = ttlMs; this._max = max; this._now = now;
    this._map = new Map(); // CALL -> { grid, at }
  }
  note(call, grid) {
    const c = key(call);
    const g = String(grid || '').trim().toUpperCase();
    if (!c || !GRID_RE.test(g) || /^RR\d{2}$/.test(g)) return false;
    this._map.delete(c);
    this._map.set(c, { grid: g, at: this._now() });
    if (this._map.size > this._max) this._map.delete(this._map.keys().next().value);
    return true;
  }
  /** The grid heard from `call` within the TTL, or ''. */
  get(call) {
    const e = this.lookup(call);
    return e ? e.grid : '';
  }
  /**
   * { grid, ageMs } heard from `call` within the TTL (and within `maxAgeMs`
   * when given), or null. A shorter maxAgeMs hides the entry without
   * forgetting it, so the log fill still finds it.
   */
  lookup(call, maxAgeMs) {
    const c = key(call);
    const e = this._map.get(c);
    if (!e) return null;
    const age = this._now() - e.at;
    if (age > this._ttl) { this._map.delete(c); return null; }
    if (Number.isFinite(maxAgeMs) && age > maxAgeMs) return null;
    return { grid: e.grid, ageMs: age };
  }
  get size() { return this._map.size; }
}

/** The grid a decoded message carries at its end, or ''. */
function gridInMessage(text) {
  const m = String(text || '').match(MSG_GRID_RE);
  return m && !/^RR\d{2}$/i.test(m[1]) ? m[1].toUpperCase() : '';
}

/**
 * Sets a decode's grid and G (new grid) flag. A grid in the message is noted
 * and used. With none, a reply, report, RR73 or 73 from a station that said
 * its grid in the last BADGE_TTL_MS takes that grid, marked gridFromMemory
 * (minutes since it was heard). A CQ with no grid stays without one: Hunt
 * never answers a CQ on a grid it did not hear in that CQ (docs/JTCAT.md).
 * `workedGrids` is the roster's Set of 4-character grids worked.
 */
function enrichDecodeGrid(r, call, heard, workedGrids) {
  if (!r) return;
  const said = gridInMessage(r.text);
  if (said) {
    r.grid = said;
    r.newGrid = !workedGrids.has(said);
    heard.note(call, said);
    return;
  }
  if (/^CQ\s/i.test(String(r.text || '').trim())) return;
  const e = heard.lookup(call, BADGE_TTL_MS);
  if (!e) return;
  const g = e.grid.slice(0, 4);
  r.grid = g;
  r.newGrid = !workedGrids.has(g);
  r.gridFromMemory = Math.floor(e.ageMs / 60000);
}

module.exports = { HeardGrids, DEFAULT_TTL_MS, BADGE_TTL_MS, gridInMessage, enrichDecodeGrid };
