/**
 * The tones of the desktop-made CW audio copy sent to the phone (GitHub #1270).
 *
 * When a CW macro goes out from ECHOCAT, the hidden remote-audio window
 * synthesizes the whole message at once (one oscillator per dit or dah,
 * scheduled ahead) and mixes it into the audio streamed to the phone. Before
 * this there was no way to call those tones back, so after Stop the radio
 * stopped but the phone kept hearing the rest of the message.
 *
 * This keeps the scheduled tones so a Stop can silence them. Audio only: it
 * never touches keying.
 *
 * Dual-mode: require() in the tests, window.CwSidetoneVoices in
 * renderer/remote-audio.html. Nothing at column 0
 * (test/page-script-globals-test.js).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CwSidetoneVoices = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /**
   * A list of scheduled tones.
   * add(osc, env, endTime, now): keep one tone (env, the gain node, may be null);
   *   tones already past their end at `now` are dropped first.
   * stopAll(): silence every tone still kept, at once; returns how many.
   */
  function create() {
    var voices = [];

    function prune(now) {
      if (!(now >= 0)) return;
      voices = voices.filter(function (v) { return !(v.endTime < now); });
    }

    function add(osc, env, endTime, now) {
      if (!osc) return;
      prune(now);
      voices.push({ osc: osc, env: env || null, endTime: Number(endTime) || 0 });
    }

    function stopAll() {
      var list = voices;
      voices = [];
      list.forEach(function (v) {
        // Each step on its own: a node that already stopped can throw, and
        // the rest must still go quiet.
        try { if (v.env && v.env.gain) { v.env.gain.cancelScheduledValues(0); v.env.gain.value = 0; } } catch (e) { /* already gone */ }
        try { v.osc.stop(0); } catch (e) { /* already stopped */ }
        try { v.osc.disconnect(); } catch (e) { /* already disconnected */ }
      });
      return list.length;
    }

    function size() { return voices.length; }

    return { add: add, stopAll: stopAll, size: size };
  }

  return { create: create };
});
