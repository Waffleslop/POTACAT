/**
 * The spot an ECHOCAT spot pick names, for the desktop table's outline (GitHub #1273).
 *
 * ECHOCAT's tune message carries the spot's frequency and mode, not its
 * callsign, so the desktop matches it against its own live spots. The table's
 * pin (lastTunedSpot) shows a row even past every filter, so a guess is worse
 * than nothing: a busy digital dial (14074 with 16 FT8 spots) would pin a
 * random row into an "SSB only" view (KF8ELA 2026-05-04). So a spot is picked
 * only when exactly one live spot sits at that frequency (within 0.5 kHz) in
 * that mode; otherwise nothing is pinned and the table keeps its quiet
 * "on frequency" marks.
 *
 * Dual-mode: require() in the tests, window.RemoteTunePick in the main window.
 * Nothing at column 0 (test/page-script-globals-test.js).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RemoteTunePick = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var TOLERANCE_KHZ = 0.5;

  /**
   * @param {Array<{frequency:string|number, mode?:string}>} spots  the main window's spot list
   * @param {string|number} freqKhz  from the tune message
   * @param {string} mode  from the tune message (a spot pick always has one)
   * @param {(spot:object)=>boolean} [isLive]  Max Spot Age (lib/spot-age.js); default: all live
   * @returns {object|null} the one spot, or null when none or more than one match
   */
  function pickSpot(spots, freqKhz, mode, isLive) {
    var khz = parseFloat(freqKhz);
    var m = String(mode || '').trim().toUpperCase();
    if (!(khz > 0) || !m) return null;
    var hits = (spots || []).filter(function (s) {
      if (!s) return false;
      if (!(Math.abs(parseFloat(s.frequency) - khz) < TOLERANCE_KHZ)) return false;
      if (String(s.mode || '').trim().toUpperCase() !== m) return false;
      return isLive ? !!isLive(s) : true;
    });
    return hits.length === 1 ? hits[0] : null;
  }

  return { pickSpot: pickSpot, TOLERANCE_KHZ: TOLERANCE_KHZ };
});
