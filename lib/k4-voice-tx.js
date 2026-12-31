// SPDX-License-Identifier: Apache-2.0
'use strict';
// Live voice on a K4's network link (#2132): microphone chunks from an ECHOCAT
// device or a POTACAT window, 24 kHz mono, sent as 60 ms Opus frames at 12 kHz.
//
// An over belongs to whoever keyed it. press(source, ...) is the only way in;
// only that source's chunks are sent, and only while the radio is really keyed
// by that press. Everything else is dropped: a second microphone, chunks still
// on their way after the release, and a key-down that is not a voice press
// (JTCAT, Tune, SSTV, a voice macro).

const { FRAME } = require('./k4-jtcat-tx');

const LATE_MS = 40; // chunks still on their way between the processes at a release

/** The operator's words when a phone's voice cannot reach the K4, and what to pick instead. */
const PICK_DEVICE_TEXT = 'Connect the K4\'s USB sound device to this computer and pick it in Settings > Radio, Edit the rig, Audio Devices, TX audio out (to radio).';
const NO_ENCODER_TEXT = 'PTT refused: the audio encoder for the K4\'s network link did not load, so your voice would not reach the radio. ' + PICK_DEVICE_TEXT;

function asFloat32(buf) {
  if (buf instanceof Float32Array) return buf;
  if (buf instanceof ArrayBuffer) return new Float32Array(buf);
  if (Array.isArray(buf)) return Float32Array.from(buf);
  return buf && typeof buf === 'object' ? Float32Array.from(Object.values(buf)) : new Float32Array(0);
}

/**
 * @param {object} io
 * @param {() => object|null} io.link  the connected CatClient, or null
 * @param {() => object|null} io.encoder  the Opus encoder, or null when it did not load
 * @param {(line: string) => void} io.log
 * @param {() => boolean} io.transmitting  POTACAT has the radio keyed
 * @param {() => boolean} io.waiting  the key-down has not gone out yet (a mode change first)
 * @param {() => boolean} io.busy  a prepared over (JTCAT, Tune, SSTV, a macro) is on the link
 * @param {(source: string) => string|null} io.blocked  why this source's audio may not go out on this key
 * @param {(source: string) => number} io.guardMs  how long this source's audio is held back before it is sent
 * @param {(source: string, why: string) => void} io.onFault  the audio of the over in hand failed
 * @param {() => number} [io.now]
 */
function createK4VoiceTx({ link, encoder, log, transmitting, waiting, busy, blocked, guardMs, onFault, now = Date.now }) {
  const frame = new Float32Array(FRAME);
  let fill = 0;
  let over = null; // { source, fresh, deafUntil, frames, saidBlocked, voiceLogAt }
  let last = null; // the over before: { source, endedAt }

  function end() {
    if (over) last = { source: over.source, endedAt: now() };
    over = null;
    fill = 0;
  }

  /** A voice PTT edge. key() sends it to the radio; a press while an over is on does not take that over. */
  function press(source, state, key) {
    if (state && !(over && transmitting())) {
      // The device holds its audio back a moment (the first-syllable guard): what
      // it held at the last release must not open this over.
      const held = last && last.source === source ? last.endedAt + guardMs(source) + LATE_MS : 0;
      over = { source, fresh: true, deafUntil: held, frames: 0, saidBlocked: false, voiceLogAt: 0 };
      fill = 0;
    }
    const result = key();
    if (!transmitting()) end(); // released, or refused
    return result;
  }

  /** The radio is about to be keyed, by a press or by anything else. */
  function keyDown() {
    if (over && !over.fresh && !transmitting()) end(); // that over ended without its own release (a time limit, the SWR guard)
    if (over) over.fresh = false;
    if (!transmitting()) { const l = link(); if (l) l.resetK4TxSeq(); fill = 0; }
  }

  function send(source) {
    let peak = 0;
    const int16 = new Int16Array(FRAME);
    for (let i = 0; i < FRAME; i++) {
      peak = Math.max(peak, Math.abs(frame[i]));
      int16[i] = (Math.max(-1, Math.min(1, frame[i])) * 32767) | 0;
    }
    try {
      const enc = encoder();
      if (!enc) throw new Error('the audio encoder for the K4 did not load');
      const l = link();
      if (l) l.sendK4Audio(enc.encode(Buffer.from(int16.buffer)), FRAME);
    } catch (err) {
      end();
      log(`[K4-Audio] voice stopped: ${err.message}`);
      onFault(source, err.message);
      return;
    }
    over.frames++;
    if (over.frames === 1) log(`[K4-Audio] voice over the K4 network link (${source})`);
    if (peak > 0.02 && now() - over.voiceLogAt > 1000) {
      over.voiceLogAt = now();
      log(`[K4-Audio] TX voice: peak=${peak.toFixed(3)} (${(20 * Math.log10(peak)).toFixed(0)} dBFS)`);
    }
  }

  /** A microphone chunk: 24 kHz mono. Sent only as part of its own source's over. */
  function chunk(source, buf) {
    if (!over || over.source !== source || !transmitting() || waiting() || busy() || now() < over.deafUntil) return;
    const why = blocked(source);
    if (why) {
      if (!over.saidBlocked) log(`[K4-Audio] voice not sent (${source}): ${why}`);
      over.saidBlocked = true;
      fill = 0;
      return;
    }
    const s = asFloat32(buf);
    for (let i = 0; i + 1 < s.length && over; i += 2) {
      frame[fill++] = (s[i] + s[i + 1]) / 2;
      if (fill === FRAME) { fill = 0; send(source); }
    }
  }

  return { press, keyDown, chunk };
}

module.exports = { createK4VoiceTx, NO_ENCODER_TEXT, PICK_DEVICE_TEXT, LATE_MS };
