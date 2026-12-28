'use strict';
// SPDX-License-Identifier: Apache-2.0
/**
 * Mirror a remote shack's settings on this desktop while connected.
 *
 * The shack already sends a settings blob in auth-ok and settings-update
 * (main.js buildRemoteSettings); ECHOCAT adopts it wholesale, which is why
 * the phone mirrors the shack. A desktop driving the same shack ignored
 * almost all of it and showed its own local Custom CAT buttons, CW macros
 * and watchlist instead.
 *
 * This module is the pure overlay logic. main.js owns the wiring: when the
 * operator opted in for a target (target.mirrorSettings) and the link is
 * up, applyMirror() swaps the whitelisted keys in the in-memory settings
 * object for the shack's values and hands back a backup of the local ones.
 * restoreMirror() puts the local values back on disconnect. The settings
 * file is never written with mirrored values: saveSettings() strips the
 * overlay via settingsForSave() while a mirror is active.
 *
 * Two-way: edits to Custom CAT buttons and CW macros (the S&P bank) made
 * on the mirroring desktop go back to the shack over the same C2S messages
 * ECHOCAT already uses (save-custom-cat-buttons / save-cw-macros). The
 * shack persists them and re-pushes settings-update to every client, last
 * writer wins, whole set. writebackMessages() diffs the incoming save
 * against the current overlay so an unrelated Settings save carrying the
 * shack's own values back does not stomp a newer edit made on the shack.
 *
 * Machine-local state never mirrors: audio devices, PTT key, COM ports,
 * window layout and credentials are not in the blob and not in the
 * whitelist below. Guest Pass targets never mirror (the lending station's
 * setup is not the guest's to adopt).
 */

// Blob field -> local settings key. remoteCwBanks is handled separately
// because one blob field feeds two local keys (cwMacros / cwMacrosRun).
const FIELD_MAP = Object.freeze({
  customCatButtons: 'customCatButtons',
  remoteCwMacros: 'cwMacros',
  watchlist: 'watchlist',
  watchlistGroups: 'watchlistGroups',
  licenseClass: 'licenseClass',
  hideOutOfBand: 'hideOutOfBand',
  cwFilterWidth: 'cwFilterWidth',
  ssbFilterWidth: 'ssbFilterWidth',
  digitalFilterWidth: 'digitalFilterWidth',
  enableSplit: 'enableSplit',
});

const LOCAL_KEYS = Object.freeze([
  ...Object.values(FIELD_MAP),
  'cwMacrosRun',
  'cwEsmEnabled',
]);

function clone(v) {
  if (v == null || typeof v !== 'object') return v;
  return JSON.parse(JSON.stringify(v));
}

/** May this target mirror? Opt-in per shack; Guest Pass never. */
function mirrorAllowed(target) {
  if (!target || target.kind === 'pass') return false;
  return target.mirrorSettings === true;
}

/**
 * Default for a target that has never chosen: on for the operator's own
 * account-linked (Cloud) shack, off otherwise. An explicit choice
 * (mirrorSettings true/false) always wins.
 */
function mirrorDefault(target) {
  if (!target || target.kind === 'pass') return false;
  if (typeof target.mirrorSettings === 'boolean') return target.mirrorSettings;
  return !!(target.accountLinked || target.trust === 'account');
}

/** Whitelisted overlay values from a shack settings blob, keyed locally. */
function overlayFromBlob(blob) {
  const out = {};
  if (!blob || typeof blob !== 'object') return out;
  for (const [blobKey, localKey] of Object.entries(FIELD_MAP)) {
    if (blob[blobKey] !== undefined && blob[blobKey] !== null) {
      out[localKey] = clone(blob[blobKey]);
    }
  }
  const banks = blob.remoteCwBanks;
  if (banks && typeof banks === 'object') {
    if (Array.isArray(banks.sp)) out.cwMacros = clone(banks.sp);
    if (Array.isArray(banks.run)) out.cwMacrosRun = clone(banks.run);
    if (typeof banks.esm === 'boolean') out.cwEsmEnabled = banks.esm;
  }
  return out;
}

/**
 * Swap the overlay into `settings` in place. Returns { backup, changed }
 * where backup holds the previous local values (only for keys the overlay
 * touched, with `had` marking keys that existed) for restoreMirror() and
 * settingsForSave(). Re-applying with a fresh blob keeps the ORIGINAL
 * local backup when `priorBackup` is passed, so live settings-update
 * pushes never capture mirrored values as "local".
 */
function applyMirror(settings, blob, priorBackup) {
  const overlay = overlayFromBlob(blob);
  const backup = priorBackup || {};
  const changed = [];
  for (const [key, value] of Object.entries(overlay)) {
    if (!(key in backup)) {
      backup[key] = { had: key in settings, value: clone(settings[key]) };
    }
    if (JSON.stringify(settings[key]) !== JSON.stringify(value)) changed.push(key);
    settings[key] = value;
  }
  return { backup, changed };
}

/** Put the local values back. Keys that did not exist locally are removed. */
function restoreMirror(settings, backup) {
  if (!backup) return [];
  const changed = [];
  for (const [key, entry] of Object.entries(backup)) {
    if (entry && entry.had) settings[key] = clone(entry.value);
    else delete settings[key];
    changed.push(key);
  }
  return changed;
}

/**
 * A copy of settings safe to write to disk while a mirror is active:
 * mirrored keys carry their local (backed-up) values, so the shack's
 * setup never lands in this computer's settings file.
 */
function settingsForSave(settings, backup) {
  if (!backup || Object.keys(backup).length === 0) return settings;
  const out = { ...settings };
  for (const [key, entry] of Object.entries(backup)) {
    if (entry && entry.had) out[key] = clone(entry.value);
    else delete out[key];
  }
  return out;
}

/**
 * C2S write-back messages for a settings save made while mirroring.
 * Only keys that actually differ from the current overlay produce a
 * message. The Run CW bank and ESM switch have no C2S setter yet, so
 * they stay shack-edited; watchlist and display prefs likewise.
 */
function writebackMessages(patch, current) {
  const msgs = [];
  if (!patch || typeof patch !== 'object') return msgs;
  const cur = current || {};
  if (Array.isArray(patch.customCatButtons)
      && JSON.stringify(patch.customCatButtons) !== JSON.stringify(cur.customCatButtons)) {
    msgs.push({ type: 'save-custom-cat-buttons', buttons: clone(patch.customCatButtons) });
  }
  if (Array.isArray(patch.cwMacros)
      && JSON.stringify(patch.cwMacros) !== JSON.stringify(cur.cwMacros)) {
    msgs.push({ type: 'save-cw-macros', macros: clone(patch.cwMacros) });
  }
  return msgs;
}

/**
 * Optimistic overlay update for a write-back edit: the UI shows the edit
 * now, the shack's settings-update broadcast reconciles when it lands.
 * Mutates only the written-back keys; the local backup is untouched, so
 * disconnect still restores this computer's own values.
 */
function applyWriteback(settings, patch) {
  const msgs = writebackMessages(patch, settings);
  for (const m of msgs) {
    if (m.type === 'save-custom-cat-buttons') settings.customCatButtons = clone(m.buttons);
    if (m.type === 'save-cw-macros') settings.cwMacros = clone(m.macros);
  }
  return msgs;
}

module.exports = {
  FIELD_MAP,
  LOCAL_KEYS,
  mirrorAllowed,
  mirrorDefault,
  overlayFromBlob,
  applyMirror,
  restoreMirror,
  settingsForSave,
  writebackMessages,
  applyWriteback,
};
