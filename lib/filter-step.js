// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// Filter wider / narrower: where a step goes from the width the radio has.
//
// The width is 0 when it is not known: a radio just connected, or a Yaesu on
// its default width (SH 00). No CAT reference gives that default outright: the
// FT-710 and FTX-1 say it depends on the mode, the FTDX10 and FTDX101 on the
// roofing filter, the FT-991/991A and FT-891 on NARROW/WIDE. So a step then
// starts from a nominal width for the mode, never from 0, which made "wider"
// in CW a 100 Hz filter.
//
// Dual-mode: `require` in the main process and the tests, `window.FilterStep`
// in renderer/vfo-popout.html and in ECHOCAT Web (inlined by lib/remote-server.js).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FilterStep = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var PRESETS = {
    ssb: [1800, 2100, 2400, 2700, 3000, 3600],
    cw: [50, 100, 200, 500, 1000, 1500, 2400],
    digital: [500, 1000, 2000, 3000, 4000],
  };
  // As lib/scope-overlay.js draws an unknown width (the test holds them equal).
  var NOMINAL = { ssb: 2400, cw: 500, rtty: 500, digital: 3000, am: 6000 };

  function family(mode) {
    var m = String(mode || '').toUpperCase();
    if (/^CW/.test(m)) return 'cw';
    if (/^(RTTY|FSK)/.test(m)) return 'rtty';
    if (/^(FT\d|MSK|DIG|PKT|DATA|PSK|JTTY|JS8|WSPR)/.test(m)) return 'digital';
    if (/^(AM|SAM)/.test(m)) return 'am';
    if (/FM|^DV$/.test(m)) return 'fm';
    return 'ssb';
  }

  /** The width a mode usually has, Hz; 0 for FM, whose width is fixed by the mode. */
  function nominal(mode) { return NOMINAL[family(mode)] || 0; }

  /** The preset one step wider or narrower, Hz, or 0 when there is none that way. */
  function step(mode, width, direction) {
    var from = width > 0 ? width : nominal(mode);
    var up = direction === 'wider';
    if (!from || (!up && direction !== 'narrower')) return 0;
    var fam = family(mode);
    var list = PRESETS[fam === 'rtty' ? 'digital' : fam] || PRESETS.ssb;
    var i = 0;
    for (var k = 1; k < list.length; k++) if (Math.abs(list[k] - from) < Math.abs(list[i] - from)) i = k;
    var beyond = up ? from < list[0] : from > list[list.length - 1]; // outside the list: its end is the step
    // Next to an end the nearest preset can be the last one that way: then it is the step.
    var to = (!beyond && list[i + (up ? 1 : -1)]) || list[i];
    return to && (up ? to > from : to < from) ? to : 0;
  }

  /** A fine step (sign +1 or -1): 50 Hz in CW and data, 100 Hz in voice. 0 = nothing to step from. */
  function fine(mode, width, sign) {
    var from = width > 0 ? width : nominal(mode);
    var by = /^(cw|rtty|digital)$/.test(family(mode)) ? 50 : 100;
    return from ? Math.max(50, from + sign * by) : 0;
  }

  return { PRESETS: PRESETS, family: family, nominal: nominal, step: step, fine: fine };
});
