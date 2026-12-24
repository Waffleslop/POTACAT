// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// A Flex radio's RF power (`transmit set rfpower=0..100`) against watts.
//
// On the 100 W Flex models a value of rfpower is that many watts, so POTACAT
// passes watts straight through. The Aurora (AU-510/520) makes 500 W on
// 160-10 m and 200 W on 6 m (#1347), and its rfpower is treated as a PERCENT
// of that. An owner's full output with SmartSDR's 0-100 slider at the top is
// the evidence; no transmit status line from an Aurora has confirmed it. If it
// turned out to be watts after all, every conversion here errs low, because a
// percent is never a bigger number than the watts it came from.
//
// A model opts in with `flexPower: { fullW, sixMW }` (lib/rig-models.js). For
// a model without it every function returns its input unchanged: no other
// radio moves by a watt.
//
// Watts to percent always rounds DOWN. A LIMIT (a Guest Pass cap, the
// amplifier drive limit) is always worked out against fullW, on 6 m too: the
// radio keeps its percent when the band changes, so 25 % that is 50 W on 6 m
// would be 125 W on 20 m, over a 50 W limit. On 6 m a limit therefore gives
// less than its watts, never more.

'use strict';

const SIX_M = [50e6, 54e6];

const scaleOf = (model) => (model && model.flexPower && Number(model.flexPower.fullW) > 0 ? model.flexPower : null);
const onSixM = (hz) => Number(hz) >= SIX_M[0] && Number(hz) <= SIX_M[1];

/** What 100 % is, in watts. 6 m only when both frequencies are known to be on 6 m. 0 = not a percent radio. */
function fullWatts(model, { rxHz, txHz } = {}) {
  const s = scaleOf(model);
  if (!s) return 0;
  return Number(s.sixMW) > 0 && onSixM(rxHz) && onSixM(txHz) ? Number(s.sixMW) : Number(s.fullW);
}

/** Whole percent for these watts, rounded down, 0-100. */
function wattsToPct(watts, fullW) {
  const w = Number(watts);
  if (!(w > 0) || !(fullW > 0)) return 0;
  return Math.min(100, Math.floor((w * 100) / fullW + 1e-9));
}

/** The rfpower to send for `watts`. capW: a limit that must hold on every band (0 = none). */
function toRfpower(watts, model, freqs, capW = 0) {
  const s = scaleOf(model);
  if (!s) return watts;
  const pct = wattsToPct(watts, fullWatts(model, freqs));
  return Number(capW) > 0 ? Math.min(pct, wattsToPct(capW, Number(s.fullW))) : pct;
}

/** The watts a reported rfpower stands for. */
function toWatts(rfpower, model, freqs) {
  if (!scaleOf(model)) return rfpower;
  return (Number(rfpower) * fullWatts(model, freqs)) / 100;
}

module.exports = { onSixM, fullWatts, wattsToPct, toRfpower, toWatts };
