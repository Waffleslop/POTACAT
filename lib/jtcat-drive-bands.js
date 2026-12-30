'use strict';
/**
 * JTCAT Drive remembered per radio and band (#1203: "it differs by band").
 *
 * Drive is the audio level into the radio, not RF watts, so this never touches
 * a power limit (the rig's amplifier limit and a Guest Pass cap are applied to
 * the watts, elsewhere). It is kept per radio as well as per band: the level
 * that suits a radio alone could overdrive another one with an amplifier.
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

/**
 * The radio or the band changed. The place being left keeps the level it was
 * run at, so coming back restores it even if it was never adjusted there. A
 * place with nothing kept goes on with the level in force, as before.
 * @returns {{ map: object, gain: number|null }} gain: the level to load, null = no change
 */
function move(map, from, to, liveGain) {
  let next = map && typeof map === 'object' && !Array.isArray(map) ? map : {};
  if (from && from.band && stored(next, from.rigId, from.band) == null) next = keep(next, from.rigId, from.band, liveGain);
  const g = stored(next, to.rigId, to.band);
  const live = clampGain(liveGain);
  return { map: next, gain: g == null || (live != null && Math.abs(g - live) < 0.0005) ? null : g };
}

module.exports = { stored, keep, move };
