/**
 * The POTA Stats panel's counts (GitHub #1268).
 *
 * The panel counted every park ever worked whatever the band and mode filters
 * said, so with "20m, CW" set it still showed the whole log. Now it follows
 * the filters, with an "All contacts" choice that keeps the old numbers.
 *
 * - All contacts (or no band or mode filter set): the park list as loaded
 *   (the POTA hunter CSV, parks logged here, parks found in the log), and the
 *   CSV's QSO counts, as before.
 * - Following the filters: the parks and QSOs in the log on the chosen bands
 *   and modes. The POTA CSV carries no band or mode, so only the log can say
 *   which band a park was worked on.
 * - "New on Air Now" counts POTA spots of new parks; when following the
 *   filters, only spots on the chosen bands and modes.
 *
 * Pure: the renderer hands in its maps and predicates. Dual-mode: require()
 * in the tests, window.PotaStats in the main window. Nothing at column 0
 * (test/page-script-globals-test.js).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PotaStats = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var SCOPES = ['filters', 'all'];

  /** The stored choice, read safely: anything unknown follows the filters. */
  function normScope(v) {
    return SCOPES.indexOf(v) >= 0 ? v : 'filters';
  }

  /** True when the counts follow the filters: the choice says so and a band or mode filter is set. */
  function followsFilters(scope, bands, modes) {
    return normScope(scope) === 'filters' && !!(bands || modes);
  }

  function bandOk(band, bands) {
    if (!bands) return true;
    var b = String(band || '').toLowerCase();
    if (!b) return false;
    var hit = false;
    bands.forEach(function (x) { if (String(x).toLowerCase() === b) hit = true; });
    return hit;
  }

  function modeOk(mode, modes, modeMatches) {
    if (!modes) return true;
    return modeMatches ? !!modeMatches(mode, modes) : modes.has(String(mode || '').toUpperCase());
  }

  function eachEntry(workedQsos, fn) {
    if (!workedQsos) return;
    var it = typeof workedQsos.values === 'function' ? workedQsos.values() : null;
    if (it) { var r; while (!(r = it.next()).done) (r.value || []).forEach(fn); return; }
    Object.keys(workedQsos).forEach(function (k) { (workedQsos[k] || []).forEach(fn); });
  }

  /**
   * All contacts: the park list and the CSV's counts, as the panel always showed.
   * @param {Map<string, {qsoCount?:number, location?:string}>} workedParksData
   */
  function allStats(workedParksData) {
    var qsos = 0;
    var locations = new Set();
    workedParksData.forEach(function (d) {
      qsos += (d && d.qsoCount) || 0;
      if (d && d.location) locations.add(d.location);
    });
    return { parks: workedParksData.size, qsos: qsos, locations: locations.size };
  }

  /**
   * The log's park QSOs on the chosen bands and modes.
   * @param {object} o
   * @param {Map<string, Array<{ref?:string, band?:string, mode?:string}>>} o.workedQsos  call -> log entries
   * @param {(ref:string)=>boolean} o.isPark  a ref counts as a POTA park
   * @param {Map<string, {location?:string}>} [o.workedParksData]  for each park's location
   * @param {Set<string>|null} o.bands
   * @param {Set<string>|null} o.modes
   * @param {(mode:string, modes:Set<string>)=>boolean} [o.modeMatches]
   */
  function filteredStats(o) {
    var parks = new Set();
    var qsos = 0;
    eachEntry(o.workedQsos, function (e) {
      if (!e || !e.ref) return;
      if (!bandOk(e.band, o.bands) || !modeOk(e.mode, o.modes, o.modeMatches)) return;
      var refs = String(e.ref).toUpperCase().split(/[,\s]+/).filter(function (r) { return r && o.isPark(r); });
      if (!refs.length) return;
      qsos++; // one QSO, however many parks the station was at (a two-fer)
      refs.forEach(function (r) { parks.add(r); });
    });
    var locations = new Set();
    var data = o.workedParksData;
    parks.forEach(function (r) {
      var d = data && data.get(r);
      if (d && d.location) locations.add(d.location);
    });
    return { parks: parks.size, qsos: qsos, locations: locations.size };
  }

  /**
   * POTA spots of parks new to the operator, one per park.
   * @param {Array<{source:string, reference?:string, band?:string, mode?:string}>} spots
   * @param {object} o  { isAtno(ref), bands, modes, modeMatches }; bands/modes null = any
   */
  function newOnAir(spots, o) {
    var seen = new Set();
    var n = 0;
    (spots || []).forEach(function (s) {
      if (!s || s.source !== 'pota' || !s.reference) return;
      if (!bandOk(s.band, o.bands) || !modeOk(s.mode, o.modes, o.modeMatches)) return;
      if (seen.has(s.reference)) return;
      seen.add(s.reference);
      if (o.isAtno(s.reference)) n++;
    });
    return n;
  }

  return { SCOPES: SCOPES, normScope: normScope, followsFilters: followsFilters, allStats: allStats, filteredStats: filteredStats, newOnAir: newOnAir };
});
