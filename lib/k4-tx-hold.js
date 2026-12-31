// SPDX-License-Identifier: Apache-2.0
'use strict';
// A K4 on the network link that POTACAT left in transmit (#2132).
//
// The K4 stays in transmit after TX; until it is sent RX; (K4 Programmer's
// Reference rev. D12, p. 37). If POTACAT dies during an over, or the RX; goes
// into a link that is already dead, nothing takes the radio out of transmit.
//
// RX; on every connect would be wrong: it puts the radio in receive whoever
// keyed it, and TQ; (p. 36) says only that the K4 is transmitting, not whether
// a hand mic, a paddle, another program or POTACAT keyed it. So POTACAT keeps
// a mark on disk while a K4 may be keyed by it, and a connect sends RX; only
// to a radio with that mark:
//   TX; about to be sent     the mark is written first
//   RX; sent                 the mark goes once the K4 has answered again at
//                            least PROOF_MS later on the same connection. A
//                            release that never arrived keeps the mark.
//   connect, mark            RX;, unless POTACAT has an over going right now
//                            (a short drop while the operator holds PTT)
//   connect, no mark         nothing is sent
//
// The cost: an operator who starts an over of their own at the radio after
// POTACAT died in one, and before POTACAT connects again, loses it once.

const fs = require('fs');

// The K4 answers a question every second. An answer this long after the RX; is
// to a question sent after it, and TCP delivers in order.
const PROOF_MS = 3000;

/**
 * @param {object} io
 * @param {string} io.file  where the mark is kept: { "<host>": <ms since 1970> }
 * @param {() => boolean} io.overInHand  POTACAT is transmitting right now
 * @param {(line: string) => void} [io.log]
 * @param {() => number} [io.now]
 */
function createK4TxHold({ file, overInHand, log = () => {}, now = Date.now }) {
  let releasedAt = 0; // when RX; went out on this connection; 0 = it has not
  let saidNoFile = false;
  let marks = {};
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (m && typeof m === 'object' && !Array.isArray(m)) marks = m;
  } catch { /* no mark */ }
  const key = (host) => String(host || '').trim().toLowerCase();
  const save = () => {
    try {
      if (Object.keys(marks).length) fs.writeFileSync(file, JSON.stringify(marks));
      else fs.rmSync(file, { force: true });
    } catch (e) {
      if (!saidNoFile) log(`[K4] could not note on disk that the radio is keyed: ${e.message}`);
      saidNoFile = true;
    }
  };

  return {
    /** CAT text about to go to this K4. Call before the bytes are written. */
    sending(host, text) {
      for (const cmd of String(text).split(';')) {
        const c = cmd.trim().toUpperCase();
        if (c === 'TX') {
          releasedAt = 0;
          if (!marks[key(host)]) { marks[key(host)] = now(); save(); }
        } else if (c === 'RX' && marks[key(host)]) releasedAt = now();
      }
    },
    /** The K4 answered on this connection. */
    heard(host) {
      if (!releasedAt || now() - releasedAt < PROOF_MS) return;
      releasedAt = 0;
      delete marks[key(host)];
      save();
    },
    /** A new connection is up. True: send RX; once. */
    releaseOwed(host) {
      releasedAt = 0;
      if (!marks[key(host)]) return false;
      if (overInHand()) {
        log('[K4] the link came back during an over: transmit is left as it is');
        return false;
      }
      log('[K4] POTACAT may have left this radio transmitting: putting it in receive');
      return true;
    },
  };
}

module.exports = { createK4TxHold, PROOF_MS };
