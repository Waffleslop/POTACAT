'use strict';
/**
 * JTCAT Drive remembered per radio and band (#1203: "it differs by band").
 *
 * Only a level the operator set on that radio and band is kept. A band merely
 * passed through keeps nothing and goes on with the level in force, so a scan
 * or a new radio can never bring back a level nobody chose.
 *
 * Drive is the audio level into the radio, not RF watts: the rig's amplifier
 * limit and a Guest Pass cap are applied to the watts, elsewhere.
 *
 * map: { [rigId]: { [band]: gain } }, gain 0-1 (main.js jtcatTxGain's scale).
 * Pure; main.js owns the settings and the live level.
 */
const NO_RIG = 'none';

function clampGain(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.max(0, Math.min(1, v));
}
function own(o, k) { return !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k); }

/** The level kept for this radio and band, 0-1, or null. */
function stored(map, rigId, band) {
  const rig = String(rigId || NO_RIG);
  if (!band || !own(map, rig) || !own(map[rig], band)) return null;
  return clampGain(map[rig][band]);
}

/** A copy of the map with this level kept. A bad level or no band: unchanged. */
function keep(map, rigId, band, gain) {
  const g = clampGain(gain);
  const base = map && typeof map === 'object' && !Array.isArray(map) ? map : {};
  if (!band || g == null) return base;
  const rig = String(rigId || NO_RIG);
  return { ...base, [rig]: { ...(own(base, rig) ? base[rig] : {}), [band]: g } };
}

module.exports = { stored, keep };
