/**
 * lib/cloud-upload-guard.js — keeps a log from being stored twice in POTACAT
 * Cloud (cloud handoff 2026-11-28, "upload warning").
 *
 * What went wrong: two shacks on one account had each imported the same log.
 * Each pressed Upload, and Cloud kept both copies (the records carry different
 * ids). After a cleanup merged them, one PC's catch-up asked Cloud only about
 * its own ids, heard "missing", and sent its copies again.
 *
 * Two decisions live here, both pure:
 *
 *   1. decideUploadCaution: before an Upload, when Cloud already holds
 *      contacts for the account, ask first (the renderer shows the dialog).
 *   2. idsToAsk + partitionByCloud: which local records Cloud does not hold.
 *      A record counts as on Cloud when its own id OR any id it absorbed in a
 *      merge (APP_POTACAT_MERGED_UUIDS, a comma list) has a row there, live or
 *      deleted. Used by both the full-log upload and the sign-in catch-up.
 *
 * Dual-mode: `require()` in main, `window.CloudUploadGuard` in the renderer.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CloudUploadGuard = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // The Cloud's uuid column; a malformed id fails a whole /missing batch.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

  /**
   * Should Upload ask first, and what does the dialog say?
   * @param {{cloudQsos: number|null, locale?: string}} input
   *   cloudQsos: the account's live count (cloud-get-status sync.totalQsos).
   */
  function decideUploadCaution({ cloudQsos, locale } = {}) {
    const n = Number(cloudQsos);
    if (cloudQsos == null || !Number.isFinite(n) || n <= 0) return { ask: false };
    const count = Math.floor(n).toLocaleString(locale);
    return {
      ask: true,
      count: Math.floor(n),
      title: `POTACAT Cloud already has ${count} ${n === 1 ? 'contact' : 'contacts'} for this account.`,
      lines: [
        "If this PC's log is a separate copy of the same contacts (for example, you imported the same log on each shack), uploading stores each one a second time.",
        'Upload from one PC only. Your other PCs get the contacts through sync.',
      ],
      goLabel: 'Upload anyway',
      cancelLabel: 'Cancel',
    };
  }

  /** A record's ids, lower-cased: its own first, then its aliases. Well-formed only. */
  function recordIds(rec) {
    const out = [];
    const add = (v) => {
      const s = String(v == null ? '' : v).trim();
      if (!isUuid(s)) return;
      const k = s.toLowerCase();
      if (!out.includes(k)) out.push(k);
    };
    if (!rec) return out;
    add(rec.APP_POTACAT_UUID);
    for (const a of String(rec.APP_POTACAT_MERGED_UUIDS || '').split(',')) add(a);
    return out;
  }

  /** Every id to put to POST /v1/sync/missing for these records, once each. */
  function idsToAsk(records) {
    const seen = new Set();
    for (const r of records || []) for (const id of recordIds(r)) seen.add(id);
    return [...seen];
  }

  /**
   * Split records by what /missing answered.
   * @param {object[]} records ADIF field objects
   * @param {Set<string>} missing lower-cased ids Cloud has no row for
   * @returns {{missing: object[], onCloud: object[], viaAlias: number}}
   *   missing: neither the record's own id nor any alias is on Cloud (send it).
   *     A record with no well-formed id at all is here too: Cloud cannot hold it.
   *   onCloud: Cloud holds at least one of its ids (leave it).
   *   viaAlias: how many of onCloud are held only under an absorbed id.
   */
  function partitionByCloud(records, missing) {
    const gone = missing instanceof Set ? missing : new Set([...(missing || [])].map((u) => String(u).toLowerCase()));
    const out = { missing: [], onCloud: [], viaAlias: 0 };
    for (const r of records || []) {
      const ids = recordIds(r);
      const held = ids.filter((id) => !gone.has(id));
      if (!held.length) { out.missing.push(r); continue; }
      out.onCloud.push(r);
      const own = isUuid(r.APP_POTACAT_UUID) ? String(r.APP_POTACAT_UUID).toLowerCase() : null;
      if (!own || !held.includes(own)) out.viaAlias++;
    }
    return out;
  }

  return { decideUploadCaution, recordIds, idsToAsk, partitionByCloud, isUuid };
}));
