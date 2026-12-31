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
//                            least PROOF_MS later on the same connection, or
//                            when POTACAT closes a link that was alive and had
//                            taken the RX;. A release that never arrived
//                            keeps the mark.
//   connect, mark            RX;, unless POTACAT has an over going right now
//                            (a short drop while the operator holds PTT)
//   connect, mark too old    nothing is sent, and the mark goes (MAX_AGE_MS)
//   connect, no mark         nothing is sent
//
// The cost: an operator who starts an over of their own at the radio after
// POTACAT died in one, and before POTACAT connects again, loses it once.

const fs = require('fs');

// The K4 answers a question every second. An answer this long after the RX; is
// to a question sent after it, and TCP delivers in order.
const PROOF_MS = 3000;
// The link was alive when it was closed: something came from the K4 this recently.
const ALIVE_MS = 3000;
// Long enough for a station left overnight to be released in the morning. Past
// it, someone has been at the radio, and an over found there is likely theirs.
const MAX_AGE_MS = 12 * 3600 * 1000;

/**
 * @param {object} io
 * @param {string} io.file  where the mark is kept: { "<host>": <ms since 1970> }
 * @param {() => boolean} io.overInHand  POTACAT is transmitting right now
 * @param {(line: string) => void} [io.log]
 * @param {() => number} [io.now]
 */
function createK4TxHold({ file, overInHand, log = () => {}, now = Date.now }) {
  let release = null; // the first RX; since the last TX; on this connection: { host, at, taken }
  let heardAt = -Infinity;
  let keyDowns = 0;
  let over = null; // how things stood when a JTCAT over began: { keyDowns, transmitting }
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
  const clear = (host) => { release = null; delete marks[key(host)]; save(); };
  // Either way round: a clock that was set back is no reason to trust an old mark.
  const fresh = (host) => Math.abs(now() - marks[key(host)]) < MAX_AGE_MS;

  return {
    /**
     * CAT text about to go to this K4. Call before the bytes are written.
     * @returns {((err?: Error|null) => void)|undefined}  for an RX;: call it when the socket has taken the bytes
     */
    sending(host, text) {
      let taken;
      for (const cmd of String(text).split(';')) {
        const c = cmd.trim().toUpperCase();
        if (c === 'TX') {
          release = null;
          keyDowns++;
          if (!marks[key(host)] || !fresh(host)) { marks[key(host)] = now(); save(); }
        } else if (c === 'RX' && marks[key(host)]) {
          if (!release) release = { host, at: now(), taken: false };
          const r = release;
          taken = (err) => { if (!err) r.taken = true; };
        }
      }
      return taken;
    },
    /** A frame came from the K4 on this connection; `answer`: to a CAT question. */
    heard(host, answer) {
      heardAt = now();
      if (answer && release && heardAt - release.at >= PROOF_MS) clear(host);
    },
    /** POTACAT is closing the link itself. */
    closing(connected) {
      if (connected && release && release.taken && now() - heardAt < ALIVE_MS) clear(release.host);
      release = null;
    },
    /** A new connection is up. True: send RX; once. */
    releaseOwed(host) {
      release = null;
      heardAt = -Infinity;
      if (!marks[key(host)]) return false;
      if (overInHand()) {
        log('[K4] the link came back during an over: transmit is left as it is');
        return false;
      }
      if (!fresh(host)) {
        log('[K4] an old note that POTACAT had this radio transmitting was dropped');
        clear(host);
        return false;
      }
      log('[K4] POTACAT may have left this radio transmitting: putting it in receive');
      return true;
    },
    /** POTACAT may have this K4 keyed. */
    mayBeKeyed(host) { return !!marks[key(host)]; },
    /** A JTCAT over begins; `transmitting`: POTACAT already is. */
    overStarts(transmitting) { over = { keyDowns, transmitting: !!transmitting }; },
    /** It ends: did it key, or try to? False: it was refused before any TX;, and there is nothing to release. */
    overKeyed(transmitting) {
      const o = over;
      over = null;
      return !o || o.keyDowns !== keyDowns || o.transmitting !== !!transmitting;
    },
  };
}

module.exports = { createK4TxHold, PROOF_MS, MAX_AGE_MS };
