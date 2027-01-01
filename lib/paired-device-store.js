'use strict';
/**
 * Which operator's settings file each paired device is saved in.
 * Used by main/echocat-pairing.js; tests in test/paired-device-store-test.js.
 *
 * A pairing is saved with the operator it was made under. When that operator
 * has no folder on this computer (archived, or the folder is gone), or its
 * settings file cannot be read or written, it is saved with the active
 * operator instead, unchanged: it keeps its own operator's callsign, so it goes
 * back to that operator when that file can be used again. It used to
 * be saved nowhere, and the phone had to pair again after the next restart.
 *
 * A row is only ever moved whole. Its token, expiry and trust stay what they
 * were, and the phone is what every paired phone is: a device of this shack,
 * working with whichever operator is active.
 */
const upper = (/** @type {any} */ v) => String(v || '').toUpperCase();

/**
 * @param {any[]} devices  every paired device the server holds
 * @param {string} activeCall
 * @param {(call: string) => boolean} hasOperator  the operator has a folder here
 * @returns {{ active: any[], others: Record<string, any[]>, kept: any[] }}
 *   kept: the rows in `active` that belong to an operator who is not here
 */
function groupByOperator(devices, activeCall, hasOperator) {
  const active = [], kept = [];
  /** @type {Record<string, any[]>} */
  const others = Object.create(null);
  for (const dev of devices) {
    const call = upper(dev.profileCallsign || activeCall);
    if (call === activeCall) active.push(dev);
    else if (hasOperator(call)) (others[call] = others[call] || []).push(dev);
    else { active.push(dev); kept.push(dev); }
  }
  return { active, others, kept };
}

/**
 * The rows of an operator who is about to be archived, each stamped with that
 * operator. The server's copy wins (a newer expiry or trust). A row only the
 * file has is kept too: the server may be off.
 * @param {any} fileRows @param {any[]} liveRows @param {string} call
 */
function rowsOfOperator(fileRows, liveRows, call) {
  const rows = (Array.isArray(fileRows) ? fileRows : []).filter((d) => d && d.id);
  const ids = new Set(rows.map((d) => d.id));
  const live = new Map(liveRows.map((d) => [d.id, d]));
  const extra = liveRows.filter((d) => !ids.has(d.id) && upper(d.profileCallsign) === call);
  return rows.map((d) => live.get(d.id) || d).concat(extra)
    .map((d) => (d.profileCallsign ? d : { ...d, profileCallsign: call }));
}

/**
 * Every paired device on this computer, whichever operator it is saved with:
 * the server's list at start. An operator whose file cannot be read is skipped.
 * @param {string[]} calls @param {(call: string) => any} rowsOf @param {() => any} rootRows
 * @param {Set<string>} revoked  ids never to load, whatever a file says (lib/revoked-pairings.js)
 */
function loadAll(calls, rowsOf, rootRows, revoked) {
  /** @type {Map<string, any>} */
  const byId = new Map();
  /** Ids read from their own operator's file. */
  const own = new Set();
  /** @param {() => any} read @param {string} call */
  const add = (read, call) => {
    try {
      const rows = read();
      for (const dev of (Array.isArray(rows) ? rows : [])) {
        if (!dev || !dev.id || revoked.has(dev.id)) continue;
        const isOwn = !dev.profileCallsign || upper(dev.profileCallsign) === upper(call);
        // Twice: the copy with another operator is the newer one. It was made
        // because the device's own operator's file could not be written.
        if (byId.has(dev.id) && !(call && !isOwn && own.has(dev.id))) continue;
        if (isOwn) own.add(dev.id); else own.delete(dev.id);
        // Devices paired before the operator was noted get the one they are saved with.
        byId.set(dev.id, dev.profileCallsign || !call ? dev : { ...dev, profileCallsign: call });
      }
    } catch { /* unreadable: the others still load */ }
  };
  for (const call of calls) add(() => rowsOf(call), call);
  // The root settings.json too ("pairing revoked after updates", 2026-07-18):
  // with the operator pointer lost for a moment, a new pairing was saved there,
  // and the next start forgot the device.
  add(rootRows, '');
  return [...byId.values()];
}

module.exports = { loadAll, groupByOperator, rowsOfOperator };
