/**
 * The band a shack's WSPR band hop is on, as a remote surface shows it (#1566).
 *
 * The shack says it in the activity-state it already sends and replays at
 * connect (detail.band, docs/echocat-protocol.md). Display only: nothing here
 * can send, tune or save.
 *
 * Dual-mode: require() in the laptop's bridge (lib/remote-bridge.js) and the
 * tests, window.WsprHopBand in ECHOCAT Web.
 */
'use strict';

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (root) root.WsprHopBand = api;
})(typeof self !== 'undefined' ? self : this, function () {
  /** The band in an activity-state from a shack hopping in WSPR, else ''. An older shack names none. */
  function hopBandOf(msg) {
    const d = msg && msg.activity === 'wspr' ? msg.detail : null;
    return d && d.hopping === true && typeof d.band === 'string' ? d.band : '';
  }

  /**
   * ECHOCAT Web's band list follows the hops. The page also tunes the shack
   * from that list by itself (at a reconnect, and when the FT8 tab opens), so
   * the operator's own pick is kept apart and put back before it does.
   */
  function follower(select) {
    let own = null; // the operator's pick while the list shows a hop; null = the list is the pick
    function restore() {
      if (own !== null) select.value = own;
      own = null;
    }
    return {
      onActivity(msg) {
        if (!msg || msg.activity !== 'wspr') { restore(); return; }
        const band = hopBandOf(msg);
        if (!band || !Array.from(select.options).some((o) => o.value === band)) return;
        if (own === null) own = select.value;
        select.value = band;
      },
      restore,
      /** The operator chose from the list: what it shows is the pick. */
      picked() { own = null; },
    };
  }

  return { hopBandOf, follower };
});
