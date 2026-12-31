'use strict';

// A bounded local history of verified completions. No contact fields,
// contact IDs, paths or authority to modify the log are stored here.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { logbookBackups } = require('./logbook-backup');

const AGE = 30 * 86400000;
const LIMIT = 100;
const invalid = 'Cannot validate local recovery receipts. Check the local backup folder.';
const version = /^(automatic|manual|recovery|safety)-(\d{1,15})-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const stamp = id => Number(version.exec(id)[2]);
const filename = (root, file) => logbookBackups(root, file).dir + '.receipts.json';
const checksum = (name, rows) => createHash('sha256').update(path.basename(name)).update(JSON.stringify(rows)).digest('hex');

function valid(row) {
  return row && Object.keys(row).length === 6 &&
    typeof row.source === 'string' && version.test(row.source) &&
    typeof row.safety === 'string' && version.test(row.safety) && row.safety.startsWith('safety-') &&
    row.source !== row.safety && typeof row.hash === 'string' && /^[a-f0-9]{64}$/.test(row.hash) &&
    Number.isSafeInteger(row.completed) && row.completed > 0 && row.completed <= 8640000000000000 &&
    Number.isSafeInteger(row.before) && row.before >= 0 &&
    (row.filled !== undefined
      ? row.before > 0 && Number.isSafeInteger(row.filled) && row.filled >= 1 && row.filled <= 4
      : Number.isSafeInteger(row.added) && row.added > 0 && Number.isSafeInteger(row.before + row.added));
}

function read(name) {
  const stat = fs.lstatSync(name, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile() || stat.size > 65536) throw new Error(invalid);
  let data;
  try { data = JSON.parse(fs.readFileSync(name, 'utf8')); } catch { throw new Error(invalid); }
  const rows = data?.rows;
  if (data?.schema !== 1 || !Array.isArray(rows) || rows.length > LIMIT || !rows.every(valid) ||
      new Set(rows.map(row => row.safety)).size !== rows.length || checksum(name, rows) !== data.sha256) {
    throw new Error(invalid);
  }
  return rows;
}

function save(name, rows) {
  if (!rows.length) return fs.unlinkSync(name);
  const tmp = name + '.' + randomUUID() + '.tmp';
  const data = { schema: 1, rows, sha256: checksum(name, rows) };
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { flag: 'wx', flush: true, mode: 0o600 });
    fs.renameSync(tmp, name);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* no stage */ }
    throw err;
  }
}

function record(root, file, receipt, now = Date.now()) {
  const name = filename(root, file);
  const row = { ...receipt, completed: now };
  if (!valid(row)) throw new Error(invalid);
  const rows = read(name).filter(r => r.completed > now - AGE && r.safety !== row.safety);
  save(name, [row, ...rows].slice(0, LIMIT));
}

function recent(root, file, now) {
  const name = filename(root, file);
  const rows = read(name);
  const kept = rows.filter(row => row.completed > now - AGE);
  if (kept.length !== rows.length) save(name, kept);
  return kept;
}

function list(root, file, now = Date.now()) {
  return recent(root, file, now).map(({ completed, source, safety, before, added, filled }) =>
    ({ completed, source, safety, sourceTime: stamp(source), safetyTime: stamp(safety), before, ...(filled ? { filled } : { added }) }));
}

// Compare raw bytes on demand. An ordinary later QSO changes the digest.
async function matches(root, file, id) {
  const row = recent(root, file, Date.now()).find(r => r.safety === id);
  if (!row) throw new Error('Receipt unavailable. Reopen Backup & Recovery.');
  const stat = () => fs.promises.lstat(file, { bigint: true });
  const before = await stat();
  if (!before.isFile()) throw new Error('Expected a regular ADIF logbook.');
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  const after = await stat();
  if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(key => before[key] !== after[key])) {
    throw new Error('The log changed during verification. Check again.');
  }
  return hash.digest('hex') === row.hash;
}

module.exports = { record, list, matches };
