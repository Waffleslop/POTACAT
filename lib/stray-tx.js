'use strict';
// "The radio transmitted without POTACAT keying it" (main.js txNoteRadioPtt):
// which radio TX reports are POTACAT's own even though nothing POTACAT holds
// says "keyed" at the moment the report arrives. Pure: the caller passes the
// clock and the timestamps; nothing here keys, unkeys or tunes anything.
//
// Two false alarms this answers (Discord report, 2026-12-01, FT-991A on CAT):
//  - POTACAT's own ATU tune on a radio that is not a Flex. The radio reports
//    TX for the tune carrier; only a Flex tune was tracked (_atuTuneEpisode),
//    so a CAT tune read as "not ours".
//  - The report already on its way when POTACAT released. POTACAT sends the
//    unkey (TX0;) and clears its own keyed flag at once; the answer to a TX
//    poll sent before the unkey still says TX and lands after it.

// How long after POTACAT's own release a TX report is still the tail of that
// transmission. A polled TX state is at most one poll old: the default CAT
// poll is 1000 ms (rigctld 500 ms; lib/rig-controller.js _startPolling), and
// a TX query queued ahead of the unkey is answered after it. Add the serial
// round trip behind the rest of that poll burst and the radio's own TX-to-RX
// turnaround (tens to a few hundred ms) and one poll plus a second of margin
// covers it. Short on purpose: a stray transmit that is still on after this
// window is reported by the recheck below, so nothing real is lost.
const RELEASE_TAIL_MS = 2000;

// How long a tune POTACAT started is presumed to run when the radio never
// reports its end. The same 30 s the SWR guard stays blind for a tune
// (main.js noteAtuTuneStarted); an internal ATU cycle takes a few seconds.
const OWN_TUNE_MS = 30000;

const DEFAULT_POLL_MS = 1000;

function num(v) { return Number.isFinite(v) && v > 0 ? v : 0; }

/**
 * A radio TX report (the 'ptt' on-edge) that nothing POTACAT holds right now.
 *
 * @param {object} p
 * @param {number} p.now            the clock (ms)
 * @param {boolean} p.ownNow        POTACAT holds TX by some route right now
 * @param {number} [p.tuneStartedAt] when POTACAT last started a tune on this radio (0: never)
 * @param {number} [p.tuneEndedAt]   when that tune was seen to end (the radio back on receive)
 * @param {number} [p.releasedAt]    when POTACAT last released its own key-down (0: never)
 * @param {number} [p.pollIntervalMs] the CAT poll period (default 1000)
 * @returns {{ verdict: 'ours'|'own-tune'|'release-tail'|'not-ours', recheckInMs: number }}
 *   recheckInMs > 0: if the radio still reports TX then, ask again. By then the
 *   excuse has run out, so a stray transmit that is still on is reported.
 */
function judgeRadioTx(p) {
  const now = num(p && p.now);
  if (p && p.ownNow) return { verdict: 'ours', recheckInMs: 0 };
  const poll = num(p.pollIntervalMs) || DEFAULT_POLL_MS;
  const tuneAt = num(p.tuneStartedAt);
  const tuneEnd = num(p.tuneEndedAt);
  if (tuneAt && now >= tuneAt && now - tuneAt < OWN_TUNE_MS && !(tuneEnd >= tuneAt)) {
    return { verdict: 'own-tune', recheckInMs: tuneAt + OWN_TUNE_MS - now + poll };
  }
  const relAt = num(p.releasedAt);
  if (relAt && now >= relAt && now - relAt < RELEASE_TAIL_MS) {
    return { verdict: 'release-tail', recheckInMs: relAt + RELEASE_TAIL_MS - now + poll };
  }
  return { verdict: 'not-ours', recheckInMs: 0 };
}

module.exports = { judgeRadioTx, RELEASE_TAIL_MS, OWN_TUNE_MS };
