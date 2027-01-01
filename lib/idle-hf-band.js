// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// Where Idle Mode's JTTY and JS8 may go. Both live on 20 m by day and 40 m at
// night, and both went there on a radio that has neither (a VHF/UHF-only
// radio). They follow Idle SSTV's rule now, through the same function
// (lib/sstv-start-band.js autoChannel, on the bands of lib/rig-bands.js): the
// other one of the two when the radio has only that one, and nothing at all
// when it has neither. Bands that are not known (null) restrict nothing.
//
// WSPR and PSK31 listen on the band chosen in Settings. On a radio without it
// they use one it has, and do not start when it has none of theirs. The chosen
// band is never changed in the settings: another radio may have it.
//
// Pure: main.js hands in the settings, the bands, the sun, the PSK31 dials, the
// JS8 dial check and the log. Only Idle Mode asks here: WSPR and PSK31 opened
// by the operator, and the WSPR beacon, do not.
'use strict';

const SstvStartBand = require('./sstv-start-band');
const RigBands = require('./rig-bands');
const { pickIdleWsprBand, hopBandsForRig } = require('./idle-wspr-band');
const { dialForBand } = require('./wspr/bands');

const TICK_HINT = '(tick the bands under Check all bands in Settings > Radio, Edit the rig)';
const NOT_SET_UP = 'the radio is not set up for 20 m or 40 m';

/** '20m', '40m', or null when the radio can use neither. */
function pickIdleHfBand(rigBands, daytime) {
  const ch = SstvStartBand.autoChannel(rigBands, daytime);
  if (!ch) return null;
  return ch.freqKhz === SstvStartBand.DAY.freqKhz ? SstvStartBand.DAY.band : SstvStartBand.NIGHT.band;
}

/**
 * Idle WSPR's band: the chosen one, else the first of its list the radio has.
 * With band hopping on, a radio that has only hop bands outside that list (80 m,
 * 6 m) starts on the first of those. null: it has none.
 */
function idleWsprStart(settings, rigBands) {
  const band = pickIdleWsprBand(settings.idleWsprBand || '20m', rigBands);
  if (band || settings.idleWsprBandHop !== true || !Array.isArray(settings.wsprHopBands)) return band;
  return hopBandsForRig(settings.wsprHopBands.filter((b) => dialForBand(b)), rigBands)[0] || null;
}

/** Idle PSK31's band: the chosen one, else 20 m by day / 40 m at night, else the first PSK31 band the radio has, else null. */
function idlePskStart(settings, rigBands, pskBands, daytime) {
  const saved = settings.idlePskBand || '20m';
  if (RigBands.allowed(rigBands, saved)) return saved;
  return pickIdleHfBand(rigBands, daytime) || pskBands.find((b) => RigBands.allowed(rigBands, b)) || null;
}

function createIdleHfBand({ getSettings, getBands, isDaytime, onJs8Dial, pskBands, log }) {
  let saidFor = ''; // one line per idle stretch, not one per 30 s tick

  /** The band to be on now, or null: do not tune. */
  const band = () => pickIdleHfBand(getBands(), isDaytime());

  // For each mode that is checked: its band on this radio now (null: none), and why not.
  const MODES = {
    jtty: { band, why: NOT_SET_UP },
    js8: { band, why: NOT_SET_UP },
    wspr: { band: () => idleWsprStart(getSettings(), getBands()), why: 'the radio is not set up for a band Idle Mode has for WSPR' },
    psk31: { band: () => idlePskStart(getSettings(), getBands(), pskBands, isDaytime()), why: 'the radio is not set up for a band Idle Mode has for PSK31' },
  };

  /** The band WSPR or PSK31 starts on, with a log line when it is not the chosen one. Ask blocks() first: then it is never null. */
  function startBand(mode) {
    const on = MODES[mode].band();
    const saved = getSettings()[mode === 'wspr' ? 'idleWsprBand' : 'idlePskBand'] || '20m';
    if (on !== saved) log(`[Auto-RX] ${mode.toUpperCase()}: ${saved} is not one of this radio's bands — listening on ${on} instead ${TICK_HINT}`);
    return on;
  }

  /**
   * May this idle mode not start on this radio? True only for a mode above on
   * a radio with none of its bands. JS8 starts where it is when the radio is
   * already on a JS8 dial, because then it tunes nothing.
   * idleSince: when the radio was last used; a new idle stretch says it again.
   */
  function blocks(mode, idleSince) {
    const m = Object.prototype.hasOwnProperty.call(MODES, mode) ? MODES[mode] : null;
    if (!m || m.band() || (mode === 'js8' && onJs8Dial())) { saidFor = ''; return false; }
    const key = mode + ' ' + idleSince;
    if (key !== saidFor) {
      saidFor = key;
      log(`[Auto-RX] ${mode.toUpperCase()} receive not started — ${m.why} ${TICK_HINT}`);
    }
    return true;
  }

  /** The end of the "receive started" line: does the band change with the sun on this radio? */
  const rhythm = () => (pickIdleHfBand(getBands(), true) === pickIdleHfBand(getBands(), false) ? ' day and night' : ', 20m by day / 40m at night');

  return { band, blocks, startBand, rhythm };
}

module.exports = { pickIdleHfBand, idleWsprStart, idlePskStart, createIdleHfBand, NOT_SET_UP };
