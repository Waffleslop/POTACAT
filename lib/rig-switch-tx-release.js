// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// A rig switch releases transmit on the OLD radio first.
//
// Switching rigs (Settings > Radio on the desktop, or switch-rig from a phone,
// ECHOCAT Web or a guest) used to drop the old radio's connection while
// whatever POTACAT had keyed on it was still running: only CW keying was let
// go. A voice PTT, an FT8 transmission or a Tune carrier could leave that
// radio keyed until its own time-out, and the JTCAT engine would carry on
// transmitting into the new one. (Found reading the code, 2026-12-19; no
// radio has shown it.)
//
// So, before the switch, and only when POTACAT itself has something keyed:
// stop the audio first (nothing re-keys a VOX radio or an interface that keys
// on audio), then unkey by every route, in the same order as the stuck-TX
// limit. Transmit POTACAT did not start (the operator on the hand mic) is
// left alone, exactly as the stray-TX note leaves it.
//
// main.js supplies what is keyed and one handler per step; this module only
// decides and runs them in order, so the order is tested here.
'use strict';

/** The steps, in the order they run. */
const STEPS = Object.freeze(['audio', 'ptt', 'cat', 'pins', 'flex', 'lan']);

/** Words for the log, per signal. */
// effectiveTx covers every route that keys through the PTT dispatcher: voice
// PTT, voice macros, SSTV, FreeDV, a CW lockout, a TCI radio's TX.
const WHAT = Object.freeze({
  effectiveTx: 'PTT',
  pttCommanded: 'CAT PTT',
  jtcatTx: 'JTCAT transmit',
  jtcatTune: 'JTCAT Tune',
});

/**
 * What POTACAT has keyed right now, in words ([] = nothing to release).
 * @param {object} s  booleans: effectiveTx, pttCommanded, jtcatTx, jtcatTune
 * @returns {string[]}
 */
function keyedNow(s) {
  const out = [];
  if (!s) return out;
  for (const k of Object.keys(WHAT)) if (s[k]) out.push(WHAT[k]);
  return out;
}

/**
 * Release before a switch.
 * @param {object} signals   see keyedNow
 * @param {object} handlers  { audio, ptt, cat, pins, flex, lan }: each a function, any may be missing
 * @returns {{ released: boolean, keyed: string[], ran: string[], failed: string[] }}
 */
function releaseForSwitch(signals, handlers) {
  const keyed = keyedNow(signals);
  const result = { released: false, keyed, ran: [], failed: [] };
  if (!keyed.length) return result;
  result.released = true;
  const h = handlers || {};
  for (const step of STEPS) {
    if (typeof h[step] !== 'function') continue;
    try { h[step](); result.ran.push(step); } catch { result.failed.push(step); }
  }
  return result;
}

/** One log line for a release ('' when nothing was keyed). event: what comes after the release. */
function logLine(result, why, event = 'Rig switch') {
  if (!result || !result.released) return '';
  const w = why ? ` (${why})` : '';
  const failed = result.failed.length ? `; could not run: ${result.failed.join(', ')}` : '';
  return `[PTT] ${event}${w}: released transmit on the ${event === 'Rig switch' ? 'old ' : ''}radio first (keyed: ${result.keyed.join(', ')})${failed}`;
}

module.exports = { STEPS, keyedNow, releaseForSwitch, logLine };
