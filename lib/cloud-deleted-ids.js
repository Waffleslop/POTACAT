'use strict';
// Which contact ids are deleted in POTACAT Cloud, as far as this computer
// knows: deleted here while signed in, or pulled as deleted. The sync journal
// forgets a delete once it is sent; bringing a contact back from a log backup
// needs to know it later (lib/log-restore.js). Sync itself never reads this.
//
// One line per change in `<userData>/cloud-deleted-ids.txt`: "- id" deleted,
// "+ id" alive again. Only what is new is written. Nothing here may stop a
// delete or a sync: a file that cannot be read or written costs only this
// knowledge.

const fs = require('fs');
const path = require('path');
const { DECLINED } = require('./cloud-delete-guard');

const key = (id) => String(id || '').trim().toLowerCase();

class CloudDeletedIds {
  constructor(userDataPath, { log = () => {} } = {}) {
    this._file = path.join(userDataPath, 'cloud-deleted-ids.txt');
    this._log = log;
    this._ids = null; // read at the first use
    this._told = false;
    this._pending = () => []; // ids whose delete has not been sent yet (watch)
  }

  _load() {
    if (this._ids) return this._ids;
    const ids = this._ids = new Set();
    let text = '';
    try { text = fs.readFileSync(this._file, 'utf-8'); } catch { /* none yet */ }
    for (const m of text.matchAll(/^([-+]) ([0-9a-f-]{36})$/gm)) { if (m[1] === '-') ids.add(m[2]); else ids.delete(m[2]); }
    return ids;
  }

  has(id) { return this._load().has(key(id)); }

  /**
   * Pulled contacts say of each id whether it is deleted. One this computer
   * deleted itself is still alive there until that delete is sent: it stays
   * noted. Returns the contacts as they came.
   */
  pulled(qsos) {
    const pending = new Set([...this._pending()].map(key));
    this.note({
      deleted: qsos.filter((q) => q.isDeleted).map((q) => q.uuid),
      alive: qsos.filter((q) => !q.isDeleted && !pending.has(key(q.uuid))).map((q) => q.uuid),
    });
    return qsos;
  }

  /** The operator's answer to deletes the Cloud held: kept ones are alive there. Returns it as it came. */
  answered(answer) {
    if (answer.action === 'keep') this.note({ alive: answer.resolved });
    return answer;
  }

  /** @param {{ deleted?: Iterable<string>, alive?: Iterable<string> }} change */
  note({ deleted = [], alive = [] }) {
    try {
      const ids = this._load();
      const lines = [];
      for (const id of alive) { if (ids.delete(key(id))) lines.push(`+ ${key(id)}`); }
      for (const id of deleted) { const k = key(id); if (k && !ids.has(k)) { ids.add(k); lines.push(`- ${k}`); } }
      if (lines.length) fs.appendFileSync(this._file, '\n' + lines.join('\n') + '\n');
    } catch (err) {
      if (!this._told) this._log(`[Cloud] could not note deleted contacts: ${err.message}`);
      this._told = true;
    }
  }
}

/** Note the deletes a sync journal takes up, and those the operator kept in the Cloud after all. */
CloudDeletedIds.watch = function watch(journal, userDataPath, opts) {
  const ids = journal.deletedIds = new CloudDeletedIds(userDataPath, opts);
  const { appendMany, markDeleteGuard } = journal;
  ids._pending = () => journal.getAll().filter((e) => e.action === 'delete' && e.deleteGuard !== DECLINED).map((e) => e.uuid);
  journal.appendMany = function (entries) {
    appendMany.call(this, entries);
    ids.note({ deleted: entries.filter((e) => e.action === 'delete').map((e) => e.uuid) });
  };
  journal.markDeleteGuard = function (entries, value) {
    if (value === DECLINED) ids.note({ alive: entries.map((e) => e.uuid) });
    return markDeleteGuard.call(this, entries, value);
  };
  return journal;
};

module.exports = CloudDeletedIds;
