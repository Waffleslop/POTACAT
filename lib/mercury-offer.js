/**
 * What POTACAT offers of Mercury while it is experimental — SHARED between
 * main and the main window.
 *
 * Casey, 2026-11-22 (docs/mercury-winlink-modem-plan.md, decisions 5 and 6):
 * - Bandwidth 2750 is hidden. Mercury runs BW2750 at 2300's speed today, so
 *   offering it would promise speed that is not there. A 2750 saved before
 *   this reads back as 2300.
 * - The July 2026 chat and file window (More > Mercury HF Data) is hidden
 *   until Mercury has been used on the air. Its code stays; only the menu
 *   entry is gated, by `settings.mercuryChatWindow` (default off, no switch in
 *   Settings yet) together with the existing `enableMercury`.
 *
 * Dual-mode: Node `require()` gets `module.exports`; the browser (plain
 * <script> tag) gets `window.MercuryOffer`. No DOM or Node dependencies.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MercuryOffer = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var BANDWIDTHS = [500, 2300];
  var DEFAULT_BANDWIDTH = 2300;

  /** A stored or chosen bandwidth, kept to the offered ones (else 2300). */
  function bandwidthChoice(v) {
    var n = parseInt(v, 10);
    return BANDWIDTHS.indexOf(n) >= 0 ? n : DEFAULT_BANDWIDTH;
  }

  /**
   * The port Mercury listens on (#1057). Mercury also opens the next port up
   * for its data, so 65534 is the highest one that works. Anything else gives
   * the fallback: the port already saved, or 8300.
   */
  var DEFAULT_PORT = 8300;
  var MAX_PORT = 65534;
  var BROADCAST_PORT = 8100;
  function validPort(v) {
    var t = String(v == null ? '' : v).trim();
    var n = /^\d{1,5}$/.test(t) ? Number(t) : 0;
    return n >= 1 && n <= MAX_PORT ? n : 0;
  }
  function portChoice(v, fallback) {
    return validPort(v) || validPort(fallback) || DEFAULT_PORT;
  }

  function isThisComputer(h) {
    h = String(h || '').trim().toLowerCase();
    return !h || h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
  }

  /**
   * One plain sentence when the typed port will not work, else ''.
   * o.saved: the port in use now. o.broadcastPort: Mercury's own third port.
   * o.others: [{ name, on, host, port }], the VARA programs, each of which
   * also uses the next port up.
   */
  function portNote(v, o) {
    o = o || {};
    var n = validPort(v);
    if (!n) return 'The port must be a whole number from 1 to ' + MAX_PORT + '. Until it is, POTACAT keeps using ' + portChoice(o.saved) + '.';
    var b = validPort(o.broadcastPort) || BROADCAST_PORT;
    if (n === b || n + 1 === b) return 'Mercury already uses port ' + b + ' itself. Choose another port, for example 8400.';
    var others = o.others || [];
    for (var i = 0; i < others.length; i++) {
      var x = others[i], p = validPort(x.port);
      if (!x.on || !p || !isThisComputer(x.host) || Math.abs(p - n) > 1) continue;
      return x.name + ' is set to port ' + p + ', and each program also uses the next port up, so they cannot both run. Choose another port for Mercury, for example 8400.';
    }
    return '';
  }

  /** Is More > Mercury HF Data shown? Off unless both settings say so. */
  function chatWindowOffered(settings) {
    var s = settings || {};
    return s.enableMercury === true && s.mercuryChatWindow === true;
  }

  return {
    BANDWIDTHS: BANDWIDTHS,
    DEFAULT_BANDWIDTH: DEFAULT_BANDWIDTH,
    DEFAULT_PORT: DEFAULT_PORT,
    MAX_PORT: MAX_PORT,
    bandwidthChoice: bandwidthChoice,
    portChoice: portChoice,
    portNote: portNote,
    chatWindowOffered: chatWindowOffered,
  };
});
