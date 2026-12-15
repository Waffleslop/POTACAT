'use strict';
/**
 * Rules for a log form's report and grid boxes, shared by main (lib/qso-expand.js)
 * and the forms, so a form shows the report main would write and never a second
 * copy of the rule.
 *
 *   defaultRst   the report an empty RST field gets: 59 phone, 599 CW, -00 for
 *                the digital modes (what JTCAT and the mobile-device path have
 *                always written; "59" on an FT8 contact was the KW4N complaint)
 *   rstOnModeChange  the report a box shows after the mode changes: it follows
 *                the mode while it still holds the value the form put there,
 *                and a report the operator typed is never replaced
 *   gridField    the Grid box: blank is fine, a 4 or 6 character Maidenhead
 *                locator is upper-cased and kept, anything else is refused
 *                (Casey 2026-12-15: the Logbook's New QSO form had no grid box,
 *                so an FT8 contact went in with only QRZ's grid, or none)
 *
 * Dual-mode: require() in main and tests, window.LogFields in the Logbook
 * pop-out.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LogFields = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const PHONE = new Set(['SSB', 'USB', 'LSB', 'AM', 'FM', 'DV', 'FREEDV', 'DIGITALVOICE']);
  const CW = new Set(['CW', 'CW-R', 'CWR']);
  // Field (A-R), square (0-9), optional subsquare (A-X).
  const GRID_RE = /^[A-R]{2}[0-9]{2}([A-X]{2})?$/;

  function defaultRst(mode) {
    const m = String(mode || '').toUpperCase();
    if (CW.has(m)) return '599';
    if (PHONE.has(m) || !m) return '59';
    return '-00';
  }

  /**
   * `current` is the box's text, `lastAuto` the value the form last put in it
   * ('' = none yet). Returns the text the box should show for `mode`.
   */
  function rstOnModeChange(current, lastAuto, mode) {
    const cur = String(current == null ? '' : current).trim();
    if (cur === '' || cur === String(lastAuto == null ? '' : lastAuto).trim()) return defaultRst(mode);
    return cur;
  }

  /** { grid, ok }: grid is the upper-cased locator ('' when blank or refused). */
  function gridField(text) {
    const g = String(text == null ? '' : text).trim().toUpperCase();
    if (!g) return { grid: '', ok: true };
    return GRID_RE.test(g) ? { grid: g, ok: true } : { grid: '', ok: false };
  }

  return { defaultRst, rstOnModeChange, gridField };
});
