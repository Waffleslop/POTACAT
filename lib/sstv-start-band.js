// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// Where SSTV may tune the radio by itself (#292, Casey 2026-11-10). Opening
// SSTV, or Idle Mode starting it, moved a radio set up for VHF/UHF only to
// 20 m. SSTV lives on HF here: a radio that cannot use the band is left where
// it is, and the window says why (Casey's choice: do not tune, no 2 m SSTV).
// Pure, dual-mode: `require` in main, `window.SstvStartBand` in the SSTV window.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./rig-bands'));
  else root.SstvStartBand = factory(root.RigBands);
})(typeof self !== 'undefined' ? self : this, function (RigBands) {
  'use strict';

  // Idle Mode's day and night channels (main.js getSstvAutoFreq).
  // The mode is not here: lib/sstv-freq.js has the one answer for it.
  var DAY = { freqKhz: 14230, band: '20m' };
  var NIGHT = { freqKhz: 7171, band: '40m' };

  function ok(bands, band) {
    return RigBands ? RigBands.allowed(bands, band) : true;
  }

  /**
   * Idle Mode's channel: day on 20 m, night on 40 m; the other one when the
   * radio cannot use the preferred band; null when it can use neither (do not
   * tune). A radio whose bands are not known (null) is not restricted.
   */
  function autoChannel(bands, daytime) {
    var first = daytime ? DAY : NIGHT;
    var second = daytime ? NIGHT : DAY;
    if (ok(bands, first.band)) return { freqKhz: first.freqKhz };
    if (ok(bands, second.band)) return { freqKhz: second.freqKhz };
    return null;
  }

  /**
   * The SSTV window's channel on open: the selected one if the radio can use
   * its band, else the first channel in the list it can use, else null.
   *   choices  [{ value, band }] in list order (the frequency select)
   *   selected the selected choice's value
   */
  function windowChannel(bands, choices, selected) {
    var list = choices || [];
    var sel = list.filter(function (c) { return c.value === selected; })[0];
    if (sel && ok(bands, sel.band)) return sel;
    for (var i = 0; i < list.length; i++) if (ok(bands, list[i].band)) return list[i];
    return null;
  }

  var NO_BAND_NOTE = 'SSTV is on HF (20 m 14.230, 40 m 7.171). This radio is not set up for those bands, so it was left where it is.';

  // The Idle Mode line in Settings: only what autoChannel will do on this
  // radio (#1512, it named 20 m and 40 m on a VHF-only station).
  // Without either, the window still opens on its first channel the radio can
  // use (windowChannel): OTHERS is the rest of its list, in the same order.
  var OTHERS = [['80m', '3.730'], ['17m', '18.161'], ['15m', '21.340'], ['12m', '24.975'], ['10m', '28.680'], ['6m', '50.680']];
  function idleNote(bands) {
    var day = ok(bands, DAY.band), night = ok(bands, NIGHT.band);
    if (day && night) return 'SSTV: POTACAT flips to 20m (14.230 MHz) in the daytime and 40m (7.171 MHz) at night, based on your grid square.';
    if (day) return 'SSTV: POTACAT listens on 20m (14.230 MHz) day and night.';
    if (night) return 'SSTV: POTACAT listens on 40m (7.171 MHz) day and night.';
    var o = OTHERS.filter(function (c) { return ok(bands, c[0]); })[0];
    if (o) return 'SSTV: POTACAT listens on ' + o[0] + ' (' + o[1] + ' MHz) day and night.';
    return 'SSTV: POTACAT listens on the frequency the radio is on. It does not tune this radio.';
  }

  return { DAY: DAY, NIGHT: NIGHT, autoChannel: autoChannel, windowChannel: windowChannel, NO_BAND_NOTE: NO_BAND_NOTE, idleNote: idleNote };
});
