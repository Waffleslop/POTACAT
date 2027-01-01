'use strict';
// Import Log reading one of our own log backups (lib/log-backup.js). A backup
// holds this log's own contacts, each with its id (APP_POTACAT_UUID), so two
// things are known that no other import can know:
//
// - A contact whose id is in the log is there, also when its call or time was
//   corrected after the backup. It is left as it is.
// - A contact that was deleted from POTACAT Cloud under its id can never come
//   back under it: the Cloud keeps a deleted id deleted, and the next full
//   sync takes the contact out of the log again. It gets a new id. All others
//   keep theirs: after a lost log they are still alive in the Cloud, and a new
//   id would double them there.
//
// Pure: `wasDeleted(id)` is lib/cloud-deleted-ids.js.

const key = (id) => String(id || '').trim().toLowerCase();
const aliasesOf = (r) => String(r.APP_POTACAT_MERGED_UUIDS || '').split(',').map((s) => s.trim()).filter(Boolean);

/**
 * @param {object[]} existing - the log's records
 * @param {object[]} records - the backup's records, the newest backup first
 * @param {(id: string) => boolean} wasDeleted
 * @returns {{ records: object[], skipped: number }} what is still to be compared by content
 */
function planRestore(existing, records, wasDeleted) {
  const have = new Set();
  for (const r of existing) for (const id of [r.APP_POTACAT_UUID, ...aliasesOf(r)]) if (id) have.add(key(id));
  const out = [];
  let skipped = 0;
  for (const r of records) {
    const id = key(r.APP_POTACAT_UUID);
    if (id && have.has(id)) { skipped++; continue; }
    if (id) have.add(id); // the same contact in a second, older backup
    const rec = { ...r };
    if (id && wasDeleted(id)) {
      delete rec.APP_POTACAT_UUID; // the log's append gives it a new one
      delete rec.APP_POTACAT_VERSION;
    }
    const alive = aliasesOf(rec).filter((a) => !wasDeleted(key(a)));
    if (alive.length) rec.APP_POTACAT_MERGED_UUIDS = alive.join(',');
    else delete rec.APP_POTACAT_MERGED_UUIDS;
    out.push(rec);
  }
  return { records: out, skipped };
}

module.exports = { planRestore };
