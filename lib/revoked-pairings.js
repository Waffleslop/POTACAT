'use strict';
/**
 * The ids of every paired device that was revoked, in a file of their own.
 * Used by main/echocat-pairing.js and read by scripts/launcher.js; tests in
 * test/paired-device-store-test.js.
 *
 * Revoking takes the device out of the settings files. One of those can be held
 * by another program at that moment, or come back later from a backup or an
 * archived operator. A device on this list is not loaded from any of them.
 * Ids only: never a token, name or address. An id is random and never used
 * again, so nothing is taken off the list.
 *
 * A save that fails is tried again every RETRY_MS, and at every later change.
 */
const fs = require('fs');
const SettingsFile = require('./settings-file');

const FILE_NAME = '_revoked-pairings.json'; // in profiles/; "_" = not an operator
const RETRY_MS = 30000;

/** @param {string} p @returns {string[] | null} null = it is there but could not be read */
function readIds(p) {
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); } catch (err) { return err && err.code === 'ENOENT' ? [] : null; }
  try { const ids = JSON.parse(raw).ids; return Array.isArray(ids) ? ids.map(String) : []; } catch { return []; } // damaged: its .bak has them
}

/**
 * @param {string} file
 * @param {(line: string) => void} log
 */
function createRevokedPairings(file, log) {
  /** @type {Set<string>} */
  const ids = new Set();
  let loaded = false, unsaved = false, said = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;

  function load() {
    if (loaded) return true;
    const main = readIds(file), copy = readIds(file + '.bak');
    for (const id of [...(main || []), ...(copy || [])]) ids.add(id);
    loaded = main !== null;
    return loaded;
  }

  function save() {
    if (!unsaved) return;
    let why = '';
    try {
      // Never over a list that could not be read: it may hold more.
      if (!load()) throw Object.assign(new Error(), { code: 'it could not be read' });
      SettingsFile.writeSettingsFile(file, { ids: [...ids] });
      try { fs.copyFileSync(file, file + '.bak'); } catch { /* best effort */ }
      unsaved = false;
    } catch (err) { why = String((err && err.code) || 'error'); } // the code only: a message holds the path
    if (unsaved && !said) log(`[Pair] The list of revoked devices could not be saved (${why}). The device is revoked now; POTACAT keeps trying to save it. Keep POTACAT open until the log says it is saved.`);
    if (!unsaved && said) log('[Pair] The list of revoked devices is saved now.');
    said = unsaved;
    if (unsaved && !timer) {
      timer = setTimeout(() => { timer = null; save(); }, RETRY_MS);
      if (timer.unref) timer.unref();
    }
  }

  return {
    /** Every revoked id. */
    ids() { load(); return ids; },
    /** @param {string} id */
    add(id) { load(); if (ids.has(id)) return; ids.add(id); unsaved = true; save(); },
    /** Try a failed save again. */
    save,
  };
}

module.exports = { createRevokedPairings, FILE_NAME, RETRY_MS };
