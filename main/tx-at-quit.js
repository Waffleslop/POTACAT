'use strict';
// Closing POTACAT while a radio is keyed (#1446): the wiring for
// lib/tx-at-quit.js, and the sound card's PTT pin (lib/cm108-ptt.js), which
// only the main window can drive. Started once from main.js.
const { dialog } = require('electron');
const { createTxAtQuit, createPinState, rigctldReleasePending } = require('../lib/tx-at-quit');

const WARN_MS = 15000; // the warning closes itself: a PC with nobody at it still has to finish closing

module.exports = function startTxAtQuit({ getWin, getCat, isRemoteMode, sendCatLog, HEADLESS, release }) {
  const pin = createPinState();
  let pinTarget = null;

  /** Set the sound card's PTT pin. False: there is no window to do it. */
  function cm108Ptt(state, target) {
    const win = getWin();
    if (!win || win.isDestroyed()) return false;
    pinTarget = target;
    pin.sent(state);
    win.webContents.send('cm108-ptt', { state: !!state, gpio: Number.isInteger(target.gpio) ? target.gpio : 3 });
    return true;
  }

  /** The window's answer. */
  function cm108PttAnswered(r) { pin.result(r); }

  /** A release that failed, before the close or during it, goes out again. */
  function resend() {
    if (pin.needsRelease() && pinTarget) cm108Ptt(false, pinTarget);
    const cat = getCat();
    if (cat && cat.connected && cat._codec && cat._codec._pttReleaseRefused) { cat._codec._pttReleaseRefused = false; cat.setTransmit(false); }
  }

  /** The links that have not confirmed a release. */
  function unconfirmed() {
    if (isRemoteMode()) return [];
    const cat = getCat();
    const out = [];
    if (pin.mayBeKeyed()) out.push('the sound-card PTT');
    if (rigctldReleasePending(cat && cat._codec)) out.push('rigctld');
    else if (cat && cat._pttCommanded) out.push('the radio link'); // the release could not be sent: the link is down
    return out;
  }

  const txAtQuit = createTxAtQuit({
    release: () => (isRemoteMode() ? false : release()), // a remote shack is let go in gracefulCleanup, and has its own watchdog
    unconfirmed,
    resend,
    log: sendCatLog,
    warn: (links) => {
      if (HEADLESS) return null;
      return dialog.showMessageBox({
        type: 'warning', title: 'POTACAT', buttons: ['OK'], signal: AbortSignal.timeout(WARN_MS),
        message: 'POTACAT is closing and could not confirm that the radio stopped transmitting.',
        detail: `No answer from ${links.join(' or ')}. Check the radio, or switch it off.`,
      });
    },
  });
  return { txAtQuit, cm108Ptt, cm108PttAnswered };
};
