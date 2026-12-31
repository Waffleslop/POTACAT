'use strict';

// Local only. No ADIF flags or contact details go into this sidecar.
// Keep the hold across edits, restarts and changes of backup drive.
const fs = require('node:fs');
const { randomUUID, createHash } = require('node:crypto');
const { logbookBackups } = require('./logbook-backup');
const { identities } = require('./logbook-recovery-plan');
const { isValidUuid } = require('./qso-log');

const filename = (root, file) => logbookBackups(root, file).dir + '.upload-holds.json';
const digest = ids => createHash('sha256').update(JSON.stringify(ids)).digest('hex');

function readHolds(root, file) {
  const name = filename(root, file);
  const stat = fs.lstatSync(name, { throwIfNoEntry: false });
  if (!stat) return new Set();
  if (!stat.isFile()) throw new Error('Unsafe recovery hold file.');
  const data = JSON.parse(fs.readFileSync(name, 'utf8'));
  if (data?.schema !== 1 || !Array.isArray(data.ids) || !data.ids.every(isValidUuid) ||
      digest(data.ids) !== data.sha256) throw new Error('Invalid recovery upload holds.');
  return new Set(data.ids.map(id => id.toLowerCase()));
}

// Publish before the log rename. If a later step fails, leaving an extra
// hold is safer than letting an interrupted recovery trigger an upload.
function holdRecovered(root, file, additions) {
  const held = readHolds(root, file);
  for (const q of additions) {
    if (!isValidUuid(q.APP_POTACAT_UUID)) throw new Error('Cannot hold a contact without a valid UUID.');
    for (const id of identities(q)) held.add(id);
  }
  const ids = [...held];
  const name = filename(root, file);
  const tmp = name + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify({ schema: 1, ids, sha256: digest(ids) }),
      { flag: 'wx', flush: true, mode: 0o600 });
    fs.renameSync(tmp, name);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* no complete stage */ }
    throw err;
  }
}

function automaticRecords(root, file, records) {
  const held = readHolds(root, file);
  if (!held.size) return records;
  return records.filter(q => !identities(q).some(id => held.has(id)));
}

module.exports = { holdRecovered, automaticRecords };
