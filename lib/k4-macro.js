// SPDX-License-Identifier: Apache-2.0
'use strict';
// A voice macro on a K4's network link (#2132): the recording is ready to send
// before the key-down, goes out over the link, and the radio is unkeyed here
// when it is out. Only the macro's own transmission is ever unkeyed: the window
// also says "stop" after a refusal, when an operator may be transmitting.

const { StreamingResampler } = require('./mercury-audio-bridge');
const { RATE } = require('./k4-jtcat-tx');
const { notSentText, stoppedText, stoppedByFault } = require('./k4-over');

/**
 * @param {object} io
 * @param {object} io.over  a lib/k4-over.js over
 * @param {(state: boolean) => boolean|void} io.key  the PTT; false when refused
 * @param {() => Promise<boolean>} io.keyed  resolves once the key-down has gone out (false: cancelled)
 * @param {() => boolean} io.transmitting  POTACAT has the radio keyed
 * @param {() => boolean} io.onLink  the K4's audio goes over its network link
 * @param {() => string} io.mode  the radio's mode
 * @param {(line: string) => void} io.log
 */
function createK4Macro({ over, key, keyed, transmitting, onLink, mode, log }) {
  let playing = null; // the macro that has the radio keyed: { ended }
  let onDevice = false; // the last macro was keyed for a sound device

  function end(m) {
    if (playing !== m) return;
    playing = null;
    over.cancel('PTT released');
    if (transmitting()) key(false);
    m.ended();
  }

  /**
   * @param {Float32Array} samples  mono
   * @param {{ rate: number, say: (text: string) => void, ended: () => void }} o  the operator's words; the window's button goes back
   */
  function play(samples, { rate, say: tell, ended }) {
    const say = (text) => { log('[Voice] macro: ' + text); tell('Voice macro: ' + text); };
    const why = /^CW/i.test(String(mode() || '')) ? 'the radio is in CW' : transmitting() ? 'POTACAT is already transmitting' : '';
    const ready = why ? { ok: false, why } : over.prepare(new StreamingResampler(rate, RATE).process(samples), { gain: 1, leadMs: 150, silentWhy: 'the recording is silent' });
    if (!ready.ok) { say(notSentText(ready.why)); ended(); return; }
    if (key(true) === false || !transmitting()) {
      log('[Voice] macro stopped: transmit was refused');
      ended();
      return;
    }
    const m = playing = { ended };
    onDevice = false;
    keyed().then((ok) => {
      if (playing !== m) return;
      if (!ok) { end(m); return; }
      over.send(ready, {
        keyed: () => playing === m && transmitting(),
        onStop: (reason) => {
          if (playing === m && stoppedByFault(reason)) say(stoppedText(reason));
          end(m);
        },
        onDone: () => end(m),
      });
    });
  }

  /** The window's stop. True when it was dealt with here; false when a sound-device macro is to be unkeyed. */
  function stop() {
    if (playing) { end(playing); return true; }
    const device = onDevice;
    onDevice = false;
    return onLink() && !device;
  }

  return { play, stop, noteDevice: () => { onDevice = true; } };
}

module.exports = { createK4Macro };
