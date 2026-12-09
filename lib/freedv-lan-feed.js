'use strict';
// #1244: FreeDV receive from Yaesu SCU-LAN10 network audio.
//
// FreeDV's receiver takes 8 kHz Int16 (lib/freedv-engine.js feedRxAudio). The
// renderer records the main window's sound device and sends that over the
// freedv-rx-audio IPC; with an SCU-LAN10 and no USB audio cable that device is
// a mic or nothing, so FreeDV never synced. main.js now feeds the LAN frames
// itself (8 kHz, converted here), and the renderer's copy yields while they
// arrive, so FreeDV never hears two sources at once. A stream that goes quiet
// hands back to the sound card within FRESH_MS, as JTCAT and SSTV do.
// Receive only: nothing here touches FreeDV transmit.

const FRESH_MS = 3000;

/** Float32 [-1, 1] to Int16, clipped. */
function toInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    let v = f32[i];
    if (!(v === v)) v = 0; // NaN
    if (v > 1) v = 1; else if (v < -1) v = -1;
    out[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
  }
  return out;
}

/** True when the renderer's sound-card copy must be dropped: LAN audio is
 *  the selected source, connected, and has fed FreeDV in the last FRESH_MS. */
function rendererYields({ lanActive, lastLanFeedMs, now }) {
  return !!lanActive && lastLanFeedMs > 0 && (now - lastLanFeedMs) < FRESH_MS;
}

module.exports = { toInt16, rendererYields, FRESH_MS };
