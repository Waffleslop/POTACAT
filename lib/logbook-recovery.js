'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { logbookBackups } = require('./logbook-backup');
const { mutateLog, readLog, uuidOf } = require('./qso-log');
const { identities, hasMergeHistory } = require('./logbook-recovery-plan');
const Receipts = require('./logbook-receipts');
const { holdRecovered } = require('./logbook-upload-holds');

const sha = data => createHash('sha256').update(data).digest('hex');
const stale = () => new Error('The logbook or backup changed. Compare again.');
const blocked = 'An interrupted recovery needs review in Backup & Recovery.';
const checksum = /^[0-9a-f]{64}$/;

// This is a local intent record, independent of the removable backup drive.
// It contains no contact data and never supplies a path to write or restore.
function journal(root, file) {
  return logbookBackups(root, file).dir + '.recovery.json';
}

function syncDirectory(dir) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function readIntent(root, file) {
  const name = journal(root, file);
  const stat = fs.lstatSync(name, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > 16384) throw new Error(blocked);
  const v = JSON.parse(fs.readFileSync(name, 'utf8'));
  if (v.schema !== 1 || !/^safety-\d+-[a-f0-9-]{36}$/.test(v.safety) ||
      ![v.before, v.after].every(h => typeof h === 'string' && checksum.test(h)) ||
      !/^[a-f0-9-]{36}$/.test(v.token) || !/^\.recovery-[a-f0-9-]{36}\.tmp$/.test(v.suffix)) {
    throw new Error(blocked);
  }
  return v;
}

function assertClear(root, file) {
  if (readIntent(root, file)) throw new Error(blocked);
}

async function interruption(root, file) {
  let v;
  try { v = readIntent(root, file); }
  catch (err) {
    if (err.code === 'ENOTDIR') return null;
    return { message: 'Cannot read the local recovery record. Keep all copies and check the backup folder.' };
  }
  if (!v) return null;
  let state = 'unavailable';
  try {
    const hash = createHash('sha256');
    if ((await fs.promises.lstat(file)).isFile()) {
      for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
      const digest = hash.digest('hex');
      state = digest === v.before ? 'before' : digest === v.after ? 'after' : 'different';
    }
  } catch { /* the active drive may be offline */ }
  const detail = {
    before: 'The log matches the protected copy from before recovery.',
    after: 'The log matches the intended result. Other steps may be incomplete.',
    different: 'The log differs from both snapshots. It may contain newer contacts.',
    unavailable: 'The active log is unavailable.',
  }[state];
  return { token: v.token, safety: v.safety, state, message: 'Recovery was interrupted. ' + detail +
    ' No changes were replayed. Review the protected copy before dismissing this notice.' };
}

async function acknowledge(root, file, store, expected, check) {
  const v = readIntent(root, file);
  if (!v || !expected || v.token !== expected.token) throw new Error(blocked);
  const version = await store.verify(v.safety);
  if (version.sha256 !== v.before) throw new Error('The protected copy does not match the recovery record.');
  const current = await interruption(root, file);
  if (current?.token !== v.token || current.state !== expected.state || current.state === 'unavailable') {
    throw new Error('Check the active logbook and review recovery again.');
  }
  check();
  // Only remove a complete stage matching this transaction. Leave unexpected
  // files untouched for manual inspection.
  const tmp = file + v.suffix;
  const stat = fs.lstatSync(tmp, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile() || sha(fs.readFileSync(tmp)) !== v.after) throw new Error('Inspect the incomplete recovery file: ' + tmp);
    fs.unlinkSync(tmp);
  }
  fs.unlinkSync(journal(root, file));
  syncDirectory(root);
}

function liveHash(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Recovery requires a regular, unshared ADIF file.');
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, count));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

// Internal only. A later recovery command must supply its own synchronous
// eligibility check, mutation and change sink. Never accept these from IPC.
async function transact({ root, store, baseline, guard, mutate, sink, edit }) {
  const { file, dir, id, backupHash, liveHash: before, contacts } = baseline;
  function check() {
    if (guard() !== true) throw new Error('Recovery is no longer allowed. Compare again.');
  }
  check();
  assertClear(root, file);
  if (dir !== store.dir || typeof sink !== 'function' || (!edit && typeof mutate !== 'function')) throw stale();
  const source = await store.verify(id);
  if (source.source !== path.resolve(file) || source.sha256 !== backupHash || liveHash(file) !== before) throw stale();
  check();
  const { version } = await store.create({ kind: 'safety', reason: 'pre-recovery' });
  const safety = await store.verify(version.id);
  if (safety.sha256 !== before || safety.contacts !== contacts) throw stale();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  syncDirectory(path.join(dir, safety.id));
  syncDirectory(dir);
  check();
  if (liveHash(file) !== before) throw stale();

  // From the last input check through the sink there is no event-loop yield.
  // Leave the intent on every error after prepare, even a failed sink.
  let intent, additions, previous, updated;
  const recovery = {
    contacts, edit,
    prepare(content, tmp, original, appended) {
      if (sha(original) !== before || (edit ? appended.length !== 0 : !appended.length)) throw stale();
      additions = appended;
      check();
      intent = { schema: 1, token: randomUUID(), safety: safety.id, before, after: sha(content),
        suffix: tmp.slice(file.length) };
      const name = journal(root, file);
      const fd = fs.openSync(name, 'wx', 0o600);
      try {
        try {
          fs.writeFileSync(fd, JSON.stringify(intent));
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        syncDirectory(root);
      } catch (err) {
        // We own this marker and staging has not begun. A full disk must
        // not leave a truncated intent blocking the next attempt.
        fs.unlinkSync(name);
        throw err;
      }
    },
    beforeRename(tmp) {
      if (liveHash(tmp) !== intent.after) throw stale();
      const staged = readLog(tmp);
      const parsed = createHash('sha256');
      // The edited record must match the intended result including its
      // version. Substitute its original bytes in the parsed baseline check.
      for (let i = 0; i < contacts; i++) {
        if (edit && i === edit.index) {
          if (!require('node:util').isDeepStrictEqual(staged[i], updated)) throw stale();
          parsed.update(previous);
        } else parsed.update(JSON.stringify(staged[i] ?? null));
      }
      if (staged.length !== contacts + additions.length || parsed.digest('hex') !== baseline.parsedHash ||
          additions.some((q, i) => JSON.stringify(q) !== JSON.stringify(staged[contacts + i]))) {
        throw new Error('Recovery could not preserve the ADIF fields. The active log is unchanged.');
      }
      check();
      holdRecovered(root, file, edit ? [updated] : additions);
      syncDirectory(root);
      if (liveHash(file) !== before) throw stale();
      check();
    },
  };
  const result = mutateLog(file, rows => {
    const parsed = createHash('sha256');
    const known = new Set();
    for (const row of rows) {
      parsed.update(JSON.stringify(row));
      for (const id of identities(row)) known.add(id);
    }
    if (rows.length !== contacts || parsed.digest('hex') !== baseline.parsedHash) throw stale();
    if (edit) {
      updated = rows[edit.index];
      if (!Number.isSafeInteger(edit.index) || !updated || !uuidOf(updated) ||
          rows.some(q => q !== updated && identities(q).includes(uuidOf(updated).toLowerCase()))) throw stale();
      require('./logbook-field-recovery').validate(updated, edit);
      previous = JSON.stringify(updated);
      Object.assign(updated, edit.values);
      return rows;
    }
    const next = mutate(rows);
    if (next?.then) throw new Error('Recovery changes must be synchronous.');
    if (next === false) return false;
    // Reject collisions before mutateLog could mint a replacement UUID.
    const proposed = Array.isArray(next) ? next : rows;
    for (let i = contacts; i < proposed.length; i++) {
      const id = uuidOf(proposed[i])?.toLowerCase();
      if (!id || known.has(id) || hasMergeHistory(proposed[i])) {
        throw new Error('Recovery requires distinct, unmerged contact UUIDs.');
      }
      known.add(id);
    }
    return next;
  }, { recovery, sink(changes) {
    syncDirectory(path.dirname(file));
    if (liveHash(file) !== intent.after) throw new Error(blocked);
    if (sink(changes)?.then) throw new Error('Recovery journal updates must be synchronous.');
  } });
  let receiptWarning;
  if (intent) {
    if (liveHash(file) !== intent.after) throw new Error(blocked);
    fs.unlinkSync(journal(root, file));
    syncDirectory(root);
    // Completion is final. A receipt failure must never invite a retry.
    try {
      const counts = !edit ? { added: additions.length }
        : edit.replace ? { replaced: 1 } : { filled: Object.keys(edit.values).length };
      Receipts.record(root, file, { source: id, safety: safety.id, before: contacts, ...counts, hash: intent.after });
    } catch {
      receiptWarning = 'POTACAT could not save the local receipt. Check the local backup folder.';
    }
  }
  return { result, safety, receiptWarning };
}

module.exports = { transact, interruption, acknowledge, assertClear };
