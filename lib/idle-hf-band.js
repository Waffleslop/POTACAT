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
// Pure: main.js hands in the bands, the sun, the JS8 dial check and the log.
'use strict';

const SstvStartBand = require('./sstv-start-band');

const MODES = ['jtty', 'js8'];
const NOT_SET_UP = 'the radio is not set up for 20 m or 40 m';

/** '20m', '40m', or null when the radio can use neither. */
function pickIdleHfBand(rigBands, daytime) {
  const ch = SstvStartBand.autoChannel(rigBands, daytime);
  if (!ch) return null;
  return ch.freqKhz === SstvStartBand.DAY.freqKhz ? SstvStartBand.DAY.band : SstvStartBand.NIGHT.band;
}

function createIdleHfBand({ getBands, isDaytime, onJs8Dial, log }) {
  let saidFor = ''; // one line per idle stretch, not one per 30 s tick

  /** The band to be on now, or null: do not tune. */
  const band = () => pickIdleHfBand(getBands(), isDaytime());

  /**
   * May this idle mode not start on this radio? True only for JTTY and JS8 on
   * a radio with neither band. JS8 starts where it is when the radio is
   * already on a JS8 dial, because then it tunes nothing.
   * idleSince: when the radio was last used; a new idle stretch says it again.
   */
  function blocks(mode, idleSince) {
    if (!MODES.includes(mode) || band() || (mode === 'js8' && onJs8Dial())) { saidFor = ''; return false; }
    const key = mode + ' ' + idleSince;
    if (key !== saidFor) {
      saidFor = key;
      log(`[Auto-RX] ${mode.toUpperCase()} receive not started — ${NOT_SET_UP} (tick the bands under Check all bands in Settings > Radio, Edit the rig)`);
    }
    return true;
  }

  /** The end of the "receive started" line: does the band change with the sun on this radio? */
  const rhythm = () => (pickIdleHfBand(getBands(), true) === pickIdleHfBand(getBands(), false) ? ' day and night' : ', 20m by day / 40m at night');

  return { band, blocks, rhythm };
}

module.exports = { pickIdleHfBand, createIdleHfBand, NOT_SET_UP };
