// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// Which key edges the desktop's local sidetone plays (GitHub #1263).
//
// The main window hears two kinds of key edge:
//   'keyer'  the local software keyer's own edge (main.js keyer 'key'). On a
//            local radio this is the only kind. On a PC driving a remote
//            shack the same edge also goes to the shack.
//   'shack'  the shack's cw-state echo: the shack replays each element
//            through its jitter buffer (lib/cw-key-playout.js) and reports
//            every edge back, late.
//
// Until #1263 both kinds played the sidetone. On a remote-shack client every
// edge sounded twice, and the late key-up cut the next local element short:
// a held dah on an iambic paddle sounded as one dah and then dits. What went
// on the air was right; only the local audio was wrong.
//
// The rule: sidetone comes only from the local keyer's edges. A shack echo
// drives the keying indicator only. "Local sidetone" off: nothing plays.
// This changes local audio only; which edges go to the shack, and when,
// is untouched.
//
// Dual-mode: `require()` in tests, `window.CwSidetoneSource` in the main window.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CwSidetoneSource = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /**
   * What one key edge does in the main window.
   * @param {{source?: string, sidetoneOn?: boolean}} edge
   *   source: 'shack' for the shack's cw-state echo; anything else (or none)
   *   is the local keyer. sidetoneOn: the "Local sidetone" setting.
   * @returns {{sidetone: boolean, indicator: boolean}}
   */
  function edgeAction(edge) {
    const e = edge || {};
    const fromShack = e.source === 'shack';
    return {
      sidetone: !!e.sidetoneOn && !fromShack,
      indicator: true,
    };
  }

  return { edgeAction: edgeAction };
});
