// lib/voice-tx-check.js — "FT8 works, voice is silent" (2026-11-04: KD9OUT,
// KD9WJY, thecoffeepotcodger on the FT-710; Will KJ5CHK IC-7300 MK II with
// DATA MOD = MIC). The radio keys, the wattmeter reads 0 W and ALC never
// moves: no audio reaches the modulator, and the reason is a radio menu that
// POTACAT cannot read. Data modes work because they use a different input.
//
// Pure policy: given what one voice key-down measured, say whether to show the
// hint and which one. main.js keeps the measurement (handleRemotePtt opens
// it, sendCatFwdPower / sendCatAlc feed it, key-up decides) and shows a hint
// once per rig and mode family per session.
//
// The menu names are the ones the reporters' radios show; they are named, not
// guessed into full paths. The Icom path differs by model (the original
// IC-7300 has no "MOD Input" level), and so does the Yaesu one (#911: the
// FT-710 has no REAR SELECT), so both come from lib/rig-setup-notes.js, which
// cites the manual page for each model it names.
'use strict';

const { icomModInputStep, yaesuModSourceStep } = require('./rig-setup-notes');

const MIN_KEYED_MS = 2000;   // shorter than this is a blip, not a test of the audio path

function isDataMode(mode) {
  return /^(DIGU|DIGL|PKTUSB|PKTLSB|USB-D\d?|LSB-D\d?|DATA|DATA-U|DATA-L|FT8|FT4|FT2|MSK144|PKT|DIGFM|FM-D)$/i.test(String(mode || ''));
}

/**
 * @param {object} m  what the key-down measured:
 *   keyedMs, fwdEvents (power readings during TX), peakW, alcEvents, peakAlc,
 *   mode (the radio's mode while keyed), brand ('Yaesu' | 'Icom' | ...),
 *   model (POTACAT model name, for the Icom and Yaesu menu paths)
 * @returns {null | {key, hint}}  null = audio reached the radio, or we cannot tell
 */
// The radio's USB sound device is named differently by each OS (#946): on
// Windows it is usually "USB Audio CODEC", on a Mac "USB Audio Device" (an
// FT-710 on macOS showed only the second). Name both.
const RADIO_SOUND_DEVICE = 'the radio\'s own sound device (usually USB Audio CODEC on Windows, USB Audio Device on a Mac)';

function decideVoiceTxHint(m) {
  if (!m || !(m.keyedMs >= MIN_KEYED_MS)) return null;
  // A radio that reports no power while keyed cannot tell us anything.
  if (!(m.fwdEvents > 0)) return null;
  if (m.peakW > 0) return null;
  if (m.alcEvents > 0 && m.peakAlc > 0) return null;
  const data = isDataMode(m.mode);
  const lead = 'The radio keyed with 0 W out and no ALC: no voice audio is reaching its transmitter.';
  if (m.brand === 'Yaesu') {
    return {
      key: 'yaesu',
      hint: lead + ' ' + yaesuModSourceStep(m.model, data)
        + ', and in Settings > Radio, Edit the rig, Audio Devices, TX audio out, pick ' + RADIO_SOUND_DEVICE + '.',
    };
  }
  if (m.brand === 'Icom') {
    // Icom Network (RS-BA1) data audio arrives on the radio's LAN input, not USB.
    // Keep the full, verified menu path in the radio setup note; don't repeat it here.
    // Only DATA MOD is confirmed for LAN (#221); the voice path keeps USB.
    const input = data && m.network
      ? 'Set DATA MOD = LAN; see the radio setup note for the menu path.'
      : icomModInputStep(m.model, data);
    const dev = m.network ? 'Icom Network Audio (RS-BA1)' : RADIO_SOUND_DEVICE;
    return {
      key: data ? 'icom-data' : 'icom-voice',
      hint: lead + ' ' + input
        + ', and in Settings > Radio, Edit the rig, Audio Devices, TX audio out, pick ' + dev + '.',
    };
  }
  return {
    key: 'other',
    hint: lead + ' Check the radio\'s input source for USB or rear-panel audio, and that Settings > Radio, Edit the rig, Audio Devices, TX audio out, sends transmit audio to the radio\'s own sound device.',
  };
}

module.exports = { decideVoiceTxHint, isDataMode, MIN_KEYED_MS };
