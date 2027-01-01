// SPDX-License-Identifier: Apache-2.0
'use strict';
// The Tune tone on a K4's network link (#2132): ready before the key-down, sent
// once the radio is keyed, and a fault ends Tune. Same drive as an FT8 over:
// full scale, then the TX gain.

const { notSentText, stoppedText, stoppedByFault } = require('./k4-over');

/**
 * @param {object} io
 * @param {object} io.over  a lib/k4-over.js over
 * @param {{ active: boolean, endsAt: number }} io.state  Tune's state
 * @param {() => Float32Array} io.tone  the whole tone, 12 kHz mono, full scale
 * @param {() => number} io.gain
 * @param {() => Promise<boolean>} io.gate  resolves once the key-down has gone out (false: cancelled)
 * @param {() => boolean} io.transmitting  POTACAT has the radio keyed
 * @param {() => void} io.stop  ends Tune: unkeys, and tells every surface
 * @param {(text: string) => void} io.say
 */
function createK4Tune({ over, state, tone, gain, gate, transmitting, stop, say }) {
  /** Before the key. Null: said, and nothing may be keyed. */
  function prepare() {
    const ready = over.prepare(tone(), { gain: gain(), leadMs: 100 });
    if (ready.ok) return ready;
    say('Tune: ' + notSentText(ready.why));
    return null;
  }

  function send(ready) {
    const endsAt = state.endsAt; // this Tune, not one started after it
    const keyed = () => state.active && state.endsAt === endsAt && transmitting();
    gate().then((ok) => {
      if (!ok || !keyed()) return;
      over.send(ready, {
        keyed,
        onStop: (why) => {
          if (!stoppedByFault(why)) return;
          if (keyed()) stop();
          say('Tune: ' + stoppedText(why));
        },
        onDone: () => { if (keyed()) stop(); },
      });
    });
  }

  return { prepare, send, cancel: () => over.cancel('PTT released') };
}

module.exports = { createK4Tune };
