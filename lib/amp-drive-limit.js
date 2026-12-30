'use strict';
/**
 * Amplifier drive limit, per rig (B10 row 10).
 *
 * Some amplifiers need very little drive (a Mercury LUX behind a Flex 8600 is
 * the report that asked for this): one power slider moved to 100 W, a WSPR or
 * tune restore, or a phone's power slider can overdrive them. The rig editor
 * holds one number per rig, `ampDriveLimitW`; absent or 0 means no limit.
 *
 * The limit is enforced where the power command leaves POTACAT, in the radio
 * clients themselves (RigController, the legacy CatClient and SmartSdrClient),
 * so every caller is covered, the ones written later included. They ask this
 * module for the current limit through one source main sets at start-up.
 */

const { isConfirmed, GENERIC_W } = require('./rig-full-power-check');

const MAX_FIELD_W = 2000;

/** The rig's limit in watts, or 0 for none. */
function limitW(rig) {
  const n = Number(rig && rig.ampDriveLimitW);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_FIELD_W, Math.round(n * 10) / 10);
}

/** Watts after the limit. A non-number passes through untouched. */
function clampW(watts, lim) {
  const n = Number(watts);
  if (!Number.isFinite(n)) return watts;
  return lim > 0 && n > lim ? lim : n;
}

/**
 * A Flex takes rfpower and tunepower as a percent of the radio's full power.
 * The limit as a percent, rounded DOWN so it never lands above the watts asked
 * for. 0 = no limit. A limit under 1 % still allows 1 % (the lowest setting).
 */
function flexPctLimit(lim, fullW) {
  if (!(lim > 0)) return 0;
  const full = Number(fullW) > 0 ? Number(fullW) : 100;
  return Math.max(1, Math.min(100, Math.floor((lim / full) * 100 + 1e-9)));
}

/**
 * The limit for one rig, on the scales the radio clients use (#1433).
 *
 * "Never drive above (W)" is watts at the radio. Full power (W) stretches
 * every watt POTACAT sends (lib/rig-full-power.js): with 12 entered on a 100 W
 * radio, 12 W is full drive, and a limit of 14 on that scale stopped nothing.
 * So while Full power is below what the model makes and the operator has not
 * confirmed it, the limit is taken as a share of the MODEL's power. Wrong
 * entry: the radio stops at the limit. True entry not confirmed yet: the radio
 * makes less than the limit, never more.
 *
 *   watts  the limit in the watts the CAT client is given
 *   realW  the limit as entered, with fullW, the power 100 % stands for: a
 *          Flex and a TCI server take a percent
 *   ratio  CAT watts per real watt, 1 when nothing is held back
 *
 * model is the one the connected client was BUILT with: it converts on that
 * scale until it reconnects, whatever the rig editor saved since.
 * catInRealWatts: Hamlib's own RFPOWER, whose full scale Hamlib reports.
 */
function forRig({ rig, model, catInRealWatts } = {}) {
  const realW = limitW(rig);
  if (!realW) return { watts: 0, realW: 0, fullW: 0, ratio: 1 };
  let full = Number(model && model.maxPower) > 0 ? Number(model.maxPower) : 0;
  let base = Number(model && model.fullPowerModelW) > 0 ? Number(model.fullPowerModelW) : 0;
  const noModel = !full; // TCI with no Radio Model: only the percent uses Full power
  if (noModel && Number(rig.fullPowerW) > 0) { full = Number(rig.fullPowerW); base = GENERIC_W; }
  if (!(base > full && full > 0) || isConfirmed({ fullPowerW: full, fullPowerConfirmedW: rig.fullPowerConfirmedW })) return { watts: realW, realW, fullW: full, ratio: 1 };
  if (catInRealWatts || noModel) return { watts: realW, realW, fullW: base, ratio: 1 };
  return { watts: realW * full / base, realW, fullW: base, ratio: full / base };
}

/** The Flex API sets this radio's power. SmartSDR can also be up beside another radio, for panadapter
 *  spots only: that radio keeps its own scale. The PTT path's own rule (main.js flexApiOwnsRadio). */
function flexApiSetsPower(smartSdr, rigType, cat) {
  if (!smartSdr || !smartSdr.connected) return false;
  return rigType === 'flex' || !!(smartSdr.canTune && (smartSdr.mode === 'self' || !cat || !cat.connected));
}

/**
 * A reported level above the limit (half a watt of slack for rounding). The
 * slack is at the radio, so it shrinks with the scale, down to the 0.1 W a
 * readback is rounded to.
 */
function overLimit(reportedW, lim, ratio = 1) {
  const n = Number(reportedW);
  return lim > 0 && Number.isFinite(n) && n > lim + Math.max(0.051, 0.5 * ratio);
}

/** A limit for a log line: 14, 1.68. */
function fmtW(w) { return String(Math.round(Number(w) * 100) / 100); }

/** The rig editor's field: the box ticked and a positive number, else 0. */
function parseField(checked, value) {
  if (!checked) return 0;
  return limitW({ ampDriveLimitW: parseFloat(value) });
}

// ── The current limit, for the radio clients ─────────────────────────────
// main.js sets the source once; it reads the active rig every call, so a rig
// switch or an edit in the rig editor takes effect on the next command.
let _source = null;
function setLimitSource(fn) { _source = typeof fn === 'function' ? fn : null; }
/** { watts, realW, fullW } for the active rig (forRig); watts 0 = no limit. */
function current() {
  if (!_source) return { watts: 0, realW: 0, fullW: 0 };
  try {
    const r = _source() || {};
    const watts = Number(r.watts) > 0 ? Number(r.watts) : 0;
    return { watts, realW: Number(r.realW) > 0 ? Number(r.realW) : watts, fullW: Number(r.fullW) > 0 ? Number(r.fullW) : 0 };
  } catch {
    return { watts: 0, realW: 0, fullW: 0 };
  }
}
function currentLimitW() { return current().watts; }
function currentFlexPctLimit() { const c = current(); return flexPctLimit(c.realW, c.fullW); }

module.exports = { flexApiSetsPower,
  MAX_FIELD_W, limitW, clampW, flexPctLimit, forRig, overLimit, fmtW, parseField,
  setLimitSource, current, currentLimitW, currentFlexPctLimit,
};
