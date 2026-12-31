// SPDX-License-Identifier: Apache-2.0
'use strict';
// #1283: JTCAT (FT8/FT4) transmit over an Elecraft K4 network (K4 Remote) link.
//
// The over used to fall to the renderer route and play to the PC's default
// output while CAT TX; keyed the radio, so the K4 transmitted no audio. Here the
// over goes to the radio the way the voice path does (_getK4OpusEncoder +
// cat.sendK4Audio): 12 kHz mono Opus in FRAME-sample frames, sent at real-time
// pace a little ahead of play-out, so the radio's buffer never runs dry and
// never fills with a whole over. PTT keying is unchanged (TX; / RX;).

const RATE = 12000;
const FRAME = 720;      // 60 ms at 12 kHz, the frame size the voice path uses
const FRAME_MS = FRAME / RATE * 1000;
const PACE_LEAD_MS = 120; // frames go out this far ahead of real time
const TICK_MS = 10;

/**
 * The over as Opus frames, padded with lead/tail silence. Each frame is encoded
 * when it is first asked for, in order; ready(n) encodes the first n now
 * (before the key goes down, lib/k4-over.js, #2132).
 * samples: Float32 [-1, 1] at 12 kHz. encode(Buffer of Int16 LE) -> Buffer.
 * Throws if the encoder throws or returns an empty frame.
 */
function openK4TxFrames(samples, { leadSamples = 0, tailSamples = 0, encode, frame = FRAME }) {
  const pcm = new Float32Array(leadSamples + samples.length + tailSamples);
  pcm.set(samples, leadSamples);
  const total = Math.ceil(pcm.length / frame);
  const frames = [];
  const int16 = new Int16Array(frame);
  const encodeNext = () => {
    const k = frames.length;
    for (let j = 0; j < frame; j++) {
      const i = k * frame + j;
      let v = i < pcm.length ? pcm[i] : 0;
      if (!(v === v)) v = 0; // NaN
      if (v > 1) v = 1; else if (v < -1) v = -1;
      int16[j] = Math.round(v * 32767);
    }
    const out = encode(Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength));
    if (!out || !out.length) throw new Error('empty Opus frame ' + k);
    frames.push(Buffer.from(out));
  };
  const ready = (n) => { while (frames.length < Math.min(n, total)) encodeNext(); };
  return { length: total, ready, frame(k) { ready(k + 1); return frames[k]; } };
}

/** How many frames should have been sent `elapsedMs` after the start. */
function framesDue(elapsedMs, total, leadMs = PACE_LEAD_MS, frameMs = FRAME_MS) {
  return Math.min(total, Math.floor((elapsedMs + leadMs) / frameMs) + 1);
}

/**
 * Send the frames of openK4TxFrames at real-time pace. Returns { cancel(why), sent() }.
 * deps: send(frame) -> false when it could not write; keepGoing() -> null to
 * continue or a reason string to stop; onStop(why, sent, total);
 * onDone(sent, total, elapsedMs); now(); setTimer(fn, ms); clearTimer(t).
 */
function startK4TxPump(frames, deps) {
  const now = deps.now || Date.now;
  const setTimer = deps.setTimer || setTimeout;
  const clearTimer = deps.clearTimer || clearTimeout;
  const frame = deps.frame || FRAME;
  const frameMs = frame / RATE * 1000;
  const startedAt = now();
  const total = frames.length;
  let next = 0;
  let timer = null;
  let live = true;
  const stop = (why) => {
    if (!live) return;
    live = false;
    if (timer) clearTimer(timer);
    timer = null;
    if (deps.onStop) deps.onStop(why, next, total);
  };
  const tick = () => {
    timer = null;
    if (!live) return;
    const why = deps.keepGoing ? deps.keepGoing() : null;
    if (why) return stop(why);
    const due = framesDue(now() - startedAt, total, PACE_LEAD_MS, frameMs);
    while (next < due) {
      let bytes;
      try { bytes = frames.frame(next); } catch (e) { return stop(`the audio for the K4 could not be encoded (${e.message})`); }
      if (deps.send(bytes, frame) === false) return stop('the frame could not be sent');
      next++;
    }
    if (next >= total) {
      live = false;
      if (deps.onDone) deps.onDone(next, total, now() - startedAt);
      return;
    }
    timer = setTimer(tick, TICK_MS);
  };
  tick();
  return { cancel: stop, sent: () => next };
}

// SSTV over the K4 network link (2026-12-17 report: SSTV played the picture to
// a PC sound device, so the K4 keyed with no audio). The same rule as FT8: the
// K4 link carries the audio when the rig is a K4 on the network and no sound
// device was chosen for transmit, neither the radio's (Settings > Radio) nor an
// SSTV override in the SSTV window.
function sstvUsesK4Network({ targetType, rigOutput, sstvOutput } = {}) {
  return targetType === 'k4-network' && !rigOutput && !sstvOutput;
}

// 48 kHz picture audio -> 12 kHz (RATE) by a 4-sample box average. SSTV tones
// are at most 2300 Hz, far below the 6 kHz Nyquist (the Flex dax_tx path does
// the same).
function decimate48to12(samples) {
  const n = Math.floor((samples ? samples.length : 0) / 4);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const j = i * 4;
    out[i] = (samples[j] + samples[j + 1] + samples[j + 2] + samples[j + 3]) * 0.25;
  }
  return out;
}

module.exports = { RATE, FRAME, FRAME_MS, PACE_LEAD_MS, openK4TxFrames, framesDue, startK4TxPump, sstvUsesK4Network, decimate48to12 };
