/**
 * JTCAT's receive audio delay ("audio latency"): how far an automatic value may
 * go, and what the JTCAT window says about it (#1233). Pure.
 *
 * The delay only corrects what is SHOWN: the DT column of FT8/FT4/FT2 decodes,
 * and the time given to an MSK144 ping, the ping's even or odd period included.
 * The engine's tick (when a decode runs), the slot stamped on an FT8/FT4/FT2
 * decode and every transmit path read the clock itself.
 *
 * AUTO_LIMIT_MS, from lib/ft8-engine.js: the audio handed to the decoder is one
 * whole slot ending 800 ms before the slot does (DECODE_LEAD_MS), so for FT8 it
 * covers -0.8 s to 14.2 s. A signal sent on time runs from 0.5 s to 13.14 s.
 * It is complete in there while it arrives at most 1060 ms late or 1300 ms
 * early (FT4: 5.54 s in a window ending at 6.7 s, 1160 ms late). Within
 * 1000 ms the correction is cosmetic and harmless. Past it the start or the end
 * of every signal is cut off, so the number points at a real fault (this
 * computer's clock, a sound system that queues audio) and must be shown, not
 * quietly subtracted. An operator who knows the delay is right sets it by hand,
 * up to MANUAL_LIMIT_MS, and the limit does not apply.
 */
(function (root) {
  'use strict';
  const AUTO_LIMIT_MS = 1000;
  const MANUAL_LIMIT_MS = 3000;

  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);

  /** May the automatic calibration use this value? */
  function autoPlausible(ms) {
    const n = num(ms);
    return n !== null && Math.abs(n) <= AUTO_LIMIT_MS;
  }

  /** Where the automatic calibration starts from a saved value (0 when it is not plausible). */
  function autoStartMs(saved) {
    return autoPlausible(saved) ? num(saved) : 0;
  }

  /** A value typed by the operator: whole ms inside the engine's range. */
  function clampManual(ms) {
    const n = parseInt(ms, 10);
    return isNaN(n) ? 0 : Math.max(-MANUAL_LIMIT_MS, Math.min(MANUAL_LIMIT_MS, n));
  }

  /**
   * What the window shows. `engineMs` / `refusedMs` come from a running FT8
   * family engine (undefined with none running): the value in use, and the
   * measured value the limit turned down, or null.
   */
  function stateFor({ manual, savedMs, engineMs, refusedMs } = {}) {
    if (manual && num(savedMs) !== null) return { manual: true, ms: clampManual(savedMs), refusedMs: null };
    const live = num(engineMs);
    return { manual: false, ms: live !== null ? live : autoStartMs(savedMs), refusedMs: num(refusedMs) };
  }

  const secs = (ms) => (Math.abs(ms) / 1000).toFixed(1);

  /** The line under the control. '' when there is nothing to add. */
  function statusText(st) {
    const s = st || {};
    if (s.manual) return 'Set by hand. It stays at this value until you choose Automatic.';
    if (typeof s.refusedMs !== 'number') return '';
    const dir = s.refusedMs > 0 ? 'late' : 'early';
    return `Signals measure ${secs(s.refusedMs)} seconds ${dir}. That is too much to correct by itself, so DT shows it. `
      + "Check this computer's clock first, then the sound device. Weak stations can be missed while it is this far off. "
      + 'If you know this delay is normal for your radio, use the measured value.';
  }

  /** The one-time notice in the window, or null. */
  function notice(st) {
    const s = st || {};
    if (s.manual || typeof s.refusedMs !== 'number') return null;
    return {
      message: `Received signals look ${secs(s.refusedMs)} seconds ${s.refusedMs > 0 ? 'late' : 'early'}`,
      sub: "Check this computer's clock, then the sound device. Options > Receive audio has the details.",
    };
  }

  const api = { AUTO_LIMIT_MS, MANUAL_LIMIT_MS, autoPlausible, autoStartMs, clampManual, stateFor, statusText, notice };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.JtcatLatency = api;
})(typeof window !== 'undefined' ? window : null);
