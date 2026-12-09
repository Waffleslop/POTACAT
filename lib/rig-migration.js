// lib/rig-migration.js — when a saved CAT target becomes a rig, and when it
// must not (GitHub #314).
//
// Before My Rigs (0.9.6, 2026-02) the radio was one settings key, catTarget.
// migrateRigSettings in main.js turned that key into the first entry of the
// rig list. Today catTarget is still saved, as a copy of the active rig's
// target, in the operator's profile file, while the rig list (rigs,
// activeRigId) lives in the machine's global settings.json. So a file that
// has a catTarget and no rig list is no longer an old file: it is a global
// file that lost its rig list. The old rule ("catTarget set, rig list empty:
// make a rig") answered that loss with a made-up "Serial CAT on COM4" entry
// with none of the rig's own settings, and said nothing (#314).
//
// The rules now:
//   - a rig list with rigs in it is never touched;
//   - an EMPTY rig list is the operator's own (they removed every rig):
//     nothing is made from a leftover catTarget;
//   - no rig list at all in a single-file settings.json (no activeProfile,
//     the layout before operator profiles) is a genuinely old file: the
//     catTarget becomes the first rig, as it always did, and the log says so;
//   - no rig list at all in the profile layout means the rig list was lost:
//     the catTarget still becomes a rig so the radio keeps connecting, and the
//     log says plainly that the rig list was missing and what was made.
'use strict';

/**
 * Decide what the rig migration does with a loaded settings object. Pure: the
 * caller applies the result and saves.
 *
 * @param {object} s  the merged settings as loaded
 * @param {object} [opts] { now: ms, describe: (target) => rig name (main's describeTargetForMigration) }
 * @returns {{ action: 'none'|'legacy'|'lost', rig?: object, log?: string }}
 */
function planRigMigration(s, opts = {}) {
  if (!s || typeof s !== 'object') return { action: 'none' };
  const hasList = Array.isArray(s.rigs);
  if (hasList && s.rigs.length) return { action: 'none' };
  if (!s.catTarget || typeof s.catTarget !== 'object') return { action: 'none' };
  if (hasList) return { action: 'none' }; // an empty list is the operator's own
  const describe = typeof opts.describe === 'function' ? opts.describe : () => 'Radio';
  const rig = {
    id: 'rig_' + (opts.now || Date.now()),
    name: describe(s.catTarget),
    catTarget: JSON.parse(JSON.stringify(s.catTarget)),
  };
  if (!s.activeProfile) {
    return {
      action: 'legacy',
      rig,
      log: `[Rig] settings from before the rig list: the saved CAT target is now the rig "${rig.name}"`,
    };
  }
  return {
    action: 'lost',
    rig,
    log: `[Rig] WARNING: settings.json has no rig list, but operator ${s.activeProfile} has a saved CAT target. `
      + `The rig list was lost (GitHub #314). Made "${rig.name}" from the CAT target so the radio still connects; `
      + 'its model, audio and other rig settings were not saved with it. Open Settings > Radio and pick your radio again.',
  };
}

/**
 * Apply a plan to the settings object. Returns true when it changed anything
 * that must be saved. Never removes or replaces an existing rig.
 */
function applyRigMigration(s, plan) {
  if (!plan || plan.action === 'none' || !plan.rig) return false;
  if (!Array.isArray(s.rigs)) s.rigs = [];
  if (s.rigs.length) return false; // belt and braces: a list with rigs is never touched
  s.rigs.push(plan.rig);
  s.activeRigId = plan.rig.id;
  delete s.catTarget;
  return true;
}

// Stable JSON: object keys sorted, so two copies of one rig compare equal
// whatever order their keys were written in.
function stableJson(v) {
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
  }
  return JSON.stringify(v === undefined ? null : v);
}

/**
 * Drop exact copies from the rig list (a repeated migration could add the same
 * rig twice). A copy is a rig equal to an earlier one in everything but its id.
 * Two rigs that share a connection but differ in name, model or any other
 * setting are both the operator's: an IC-7300 and an IC-7610 behind one DXLab
 * Commander address were cut to one at every start, keyed on the connection
 * alone (#1236).
 * @returns {{ rigs: object[], removed: object[] }}
 */
function dedupeRigs(rigs) {
  const list = Array.isArray(rigs) ? rigs : [];
  const seen = new Set();
  const kept = [];
  const removed = [];
  for (const r of list) {
    const { id, ...rest } = r || {};
    const key = stableJson(rest);
    if (seen.has(key)) { removed.push(r); continue; }
    seen.add(key);
    kept.push(r);
  }
  return { rigs: kept, removed };
}

/** The session-log line for a rig removed as a copy. */
function dedupeLogLine(r, keptName) {
  const name = (r && r.name) || '(unnamed rig)';
  return `[Rigs] Removed a duplicate rig at startup: "${name}" was an exact copy of "${keptName || name}"`;
}

module.exports = { planRigMigration, applyRigMigration, dedupeRigs, dedupeLogLine };
