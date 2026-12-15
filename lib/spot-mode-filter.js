/**
 * The spot list's Mode filter: which entry a spot's mode falls under, and the
 * entry the radio's own mode means for "Radio".
 *
 * One rule for every surface: the main window's Mode filter (renderer/app.js),
 * ECHOCAT Web's (renderer/remote.js, inlined by lib/remote-server.js) and the
 * phone app (a copy of these rules, by handoff).
 *
 * AM (2026-12-01): AM is its own entry. Before, the desktop had no AM entry,
 * so an AM spot showed only under "All", and ECHOCAT Web put it under
 * "Other". AM is the mode AM exactly: AMTOR, a word that only starts with AM,
 * is not AM.
 *
 * Saved filters from before AM:
 * - Desktop: the saved list is the ticked modes. An operator who ticked modes
 *   had AM spots hidden (no entry matched them), so AM starts unticked and the
 *   list shows what it showed before, the way FT2 arrived unticked.
 * - ECHOCAT Web and the phone (settings.echoFilters): AM spots were "Other".
 *   A saved list with Other ticked and no AM entry yet gains AM, so those AM
 *   spots stay in view. A client that knows the AM entry says so with
 *   `amEntry: true` in what it sends, so an AM untick it makes is kept.
 *
 * Dual-mode: require() in main and tests, window.SpotModeFilter in the
 * renderer and ECHOCAT Web.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SpotModeFilter = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** Spot modes the desktop's DIGI entry (Radio in a data mode) covers. */
  var DIGI_MODES = ['FT8', 'FT4', 'FT2', 'MSK144', 'RTTY', 'FREEDV', 'JT65', 'JT9', 'PSK31', 'OLIVIA', 'MFSK', 'DATA', 'DIGU', 'DIGL'];

  /** ECHOCAT Web's entries that a spot mode names directly. */
  var WEB_MODES = ['CW', 'SSB', 'AM', 'FT8', 'FT4', 'FT2', 'JS8', 'FM', 'RTTY', 'PSK31', 'JTTY', 'FREEDV'];

  function up(mode) { return String(mode == null ? '' : mode).trim().toUpperCase(); }

  /** True for an AM spot. Exact: AMTOR or any other word that starts with AM is not AM. */
  function isAm(mode) { return up(mode) === 'AM'; }

  function isFreedv(m) { return m === 'FREEDV' || m === 'DV' || m.indexOf('FREEDV') === 0; }

  /**
   * The desktop Mode filter: does a spot with this mode show under the ticked
   * entries? `selected` is a Set of entry values, or null for All. A spot with
   * no mode shows only under All (M7XFY 2026-05-24: a specific filter means
   * specific).
   */
  function matches(spotMode, selected) {
    if (!selected) return true;
    var m = up(spotMode);
    if (!m) return false;
    if (selected.has(m)) return true;
    if (selected.has('SSB') && (m === 'USB' || m === 'LSB')) return true;
    // The combined FT8/4/2 entry of 2026-05 to 2026-11 (a saved "FT").
    if (selected.has('FT') && (m === 'FT8' || m === 'FT4' || m === 'FT2')) return true;
    if (selected.has('DIGI') && DIGI_MODES.indexOf(m) !== -1) return true;
    if (selected.has('FREEDV') && isFreedv(m)) return true;
    return false;
  }

  /** The desktop entry the radio's CAT mode means, for Mode: Radio; null = no filter. */
  function radioModeToFilter(catMode) {
    if (!catMode) return null;
    var m = up(catMode);
    if (m === 'CW' || m === 'CW-L' || m === 'CWL' || m === 'CW-U' || m === 'CWU' || m === 'CWR') return 'CW';
    if (m === 'USB' || m === 'LSB' || m === 'SSB') return 'SSB';
    // The radio in AM shows AM spots (it used to show SSB ones: there was no AM entry).
    if (m === 'AM' || m === 'SAM' || m === 'AMN' || m === 'AM-N' || m === 'AMS') return 'AM';
    if (m === 'FM' || m === 'NFM' || m === 'WFM' || m === 'FM-N' || m === 'FMN') return 'FM';
    if (m === 'RTTY' || m === 'RTTY-U' || m === 'RTTY-L' || m === 'RTTYR' || m === 'RTTY-LSB' || m === 'RTTY-USB') return 'RTTY';
    if (m === 'FT8') return 'FT8';
    if (m === 'FT4') return 'FT4';
    if (m === 'FREEDV') return 'FREEDV';
    // DATA modes (DIGU/PKTUSB/DIGL/PKTLSB) and PSK show all digital spots.
    if (m === 'DIGU' || m === 'PKTUSB' || m === 'DIGL' || m === 'PKTLSB' || m === 'PSK') return 'DIGI';
    return null;
  }

  /**
   * ECHOCAT Web's entry for a spot: one of WEB_MODES, 'unknown' (no mode
   * listed; some POTA activators spot only a frequency) or 'other'.
   */
  function webCategory(mode) {
    var m = up(mode);
    if (!m) return 'unknown';
    if (m === 'USB' || m === 'LSB') return 'SSB';
    if (isFreedv(m)) return 'FREEDV';
    if (WEB_MODES.indexOf(m) !== -1) return m;
    return 'other';
  }

  /**
   * ECHOCAT's saved mode list (settings.echoFilters.modes) as a client with the
   * AM entry reads it: a list made before AM had its own entry, with Other
   * ticked, gains AM (those AM spots were Other). Returns the list (a new
   * array when changed); null stays null (All).
   */
  function echoModes(filters) {
    var modes = filters && Array.isArray(filters.modes) ? filters.modes : null;
    if (!modes) return modes;
    if (filters.amEntry === true) return modes;
    if (modes.indexOf('other') === -1 || modes.indexOf('AM') !== -1) return modes;
    return modes.concat(['AM']);
  }

  return {
    DIGI_MODES: DIGI_MODES, WEB_MODES: WEB_MODES,
    isAm: isAm, matches: matches, radioModeToFilter: radioModeToFilter,
    webCategory: webCategory, echoModes: echoModes,
  };
});
