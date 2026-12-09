/**
 * The message for a radio audio input that failed to open (#1225).
 *
 * The ECHOCAT audio bridge (renderer/remote-audio.html) opens the radio's
 * input by its exact device id and never falls back to the default input
 * (that is usually a microphone; N2FSM 2026-08-28). When the open fails, the
 * operator needs the CAUSE, and getUserMedia's error name is it:
 *
 *  - NotReadableError: the device IS there, but it would not start. Another
 *    program holds it, or it refuses the sample rate. An FT-710 on a Mac
 *    at 48,000 Hz did exactly this (two reports, 2026-12-06); 44,100 Hz in
 *    Audio MIDI Setup fixed it. Saying "not found" here sent the operator
 *    hunting for a missing device and a bad cable.
 *  - a raw ALSA id ("alsa:..."): the browser capture path can never open it
 *    (KF1G 2026-09-05); name the PulseAudio/PipeWire entry instead.
 *  - anything else (OverconstrainedError for a stale id, NotFoundError):
 *    the device is not there; pick it again.
 *
 * Every message says the microphone was NOT used, and ends with the raw
 * reason so a Report a Bug file still carries it.
 *
 * Pure and dual-mode: require() in tests, window.AudioInputError in the page.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AudioInputError = api;
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const PICK_AGAIN = 'Settings > Radio, Edit the rig, Audio Devices, RX audio in';

  /** "Name: message" from a getUserMedia error, never empty. */
  function errorReason(e) {
    return [e && e.name, e && e.message].filter(Boolean).join(': ') || String(e);
  }

  /**
   * @param {object} o
   * @param {*}      o.error     what getUserMedia threw
   * @param {string} [o.deviceId] the saved input device id
   * @param {string} [o.platform] 'darwin' adds the Mac sample-rate step
   * @returns {string}
   */
  function radioInputOpenError(o) {
    const e = o && o.error;
    const id = String((o && o.deviceId) || '');
    const why = errorReason(e);
    if (id.indexOf('alsa:') === 0) {
      return 'The radio audio input is a raw ALSA device ("' + id + '"), which the audio bridge cannot open — '
        + 'no audio was captured (the microphone was NOT used). Pick the PulseAudio/PipeWire entry for the same '
        + 'card in ' + PICK_AGAIN + ', not the one under "ALSA hardware (raw)".';
    }
    if (e && e.name === 'NotReadableError') {
      const mac = o && o.platform === 'darwin'
        ? ' On a Mac, open Audio MIDI Setup (Applications > Utilities), select the radio\'s USB audio device and set its Format to 44,100 Hz, then restart POTACAT.'
        : '';
      return 'The radio audio input was found but could not be started, so no audio was captured (the microphone was NOT used). '
        + 'Another program may be using it, or the device will not start at its current sample rate.'
        + mac + ' Reason: ' + why;
    }
    return 'Radio audio input not found, so no audio was captured (the microphone was NOT used). '
      + 'Pick the radio\'s input again in ' + PICK_AGAIN + '. Reason: ' + why;
  }

  return { radioInputOpenError, errorReason };
}));
