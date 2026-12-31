// SPDX-License-Identifier: Apache-2.0
'use strict';
// One over on a K4's network link, in two steps (#2132):
//   prepare()  before the key: the link is up, the Opus encoder loads, the
//              audio is not silent, and the lead silence and the first frames
//              of real audio encode. Any failure is a reason, and no key-down.
//   send()     after the key: frames go out at real-time pace, the rest encoded
//              as they fall due. A failure stops the over; the caller unkeys.
// The whole over used to be encoded after the key-down. A fault there left the
// radio keyed with no audio, and the audio started late by the time it took.

const { RATE, FRAME, FRAME_MS, PACE_LEAD_MS, openK4TxFrames, startK4TxPump } = require('./k4-jtcat-tx');
const { conditionDirectTxAudio, formatDirectTxAudioStats } = require('./digital-tx-envelope');

const READY_FRAMES = 3; // frames of real audio encoded before the key, after the lead silence
const TAIL_SAMPLES = Math.round(0.2 * RATE);
const LINK_DOWN = 'the K4 disconnected';
const ASKED_TO_STOP = new Set(['PTT released', 'superseded', 'HALT']);

/** Did an over end by a fault (not because someone stopped it)? */
function stoppedByFault(why) { return !ASKED_TO_STOP.has(why); }

/** The operator's words for an over that was never keyed. */
function notSentText(why) { return `Not sent: ${why}. The radio was not keyed.`; }

/**
 * The operator's words for an over a fault cut short. It never says the radio
 * is in receive: the RX; may have been lost with the link, and the K4 does not
 * confirm one.
 */
function stoppedText(why) {
  return `Transmission stopped: ${why}. Check that the radio is back in receive. If the link is down, POTACAT releases the radio when it is back.`;
}

/**
 * @param {object} io
 * @param {() => object|null} io.link  the connected CatClient, or null
 * @param {() => object|null} io.encoder  the Opus encoder, or null when it did not load
 * @param {(line: string) => void} io.log
 * @param {object[]} [io.overs]  every kind of over on this link; one at a time: two at once would be neither
 * @param {string} io.name  how the log names these overs
 * @param {object} [io.clock]  now, setTimer, clearTimer (tests)
 */
function createK4Over({ link, encoder, log, name, overs = [], clock = {} }) {
  let pump = null;
  const setTimer = clock.setTimer || setTimeout;

  function cancel(why) {
    const p = pump;
    pump = null;
    if (p) p.cancel(why);
  }

  /**
   * @param {Float32Array} samples  12 kHz mono
   * @param {{ gain: number, leadMs: number, silentWhy?: string }} o
   * @returns {{ ok: true, frames: object, leadMs: number, stats: string } | { ok: false, why: string }}
   */
  function prepare(samples, { gain, leadMs, silentWhy }) {
    try {
      if (!link()) return { ok: false, why: 'the K4 is not connected' };
      if (overs.some((o) => o !== self && o.active())) return { ok: false, why: 'POTACAT is already sending on the K4 link' };
      const enc = encoder();
      if (!enc) return { ok: false, why: 'the audio encoder for the K4 did not load' };
      // Gain only, no clipping: SSTV tones carry the picture in their exact frequencies.
      const audio = conditionDirectTxAudio(samples, gain, 1.0);
      if (!(audio.outputPeak >= 0.01)) return { ok: false, why: silentWhy || `the transmit audio is silent (peak ${audio.outputPeak.toFixed(4)})` };
      const leadSamples = Math.max(0, Math.round(leadMs / 1000 * RATE));
      const frames = openK4TxFrames(audio.samples, { leadSamples, tailSamples: TAIL_SAMPLES, encode: (b) => enc.encode(b) });
      frames.ready(Math.ceil(leadSamples / FRAME) + READY_FRAMES);
      return { ok: true, frames, leadMs, stats: formatDirectTxAudioStats(audio) };
    } catch (err) {
      return { ok: false, why: `the audio for the K4 could not be encoded (${err.message})` };
    }
  }

  /**
   * The radio is keyed: send a prepared over. An earlier one still going is dropped.
   * keyed() -> false once PTT is released; onStop(why) when it ended early;
   * onDone() once the last frame has played out.
   */
  function send(over, { keyed, onStop, onDone }) {
    cancel('superseded');
    const k4 = link();
    if (!k4) { log(`${name} stopped before any audio: ${LINK_DOWN}`); onStop(LINK_DOWN); return; }
    k4.resetK4TxSeq();
    log(`${name} over the K4 network link: ${over.frames.length} x ${FRAME_MS} ms Opus frames, lead ${Math.round(over.leadMs)} ms, tail 200 ms; ${over.stats}`);
    let mine = null;
    let ended = false; // the pump can stop inside startK4TxPump, before `mine` is set
    const finish = () => { ended = true; if (pump === mine) pump = null; };
    mine = startK4TxPump(over.frames, {
      ...clock,
      send: (frame, n) => { const l = link(); return l ? l.sendK4Audio(frame, n) : false; },
      keepGoing: () => (!keyed() ? 'PTT released' : !link() ? LINK_DOWN : null),
      onStop: (why, sent, total) => {
        finish();
        log(`${name} stopped (${why}) after ${sent}/${total} frames`);
        onStop(why);
      },
      onDone: (sent, total, ms) => {
        finish();
        log(`${name} audio sent: ${sent} frames in ${(ms / 1000).toFixed(1)} s`);
        // The last frames went out ahead of real time: let them play out. A new over may have started meanwhile.
        setTimer(() => { if (!pump) onDone(); }, PACE_LEAD_MS + 150);
      },
    });
    if (!ended) pump = mine;
  }

  const self = { prepare, send, cancel, active: () => !!pump };
  overs.push(self);
  return self;
}

module.exports = { createK4Over, stoppedByFault, notSentText, stoppedText, LINK_DOWN, READY_FRAMES };
