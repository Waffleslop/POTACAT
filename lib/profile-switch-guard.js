// lib/profile-switch-guard.js — no settings save once an operator switch has
// begun (GitHub #344).
//
// Switching operator profile saves the current operator, moves the
// activeProfile pointer to the new one, and then restarts POTACAT after the
// radio is released (a second or more). The in-memory settings still hold the
// OLD operator's callsign, log path and Cloud sign-in, but now point at the
// NEW profile. Any save in that window (the Settings save, a debounced save,
// a window-bounds save, a Cloud sign-in refresh, a paired-device change, a
// quit handler) wrote the old operator into the new profile's file, and the
// restarted app opened as the new callsign with the old operator's settings.
//
// The rule: once the pointer has moved, every settings-file write is refused
// until the process exits. The one gate sits on the single function that
// writes settings files in main.js (_writeJsonAtomic), so a new save path
// cannot slip past it. The relaunched process starts with a fresh gate.
'use strict';

function createSettingsWriteGate(opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  let closed = null; // { from, to }
  let refused = 0;
  return {
    /** Close the gate: from now on no settings file is written. */
    close(from, to) {
      if (closed) return;
      closed = { from: String(from || ''), to: String(to || '') };
      log(`[multi-op] switching operator ${closed.from || '?'} -> ${closed.to || '?'}: settings saves are held until POTACAT restarts`);
    },
    isClosed() { return !!closed; },
    /** True when a write may go ahead; false (and said once in the log) when refused. */
    allowWrite(file) {
      if (!closed) return true;
      refused++;
      if (refused === 1) {
        log(`[multi-op] settings save refused during the operator switch (${file || 'settings'}): the new operator's settings stay as they were`);
      }
      return false;
    },
    refusedCount() { return refused; },
  };
}

/**
 * The switch itself, in the order that keeps both profiles right:
 *   1. save the current operator (its own file, pointer unchanged),
 *   2. move the pointer to the new operator,
 *   3. close the gate, in the same tick, before anything else can run,
 *   4. mark the new operator active in memory.
 * A failure in 1 or 2 leaves the gate open and the switch not made.
 *
 * deps: { settings, saveSettings(s), setActiveProfilePointer(call), gate }
 */
function commitProfileSwitch(toCall, deps) {
  const { settings, saveSettings, setActiveProfilePointer, gate } = deps;
  const call = String(toCall || '').toUpperCase().trim();
  const previous = String((settings && settings.activeProfile) || '');
  saveSettings(settings);
  setActiveProfilePointer(call);
  gate.close(previous, call);
  settings.activeProfile = call;
  return { previous, call };
}

/**
 * What the global settings.json holds after the activeProfile pointer moves
 * (GitHub #314). The pointer used to be written as "read the file, set the
 * pointer, write it back", with an empty object when the read gave nothing
 * (a file another program held open, a file that did not parse and had no
 * backup). That wrote a settings.json holding the pointer alone: the rig list,
 * the active rig and every other machine setting gone, while the operator's
 * profile kept its catTarget, so the next start made up a bare
 * "Serial CAT on COM4" rig in place of the operator's radio.
 *
 * The machine keys POTACAT holds in memory are the floor; what the file says
 * wins over them key by key, so nothing on disk is lost either.
 *
 * @param {object|null} diskGlobal   the global file as read, or null
 * @param {object|null} memoryGlobal the machine keys of the settings in memory
 * @param {string} call              the operator the pointer moves to
 */
function globalWithPointer(diskGlobal, memoryGlobal, call) {
  const out = Object.assign({}, memoryGlobal || {}, diskGlobal || {});
  out.activeProfile = String(call || '').toUpperCase();
  return out;
}

/**
 * A callsign typed while POTACAT has no active operator (GitHub #1413). When
 * settings.json was lost and several operators exist, POTACAT starts blank;
 * typing the callsign back in looked like a first setup, and the blank station
 * was written over that operator's saved file.
 *
 * What the file holds wins for every operator key, in memory too, so the next
 * save writes the saved station and not the blank one. Machine keys (the rig
 * list) are left alone: they belong to settings.json. A key the file does not
 * have, or holds blank, keeps the value in memory. So does a key the active rig
 * carries (catTarget, its audio devices): a radio set up again since then is
 * not sent back to the old port.
 *
 * What the operator entered in this very save wins (`entered`: the keys it
 * changed to something), and so do a Cloud sign-in and a phone pairing made
 * while there was no operator.
 *
 * @param {object} s                the settings in memory (changed in place)
 * @param {object|null} saved       profiles/<CALL>/settings.json as read, or null
 * @param {(k: string) => boolean} isGlobalKey
 * @param {Set<string>} [entered]
 * @returns {boolean} true when a saved station was taken back (not for the
 *   near-empty file a newly added operator starts with)
 */
function adoptSavedProfile(s, saved, isGlobalKey, entered) {
  if (!s || !saved || typeof saved !== 'object') return false;
  const keys = Object.keys(saved).filter((k) => !isGlobalKey(k) && k !== 'myCallsign');
  if (!keys.length) return false;
  const rig = (Array.isArray(s.rigs) ? s.rigs : []).find((r) => r && r.id === s.activeRigId) || null;
  const signedInNow = !!s.cloudAccessToken;
  let found = false;
  for (const k of keys) {
    const v = saved[k];
    const blank = v == null || v === '';
    if (!blank && k !== 'adifLogPath') found = true;
    if (k in s && blank) continue;
    if (entered && entered.has(k)) continue;
    if (rig && k in rig && k in s) continue;
    if (signedInNow && /^cloud/.test(k)) continue; // may be another account's sync state
    if (k === 'pairedDevices' && Array.isArray(v) && Array.isArray(s[k]) && s[k].length) {
      const have = new Set(s[k].map((d) => d && d.id));
      s[k] = s[k].concat(v.filter((d) => d && !have.has(d.id)));
      continue;
    }
    s[k] = v;
  }
  return found;
}

/**
 * The keys a save changes to something (not to blank): what the operator just
 * entered. The Settings form sends every field, so a value for a key POTACAT
 * did not hold yet may be the form's default: it counts only for what the first
 * screen asks (the grid and the usage statistics choice).
 */
function enteredKeys(before, patch) {
  const out = new Set();
  for (const k of Object.keys(patch || {})) {
    const v = patch[k];
    if (v == null || v === '') continue;
    if (!(k in (before || {})) && k !== 'grid' && k !== 'enableTelemetry') continue;
    if (JSON.stringify(v) !== JSON.stringify((before || {})[k])) out.add(k);
  }
  return out;
}

module.exports = { createSettingsWriteGate, commitProfileSwitch, globalWithPointer, adoptSavedProfile, enteredKeys };
