// SPDX-License-Identifier: Apache-2.0
'use strict';
// Is the voice on the ECHOCAT audio link the voice of whoever holds PTT? With
// several devices connected, one can hold the audio link while another keys.
// The audio link has one device at a time: the last one that asked for it
// (lib/remote-server.js `_audioWs`).

const { sameClient } = require('./ptt-client-id');

/** @param {() => object|null} getServer  the RemoteServer */
function createVoiceHolder(getServer) {
  let audio = null; // who the audio link was set up for: { ws, who }

  /** A device asked for the audio link. */
  function noteAudio() {
    const s = getServer();
    audio = s && s._audioWs ? { ws: s._audioWs, who: s._pttIdentity(s._audioWs) } : null;
  }

  /** Why the audio may not go out on the key-down in hand, or null when it may. */
  function mismatch() {
    const s = getServer();
    if (!s || !audio) return 'no device has the ECHOCAT audio link';
    const holder = s._pttOwnerWs;
    if (holder) {
      // The same device may be back on a new connection with its audio still up.
      return holder === audio.ws || sameClient(s._pttIdentity(holder), audio.who) ? null : 'the ECHOCAT audio link belongs to another device';
    }
    // Keyed through /api/ptt (a button, a script): nobody to compare. One device
    // connected, and not a guest's: it is the operator's own.
    if (!s._pttActive) return 'no ECHOCAT device holds PTT';
    const live = [...s._clients].filter((c) => c._authenticated && c.readyState === 1);
    return live.length === 1 && live[0] === audio.ws && !audio.ws._passSession ? null : 'PTT was not pressed on the device that has the audio link';
  }

  return { noteAudio, mismatch };
}

module.exports = { createVoiceHolder };
