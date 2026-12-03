/**
 * The QRZ.com page for a callsign: https://www.qrz.com/db/<BASE CALL>.
 * QRZ indexes the station's own call, so a compound call goes to its base
 * (M/NT6B -> NT6B, W1XYZ/P -> W1XYZ; JtcatParser.baseCall, N0KAH 2026-10-14).
 * '' for anything that is not a callsign (a net name, a blank cell), so a
 * caller shows no link rather than a broken one.
 *
 * The page needs no QRZ login, so the link is offered whether or not the
 * operator has QRZ lookups on. Callers open it through main's open-external
 * allowlist (lib/external-url.js), never by navigating.
 *
 * Dual-mode: require() in Node/tests, window.QrzLink in the pages (after
 * jtcat-parser.js), inlined into ECHOCAT Web by remote-server.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('../renderer/jtcat-parser'));
  else root.QrzLink = factory(root.JtcatParser);
})(typeof self !== 'undefined' ? self : this, function (JtcatParser) {
  'use strict';

  const QRZ_DB = 'https://www.qrz.com/db/';

  /** The QRZ page for this call, or '' when it is not a callsign. */
  function qrzUrl(call) {
    const base = JtcatParser && JtcatParser.baseCall ? JtcatParser.baseCall(call) : '';
    // A callsign is letters and digits with at least one digit (every ITU call has one).
    if (!/^[A-Z0-9]{3,12}$/.test(base) || !/[0-9]/.test(base) || !/[A-Z]/.test(base)) return '';
    return QRZ_DB + encodeURIComponent(base);
  }

  return { qrzUrl, QRZ_DB };
});
