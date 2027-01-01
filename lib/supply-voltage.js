// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// The radio's own DC supply voltage, shown beside power and SWR (#763).
// Display only: nothing about transmit, limits or the SWR guard reads it.
//
// A voltage is shown only where the maker gives the command AND the scale. A
// guessed scale could run a battery flat. Sources of the scales here:
//   Icom, CI-V 15 15 (Vd meter): the printed points of each model's own
//     manual. 0 = 0 V, 13 = 10 V, 241 = 16 V: IC-7300 Full Manual (12b) p.19-3,
//     IC-7300MK2 CI-V Reference Guide p.5, IC-9700 CI-V Reference Guide p.5,
//     IC-7100 Full Manual (5) p.20-4. 0 = 0 V, 151 = 10 V, 211 = 16 V: IC-7610
//     CI-V Reference Guide p.4.
//   FlexRadio: the meter named +13.8A with unit Volts, value / 256 (FlexLib
//     Meter.cs, and FlexRadio's note on the change from 1024 in firmware 1.11).
// Yaesu's CAT manuals list a VDD meter as a bare 0-255 with no scale, so no
// Yaesu is here; the FT-891's list has no VDD meter at all.
//
// Pure, dual-mode: `require` in the codecs and tests, `window.SupplyVoltage`
// in the main window and ECHOCAT Web (inlined by lib/remote-server.js).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SupplyVoltage = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var ICOM_VD = Object.freeze([[0, 0], [13, 10], [241, 16]]);
  var ICOM_VD_7610 = Object.freeze([[0, 0], [151, 10], [211, 16]]);
  // More than this from a Flex is firmware before 1.11, which counted in
  // 1/1024: four times too high, and no 13.8 V radio is alive at 40 V.
  var FLEX_MAX_V = 40;

  /**
   * An Icom Vd meter value (0-255) as { volts, bound }, or null when it is no
   * reading (0: the meter is at rest). Between the manual's points a straight
   * line. The scale says nothing below its first voltage nor past its end, so
   * there `volts` is that end and `bound` says 'under' or 'over'.
   */
  function icomReading(raw, cal) {
    if (!cal || typeof raw !== 'number' || !(raw > 0)) return null;
    var first = cal[1], last = cal[cal.length - 1];
    if (raw < first[0]) return { volts: first[1], bound: 'under' };
    if (raw >= last[0]) return { volts: last[1], bound: 'over' };
    for (var i = 2; ; i++) {
      var a = cal[i - 1], b = cal[i];
      if (raw <= b[0]) return { volts: a[1] + (raw - a[0]) * (b[1] - a[1]) / (b[0] - a[0]), bound: null };
    }
  }

  /** Is this entry of a Flex meter list the supply voltage (at the DC input, before the fuse)? */
  function isFlexMeter(m) { return !!m && m.nam === '+13.8A' && /^volts$/i.test(String(m.unit || '').trim()); }

  /** A Flex supply meter's raw value as { volts, bound }, or null when it is no reading. */
  function flexReading(raw) {
    var v = raw / 256;
    return v >= 0.05 && v < FLEX_MAX_V ? { volts: v, bound: null } : null;
  }

  /** "13.8 V", "16 V or more", "below 10 V", or '' for no reading. */
  function text(v, bound) {
    if (typeof v !== 'number' || !isFinite(v)) return '';
    if (bound === 'over') return v + ' V or more';
    if (bound === 'under') return 'below ' + v + ' V';
    return v.toFixed(1) + ' V';
  }

  /** Write a reading into its row; without one the whole row is hidden. True when the row came or went. */
  function draw(row, out, v, bound) {
    if (!row || !out) return false;
    var t = text(v, bound), was = row.classList.contains('hidden');
    out.textContent = t;
    row.classList.toggle('hidden', !t);
    return was !== !t;
  }

  return { ICOM_VD: ICOM_VD, ICOM_VD_7610: ICOM_VD_7610, icomReading: icomReading, isFlexMeter: isFlexMeter, flexReading: flexReading, text: text, draw: draw };
});
