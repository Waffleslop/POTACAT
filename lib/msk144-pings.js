/**
 * MSK144 pings on screen (#685): one list per receive period, fed live and
 * then by the period's batch, with no duplicates.
 *
 * Main sends each ping the moment it decodes (`jtcat-msk144-ping`, lightly
 * enriched) and, about 0.8 s before the period ends, the whole period again
 * (`jtcat-decode`, mode MSK144, fully enriched). The batch updates the pings
 * already shown and adds any the live channel missed; it never doubles a row.
 * A ping is the same ping when its period, text and ping time (one decimal)
 * match. A late ping (decoded after its batch went out) joins its own period.
 *
 * Also the words the JTCAT window and ECHOCAT Web show around the list
 * ("Listening for pings, 6 m, 15 s", "3 pings this cycle").
 *
 * Dual-mode: require() in Node/tests, window.Msk144Pings in the JTCAT window
 * (<script src>) and ECHOCAT Web (inlined by remote-server).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Msk144Pings = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULT_MAX_PERIODS = 50;

  function num(v) { if (v == null || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; }

  /** The period a ping belongs to: its own periodStartMs, else the clock floored to the T/R period. */
  function periodStartOf(msg, now) {
    const p = num(msg && msg.periodStartMs);
    if (p !== null) return p;
    const tr = (num(msg && msg.trSec) || 15) * 1000;
    const t = num(now) !== null ? now : Date.now();
    return Math.floor(t / tr) * tr;
  }

  /** "<period>|<text>|<ping time, one decimal>": one ping, however often it arrives. */
  function pingKey(periodStartMs, ping) {
    const t = num(ping && ping.tPing);
    return String(periodStartMs) + '|' + String((ping && ping.text) || '').trim() + '|' + (t === null ? '' : t.toFixed(1));
  }

  function create(opts) {
    const o = opts || {};
    return { periods: [], byStart: {}, maxPeriods: o.maxPeriods > 0 ? o.maxPeriods : DEFAULT_MAX_PERIODS };
  }

  function clear(state) {
    state.periods.length = 0;
    state.byStart = {};
  }

  function sortPings(list) {
    list.sort(function (a, b) { return (num(a.tPing) || 0) - (num(b.tPing) || 0); });
  }

  function periodFor(state, start, msg) {
    let p = state.byStart[start];
    if (!p) {
      p = { periodStartMs: start, slot: (msg && msg.slot) || null, trSec: num(msg && msg.trSec) || null, pings: [], keys: {}, batched: false };
      state.byStart[start] = p;
      state.periods.push(p);
      state.periods.sort(function (a, b) { return a.periodStartMs - b.periodStartMs; });
      while (state.periods.length > state.maxPeriods) {
        const old = state.periods.shift();
        delete state.byStart[old.periodStartMs];
      }
    } else {
      if (!p.slot && msg && msg.slot) p.slot = msg.slot;
      if (!p.trSec && msg && num(msg.trSec)) p.trSec = num(msg.trSec);
    }
    return p;
  }

  // Fold one ping into its period. Returns the stored object and whether it is new.
  function fold(p, ping, now) {
    const key = pingKey(p.periodStartMs, ping);
    const had = p.keys[key];
    if (had) {
      // The fuller copy wins field by field; when it first arrived stays.
      const arrived = had._arrivedAt;
      Object.assign(had, ping);
      had._arrivedAt = arrived;
      had.mode = 'MSK144';
      had.periodStartMs = p.periodStartMs;
      if (!had.slot) had.slot = p.slot;
      return { ping: had, isNew: false };
    }
    const d = Object.assign({}, ping);
    d.mode = 'MSK144';
    d.periodStartMs = p.periodStartMs;
    if (!d.slot) d.slot = p.slot;
    d._arrivedAt = num(now) !== null ? now : Date.now();
    p.keys[key] = d;
    p.pings.push(d);
    return { ping: d, isNew: true };
  }

  /**
   * A live ping: { periodStartMs, slot, trSec, ping }. Returns
   * { period, ping, added: [ping] when new else [] }.
   */
  function addPing(state, msg, now) {
    if (!msg || !msg.ping) return { period: null, ping: null, added: [] };
    const p = periodFor(state, periodStartOf(msg, now), msg);
    const r = fold(p, msg.ping, now);
    sortPings(p.pings);
    return { period: p, ping: r.ping, added: r.isNew ? [r.ping] : [] };
  }

  /**
   * A period's batch: { periodStartMs, slot, trSec, results }. Pings already
   * shown take the batch's fields; the ones the live channel missed are added
   * (and returned in `added`). A ping shown live but missing from the batch
   * stays: it was heard.
   */
  function applyBatch(state, data, now) {
    if (!data) return { period: null, added: [] };
    const p = periodFor(state, periodStartOf(data, now), data);
    const added = [];
    const results = Array.isArray(data.results) ? data.results : [];
    for (let i = 0; i < results.length; i++) {
      const r = fold(p, Object.assign({ slot: data.slot }, results[i]), now);
      if (r.isNew) added.push(r.ping);
    }
    p.batched = true;
    sortPings(p.pings);
    return { period: p, added: added };
  }

  function periodOf(state, start) { return state.byStart[start] || null; }
  function newest(state) { return state.periods.length ? state.periods[state.periods.length - 1] : null; }
  function isNewest(state, start) { const n = newest(state); return !!n && n.periodStartMs === start; }

  /** Pings heard in one period (0 when none or unknown). */
  function countIn(state, start) {
    const p = state.byStart[start];
    return p ? p.pings.length : 0;
  }

  /** "HH:MM:SS" UTC of a period start. */
  function utcLabel(ms) {
    const d = new Date(Number(ms) || 0);
    const z = function (n) { return String(n).padStart(2, '0'); };
    return z(d.getUTCHours()) + ':' + z(d.getUTCMinutes()) + ':' + z(d.getUTCSeconds());
  }

  /** '6m' -> '6 m', '70cm' -> '70 cm'. */
  function bandLabel(band) {
    const m = /^(\d+(?:\.\d+)?)\s*(cm|mm|m)$/i.exec(String(band || '').trim());
    return m ? m[1] + ' ' + m[2].toLowerCase() : String(band || '');
  }

  /** "3 pings this cycle", "1 ping this cycle", "No pings yet this cycle". */
  function countText(n) {
    const c = num(n) || 0;
    if (c <= 0) return 'No pings yet this cycle';
    return c + (c === 1 ? ' ping' : ' pings') + ' this cycle';
  }

  /**
   * The status line. s: { band, trSec, count, transmitting, stopped }.
   * "Listening for pings, 6 m, 15 s" / "Transmitting, 6 m, 15 s".
   */
  function statusText(s) {
    const o = s || {};
    const parts = [];
    if (o.band) parts.push(bandLabel(o.band));
    if (num(o.trSec)) parts.push(num(o.trSec) + ' s');
    const where = parts.length ? ', ' + parts.join(', ') : '';
    if (o.stopped) return 'Stopped' + where;
    if (o.transmitting) return 'Transmitting' + where;
    return 'Listening for pings' + where;
  }

  return { pingKey, periodStartOf, create, clear, addPing, applyBatch, periodOf, newest, isNewest, countIn,
    utcLabel, bandLabel, countText, statusText, DEFAULT_MAX_PERIODS };
});
