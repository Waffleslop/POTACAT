/**
 * TX level: a percent the operator sets (100 = unity), turned into the gain
 * applied to the microphone audio that goes to the radio.
 *
 * One rule for every TX level control: the ECHOCAT Web "TX Level" slider
 * (renderer/remote.js) and the shack-side "TX Drive" (renderer/remote-audio.html).
 * Both are 0-200 %, linear, clamped. Anything that is not a number is unity:
 * a bad value never makes the audio louder than the operator set it.
 *
 * #1177: the web TX Level slider used to scale only the meter; the audio sent
 * was the raw microphone track. micSendTrack() picks the track that carries
 * the operator's level.
 *
 * Dual-mode: require() in Node/tests, window.TxLevel in the pages, inlined
 * into ECHOCAT Web by remote-server.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TxLevel = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MIN_PCT = 0;
  const MAX_PCT = 200;

  /** Linear gain for a percent: 0..2, unity for anything that is not a finite number. */
  function gain(pct) {
    const n = (typeof pct === 'string' && pct.trim() === '') ? NaN : Number(pct);
    if (pct === null || pct === undefined || !Number.isFinite(n)) return 1;
    return Math.max(MIN_PCT, Math.min(MAX_PCT, n)) / 100;
  }

  /**
   * The microphone track to put on the WebRTC sender.
   *   raw      the getUserMedia track (what was always sent)
   *   leveled  the same audio after the TX Level gain node, or null when the
   *            page has no Web Audio graph
   * At unity the raw track goes out, exactly as before: nothing changes for an
   * operator who never touches the slider. Away from unity the leveled track
   * goes out, so the slider changes what the radio gets. With no leveled track
   * the raw one is the only audio there is.
   */
  function micSendTrack(pct, raw, leveled) {
    if (!leveled) return raw || null;
    return gain(pct) === 1 ? (raw || leveled) : leveled;
  }

  /** True when the slider can change the sent audio on this page (a Web Audio graph exists). */
  function canLevel(leveled) {
    return !!leveled;
  }

  return { MIN_PCT, MAX_PCT, gain, micSendTrack, canLevel };
});
