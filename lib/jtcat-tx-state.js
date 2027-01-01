// The JTCAT window's TX button and the real TX state. Used by lib/jtcat-manager.js
// (watch) and the window (button); nothing here transmits.
//
// The button used to guess from the QSO: a QSO under way read "TX On" though
// the operator had turned TX off, and after a QSO it read "TX Off" while Hunt
// was still going to transmit. The main process now tells the window
// (jtcat-tx-on) whenever an engine's TX is enabled or disabled.
(function () {
'use strict';

/** Call changed() after engine._txEnabled is set to something else. An engine
 *  that keeps its own accessor (JS8) is left alone: it has its own window. */
function watch(engine, changed) {
  if (!engine || '_txEnabled' in Object.getPrototypeOf(engine)) return;
  let on = engine._txEnabled;
  Object.defineProperty(engine, '_txEnabled', {
    configurable: true, enumerable: true,
    get: () => on,
    set(v) { const was = !!on; on = v; if (was !== !!v) changed(); },
  });
}

/** The button: show(on) draws it. */
function button(show) {
  let known = false;
  return {
    /** What the main process says. null: it does not know (the QSO runs on
     *  another shack), so the guesses below count again. */
    real(on) { known = typeof on === 'boolean'; if (known) show(on); },
    /** From the QSO or Run state, for a shack that does not say. */
    guess(on) { if (!known) show(on); },
    /** A jtcat-qso-state. */
    guessFromQso(q) {
      const phase = (q && q.phase) || 'idle';
      if (phase !== 'idle') this.guess(phase !== 'done' && phase !== 'error');
    },
  };
}

const txState = { watch, button };
if (typeof module !== 'undefined' && module.exports) module.exports = txState;
if (typeof window !== 'undefined') window.JtcatTxState = txState;
})();
