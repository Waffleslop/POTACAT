/**
 * Whether ECHOCAT Web's VFO tab shows its PTT row for the radio's mode (#190).
 *
 * Voice modes (USB, LSB, SSB, FM, AM, FreeDV) show it. CW and data modes
 * (DIGU, FT8, PKTUSB, RTTY...) hide it on purpose. A mode that is not known
 * yet (no readback: an FT-891 that never answered MD0; kept the row hidden
 * for minutes) shows it, the same as the main PTT button. This is the UI
 * only; keying has its own guards.
 *
 * isCwMode (Casey 2026-12-10, "hide ptt in cw"): in CW the radio stays in CW
 * when PTT keys (lib/ptt-mode-swap.js gives CW no data mode), so a PTT press
 * keys a carrier-less transmitter and, remotely, opens the mic for nothing.
 * Every PTT button (the VFO window, ECHOCAT Web) hides in CW, a held PTT is
 * let go when the mode becomes CW, and a press arriving in CW does nothing.
 * CW keying (paddle, straight key, CW macros, KEY/TUNE) never goes through
 * PTT and is not touched.
 *
 * Dual-mode: Node require() gets module.exports; ECHOCAT Web has it inlined
 * by remote-server as window.VfoPttRow; the VFO window loads it as a script.
 * Pure.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VfoPttRow = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const VOICE = ['SSB', 'USB', 'LSB', 'FM', 'AM'];

  /** @param {string|null|undefined} mode the radio's mode as read over CAT */
  function showVfoPttRow(mode) {
    const m = String(mode == null ? '' : mode).trim().toUpperCase();
    if (!m) return true;
    return VOICE.indexOf(m) !== -1 || m.indexOf('FREEDV') === 0;
  }

  /**
   * The radio is in a CW mode, whatever the rig code calls it: CW, CW-R, CWR,
   * CW-U, CWU, CW-L, CWL (and CW-USB / CW-LSB, spaces or underscores).
   * An unknown mode ('' / null) is not CW.
   * @param {string|null|undefined} mode
   */
  function isCwMode(mode) {
    const m = String(mode == null ? '' : mode).trim().toUpperCase().replace(/[-_ ]/g, '');
    return /^CW(R|U|L|USB|LSB)?$/.test(m);
  }

  /** The VFO window shows its PTT button for this mode: everywhere but CW. */
  function showPttButton(mode) {
    return !isCwMode(mode);
  }

  return { showVfoPttRow, isCwMode, showPttButton };
});
