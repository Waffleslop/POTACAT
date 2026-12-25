// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// A Flex radio's RF power (`transmit set rfpower=0..100`) against watts.
//
// On the 100 W Flex models a value of rfpower is that many watts, so POTACAT
// passes watts straight through. The Aurora (AU-510/520) makes 500 W on
// 160-10 m and 200 W on 6 m (#1347), and its rfpower is treated as a PERCENT.
// An owner's full output with SmartSDR's 0-100 slider at the top is the
// evidence; no log from an Aurora has confirmed it.
//
// ONE SCALE (Casey, 2026-12-24): a level is always a share of 500 W, on 6 m
// too. The radio may keep its percent when the band changes, so a level worked
// out on a 200 W scale on 6 m (100 W = 50 %) would be 250 W on 20 m. On one
// scale the number means the same percent on every band, whatever is sent
// first, the power or the tune, and whatever is put back later. The cost: on
// 6 m a level of 100 W makes 40 W, never more than was asked.
//
// So every power inside POTACAT (sliders, profiles, limits, restores) is a
// level on that scale, and SmartSdrClient converts it here, at the moment of
// sending and of reading, and nowhere else. realFactor() is for people: what a
// screen shows, a log records and WSPR reports as watts on 6 m.
//
// A model opts in with `flexPower: { fullW, sixMW }` (lib/rig-models.js). For
// a model without it every function returns its input unchanged.

'use strict';

const SIX_M = [50e6, 54e6];

const scaleOf = (model) => (model && model.flexPower && Number(model.flexPower.fullW) > 0 ? model.flexPower : null);

/** The rfpower / tunepower to send for a level in watts: a whole percent, rounded DOWN. */
function toRfpower(watts, model) {
  const s = scaleOf(model);
  if (!s) return watts;
  const w = Number(watts);
  return w > 0 ? Math.min(100, Math.floor((w * 100) / Number(s.fullW) + 1e-9)) : 0;
}

/** The level in watts a reported rfpower stands for. */
function toWatts(rfpower, model) {
  const s = scaleOf(model);
  return s ? (Number(rfpower) * Number(s.fullW)) / 100 : rfpower;
}

/** Real watts for each watt of level, transmitting on txHz: 0.4 for an Aurora on 6 m, else 1. */
function realFactor(model, txHz) {
  const s = scaleOf(model);
  const hz = Number(txHz);
  return s && Number(s.sixMW) > 0 && hz >= SIX_M[0] && hz <= SIX_M[1] ? Number(s.sixMW) / Number(s.fullW) : 1;
}

// The active rig's model, set once by main.js (as lib/amp-drive-limit.js does).
let _model = null;
function setModelSource(fn) { _model = typeof fn === 'function' ? fn : null; }
function activeModel() { try { return _model ? _model() : null; } catch { return null; } }

module.exports = {
  toRfpower, toWatts, realFactor, setModelSource,
  currentToRfpower: (watts) => toRfpower(watts, activeModel()),
  currentToWatts: (rfpower) => toWatts(rfpower, activeModel()),
};
