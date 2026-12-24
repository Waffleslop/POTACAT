'use strict';
/**
 * The FreeDV modes POTACAT decodes and the rules that depend on which one it
 * is: the codec for a spot or a mode button, the sideband, and the tuning hint.
 *
 * RADE V2 replaced V1 in FreeDV 3.0.0 (2026-12-22). The two do not decode each
 * other, so the codec has to be the station's. V2 is upper sideband on every
 * band; V1 and the older modes follow the band's voice sideband (LSB below
 * 10 MHz). Sources: freedv.org/rade-v2-release, the freedv-gui v3.0.0 release
 * notes ("RADEV2: Standardize mode as USB") and rade_c's RadeAPIUse.md.
 *
 * Pure. main.js, freedv-engine.js, freedv-worker.js and freedv-status.js use it.
 */

const { ssbSideband } = require('./ssb-sideband');

// Newest first: the order ECHOCAT is offered them in.
const FREEDV_MODES = Object.freeze(['RADEV2', 'RADEV1', '700E', '700D', '700C', '1600']);

/** What "RADE", "FreeDV" or no mode at all means: what FreeDV itself now sends. */
const DEFAULT_CODEC = 'RADEV2';

/** Modeless tunes this close to where FreeDV was tuned are the signal being tuned in, not left. */
const NUDGE_HZ = 3000;

function isRade(mode) { return /RADE/i.test(String(mode || '')); }

/** 1 or 2 for a RADE codec name, 0 for any other mode. */
function radeVersion(mode) {
  if (!isRade(mode)) return 0;
  return /RADE[\s_-]*V?1\b/i.test(String(mode)) ? 1 : 2;
}

/**
 * The engine's codec for a mode named by a spot (FREEDV-RADEV2, FREEDV-700D),
 * a mode button or ECHOCAT (RADEV1). A name with no codec in it is the default;
 * a codec POTACAT does not have falls to 700E, as it always has.
 */
function codecFor(mode) {
  const m = String(mode || '').trim().toUpperCase();
  const v = radeVersion(m);
  if (v) return 'RADEV' + v;
  if (!m || m === 'FREEDV' || m === 'DV') return DEFAULT_CODEC;
  for (const c of ['700D', '700C', '1600']) if (m.includes(c)) return c;
  return '700E';
}

/**
 * True when the radio must be in upper sideband for this codec. force is the
 * "FreeDV sideband" setting ('' auto, 'upper', 'lower'): it cannot apply to V2,
 * whose signal is upside down in LSB and never decodes.
 */
function upperSideband({ codec, force, freqHz }) {
  if (radeVersion(codec) === 2) return true;
  if (force === 'upper') return true;
  if (force === 'lower') return false;
  return ssbSideband(freqHz) === 'USB';
}

/**
 * Which way to turn the dial, from the V2 receiver's mistune (+1: the signal is
 * there but too high in audio frequency to decode, -1: too low). In upper
 * sideband tuning up lowers the audio. Null: nothing to say.
 */
function tuneHint(mistune) {
  return mistune > 0 ? 'up' : mistune < 0 ? 'down' : null;
}

/**
 * Whether a running FreeDV decoder stays on for a tune: any FreeDV mode, or a
 * tune that names no mode (the VFO wheel, following the tuning hint) and is
 * still near anchorHz, where FreeDV was started or last tuned. Not measured
 * from the current dial: the wheel would then walk any distance in small steps
 * with FreeDV still on, the phone's audio muted and voice PTT refused.
 */
function staysOnTune({ mode, anchorHz, toHz }) {
  const m = String(mode || '').toUpperCase();
  if (m) return m.startsWith('FREEDV') || m === 'DV';
  return anchorHz > 0 && toHz > 0 && Math.abs(toHz - anchorHz) <= NUDGE_HZ;
}

module.exports = { FREEDV_MODES, DEFAULT_CODEC, NUDGE_HZ, isRade, radeVersion, codecFor, upperSideband, tuneHint, staysOnTune };
