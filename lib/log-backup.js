'use strict';
// Backups of the QSO log (#1541, after deadeye007's pull request): the rules
// and the file work. Runs in lib/log-backup-worker.js, never on the main
// thread. main/log-backups.js decides when.
//
// A backup is one file, the log's exact bytes compressed, that Import Log can
// read: "<log name> 2026-12-31 14-05-09 UTC 1234 contacts.adi.gz", or "... 1234
// contacts before a change.adi.gz". Each log on each computer has a folder of its own inside the
// backup folder. Only files with exactly these names, in that folder, are ever
// removed; a copy the operator renames is theirs.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { WAITING, OPEN, leftBeside, isWhole } = require('./log-keep');

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const LIMITS = Object.freeze({
  maxBytes: 500 * 1000 * 1000, // of all copies of one log together
  days: 30,
  changeDays: 7, // every copy from before a change stays this long, then one a day
  atLeast: 10, // copies age alone never removes: a wrong clock must not empty the folder
  leaveFree: 200 * 1000 * 1000, // left on the drive for the log itself
});
const CHUNK = 256 * 1024;
const STATE = 'last-backup.json';

const baseName = (logPath) => path.basename(logPath).replace(/\.[^.]*$/, '') || 'log';

/** The folder of one log's copies. Two computers sharing a backup drive never share one. */
function folderFor(root, logPath, host = os.hostname()) {
  const full = path.resolve(logPath);
  const id = crypto.createHash('sha256').update(host + '\n' + (process.platform === 'win32' ? full.toLowerCase() : full)).digest('hex').slice(0, 8);
  return path.join(root, `${baseName(logPath)} ${id}`);
}

const pad = (n) => String(n).padStart(2, '0');
function copyName(logPath, when, contacts, beforeChange) {
  const d = new Date(when);
  return `${baseName(logPath)} ${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}-${pad(d.getUTCMinutes())}-${pad(d.getUTCSeconds())} UTC ${contacts} contact${contacts === 1 ? '' : 's'}${beforeChange ? ' before a change' : ''}.adi.gz`;
}
const NAME_RE = /^(.+) (\d{4})-(\d\d)-(\d\d) (\d\d)-(\d\d)-(\d\d) UTC (\d+) contacts?( before a change)?\.adi\.gz(\.part)?$/;
/** One of our own file names for this log, or null. */
function parseName(logPath, name) {
  const m = NAME_RE.exec(name);
  if (!m || m[1] !== baseName(logPath)) return null;
  const when = Date.UTC(+m[2], +m[3] - 1, +m[4], +m[5], +m[6], +m[7]);
  if (copyName(logPath, when, +m[8], !!m[9]) + (m[10] || '') !== name) return null; // 2026-13-45
  return { name, when, contacts: +m[8], beforeChange: !!m[9], part: !!m[10] };
}

/** This log's copies, newest first. Plain files only. */
function listCopies(dir, logPath, { parts = false } = {}) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const c = parseName(logPath, name);
    if (!c || c.part !== parts) continue;
    const st = fs.lstatSync(path.join(dir, name));
    if (st.isFile()) out.push({ ...c, bytes: st.size, mtimeMs: st.mtimeMs });
  }
  return out.sort((a, b) => b.when - a.when);
}

/**
 * Which copies to remove. Two kinds, each with its own rule, so that neither
 * pushes the other out:
 * - The hourly ones. For a day the largest of each hour stays, after that the
 *   largest of each UTC day: a log grows, so that is the latest one, unless
 *   contacts were lost, and then it is the one that still has them.
 * - Those from before a change. All stay for `changeDays`: each is what undoes
 *   one change. After that the largest of each day.
 * Older than `days`: gone, once there are `atLeast` newer ones. Over the limit,
 * both kinds counting: the oldest go first. Always kept: the newest copy, the
 * one just made, and the one with the most contacts (the newest of equals), so
 * a damaged log cannot push out the last good one.
 */
function planRemoval(copies, now, { maxBytes, days, changeDays, atLeast } = LIMITS, justMade = '') {
  const sorted = [...copies].sort((a, b) => b.when - a.when);
  const most = sorted.reduce((m, c) => (!m || c.contacts > m.contacts ? c : m), null);
  const safe = new Set([sorted[0] && sorted[0].name, most && most.name, justMade]);
  const slotOf = (c) => {
    const day = `${c.beforeChange ? 'c' : ''}d${Math.floor(c.when / DAY)}`;
    if (c.beforeChange) return now - c.when < changeDays * DAY ? c.name : day;
    return now - c.when < DAY ? `h${Math.floor(c.when / HOUR)}` : day;
  };
  const best = new Map();
  for (const c of sorted) {
    const have = best.get(slotOf(c));
    if (!have || c.bytes > have.bytes) best.set(slotOf(c), c);
  }
  const remove = [];
  let kept = 0;
  let total = sorted.reduce((sum, c) => sum + (safe.has(c.name) ? c.bytes : 0), 0);
  let full = false;
  for (const c of sorted) {
    if (safe.has(c.name)) { kept++; continue; }
    const wanted = best.get(slotOf(c)) === c && (now - c.when < days * DAY || kept < atLeast);
    if (wanted && total + c.bytes > maxBytes) full = true; // nothing older fits either
    if (!wanted || full) { remove.push(c); continue; }
    kept++;
    total += c.bytes;
  }
  return remove;
}

function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

/** Read the first `size` bytes, letting go of the file the moment a writer waits. Null: gave way. */
function readOnce(file, size, gate) {
  if (Atomics.load(gate, WAITING) > 0) return null;
  Atomics.store(gate, OPEN, 1);
  let fd;
  try {
    if (Atomics.load(gate, WAITING) > 0) return null;
    fd = fs.openSync(file, 'r');
    const before = fs.fstatSync(fd);
    const want = size === undefined ? before.size : size;
    const buf = Buffer.allocUnsafe(want);
    let at = 0;
    while (at < want) {
      if (Atomics.load(gate, WAITING) > 0) return null;
      const n = fs.readSync(fd, buf, at, Math.min(CHUNK, want - at), at);
      if (!n) return null; // shorter than it was
      at += n;
    }
    const after = fs.fstatSync(fd);
    return { buf, mtimeMs: before.mtimeMs, ino: fs.fstatSync(fd, { bigint: true }).ino, still: after.size === before.size && after.mtimeMs === before.mtimeMs };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    Atomics.store(gate, OPEN, 0);
    Atomics.notify(gate, OPEN);
  }
}

/**
 * The log's bytes at one moment. A contact saved during the read only adds to
 * the end, so the part already read is a whole log: it is read once more, and
 * the same bytes twice means nothing else touched it. Null: too busy.
 */
function readSteady(file, size, gate, { tries = 20, pauseMs = 500 } = {}) {
  for (let i = 0; i < tries; i++) {
    if (i) sleep(pauseMs);
    const first = readOnce(file, size, gate);
    if (!first) continue;
    if (first.still) return first;
    const again = readOnce(file, first.buf.length, gate);
    if (again && again.buf.equals(first.buf)) return first;
  }
  return null;
}

function countContacts(buf) {
  let n = 0;
  for (let at = buf.indexOf('<'); at !== -1; at = buf.indexOf('<', at + 1)) {
    if (buf[at + 4] === 0x3e && buf.toString('latin1', at + 1, at + 4).toLowerCase() === 'eor') n++;
  }
  return n;
}

function readState(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, STATE), 'utf8')) || {}; } catch { return {}; }
}
function isFolder(dir) { try { return fs.statSync(dir).isDirectory(); } catch { return false; } }

function drop(dir, copies) {
  for (const c of copies) { try { fs.unlinkSync(path.join(dir, c.name)); } catch { /* next time */ } }
}
/** Thin out the copies, and clear what a POTACAT that closed in the middle of a backup left. */
function tidy(dir, logPath, now, limits, justMade) {
  if (!isFolder(dir)) return;
  drop(dir, planRemoval(listCopies(dir, logPath), now, limits, justMade));
  drop(dir, listCopies(dir, logPath, { parts: true }).filter((c) => Math.abs(now - c.mtimeMs) > HOUR));
}

function noRoom(message) { const e = /** @type {NodeJS.ErrnoException} */ (new Error(message)); e.code = 'ENOSPC'; return e; }

/** Write one copy into `root`, read it back, and only then give it its name. */
function writeCopy(root, job, read, sha, limits) {
  const { logPath, now } = job;
  const dir = folderFor(root, logPath);
  const gz = zlib.gzipSync(read.buf);
  const contacts = countContacts(read.buf);
  fs.mkdirSync(dir, { recursive: true });
  let free = Infinity;
  try { const s = fs.statfsSync(dir); free = s.bavail * s.bsize; } catch { /* unknown */ }
  if (free - gz.length < limits.leaveFree) throw noRoom('The drive is almost full');
  let when = now;
  while (fs.existsSync(path.join(dir, copyName(logPath, when, contacts, !!job.kept)))) when += 1000;
  const name = copyName(logPath, when, contacts, !!job.kept);
  const part = path.join(dir, name + '.part');
  try {
    fs.writeFileSync(part, gz, { flush: true });
    if (!zlib.gunzipSync(fs.readFileSync(part)).equals(read.buf)) throw new Error('The copy did not read back the same');
    fs.renameSync(part, path.join(dir, name));
  } catch (err) {
    try { fs.unlinkSync(part); } catch { /* swept later */ }
    throw err;
  }
  const state = { log: path.resolve(logPath), name, when, contacts, size: read.buf.length, mtimeMs: read.mtimeMs, sha };
  fs.writeFileSync(path.join(dir, STATE), JSON.stringify(state));
  tidy(dir, logPath, now, limits, name);
  return { result: 'saved', dir, name, when, contacts };
}

/**
 * The last copy, when it holds exactly this content. An hourly copy does not
 * stand in for one from before a change: it is thinned out sooner.
 */
function sameAsLast(dir, job, test) {
  const s = readState(dir);
  if (!s.name || !test(s)) return null;
  const c = parseName(job.logPath, s.name);
  if (!c || (job.kept && !c.beforeChange)) return null;
  return fs.existsSync(path.join(dir, s.name)) ? { result: 'unchanged', dir, name: s.name, when: s.when, contacts: s.contacts } : null;
}

/**
 * One backup.
 * @param {{ logPath: string, standard: string, chosen?: string, now: number,
 *   kept?: { file: string, bytes: number, mtimeMs: number, ino?: string, inPlace?: number } }} job
 *   `chosen` is the operator's folder; while it is not there (a drive that is
 *   unplugged) or cannot be written, the copy goes to `standard`.
 * @returns {{ result: 'saved'|'unchanged'|'nothing'|'busy'|'gone'|'failed', dir?: string,
 *   name?: string, when?: number, contacts?: number, missing?: boolean, error?: string, code?: string }}
 */
function backUp(job, gate, limits = LIMITS, pace = {}) {
  const { logPath, standard, chosen, kept, now } = job;
  const file = kept ? kept.file : logPath;
  let st;
  try { st = fs.statSync(file); } catch { return { result: 'nothing' }; }
  if (!st.isFile() || !st.size) return { result: 'nothing' };
  if (kept && st.size < kept.bytes) return { result: 'gone' }; // written over in place, and shorter now
  const here = !!chosen && isFolder(chosen);
  const roots = here ? [chosen, standard] : [standard];
  const missing = !!chosen && !here;
  const stamp = kept ? { size: kept.bytes, mtimeMs: kept.mtimeMs } : { size: st.size, mtimeMs: st.mtimeMs };
  for (const root of new Set([chosen, standard])) {
    if (root) { try { tidy(folderFor(root, logPath), logPath, now, limits, ''); } catch { /* not there */ } }
  }
  const same = sameAsLast(folderFor(roots[0], logPath), job, (s) => s.size === stamp.size && s.mtimeMs === stamp.mtimeMs);
  if (same) return { ...same, missing };
  let read = null;
  for (let i = 0; i < 2; i++) {
    read = readSteady(file, kept ? kept.bytes : undefined, gate, pace);
    // The log was written over in place, and this was still its file: not the
    // log from before. The name may have moved to a whole copy since: look again.
    if (!read || !kept || isWhole(kept, read.ino, gate)) break;
    if (i) return { result: 'gone', missing };
  }
  if (!read) return { result: 'busy', missing };
  if (kept) read.mtimeMs = kept.mtimeMs;
  if (!countContacts(read.buf)) return { result: 'nothing' }; // an empty log, or not ADIF
  const sha = crypto.createHash('sha256').update(read.buf).digest('hex');
  let failure;
  for (const root of roots) {
    try {
      return { ...(sameAsLast(folderFor(root, logPath), job, (s) => s.sha === sha) || writeCopy(root, job, read, sha, limits)), missing: missing || (here && root !== chosen) };
    } catch (err) { failure = err; }
  }
  return { result: 'failed', missing, error: failure.message, code: failure.code };
}

/** Everything due for one log: the log before a change, what an earlier run left, or the log now. */
function runJob(job, gate) {
  if (!job.kept) {
    let names = [];
    try { names = fs.readdirSync(path.dirname(job.logPath)); } catch { /* the drive is away */ }
    for (const file of leftBeside(job.logPath, names)) {
      if ((job.waiting || []).includes(file)) continue;
      try {
        const st = fs.lstatSync(file);
        const [mine, live] = [file, job.logPath].map((f) => fs.statSync(f, { bigint: true }));
        if (mine.ino === live.ino) fs.unlinkSync(file); // the log itself: nothing from before
        else if (st.isFile()) runJob({ ...job, kept: { file, bytes: st.size, mtimeMs: st.mtimeMs } }, gate);
      } catch { /* gone */ }
    }
    return backUp(job, gate);
  }
  try { return backUp(job, gate); } finally {
    try { fs.unlinkSync(job.kept.file); } catch { /* next start */ }
  }
}

module.exports = { LIMITS, STATE, folderFor, copyName, parseName, listCopies, planRemoval, readSteady, countContacts, backUp, runJob };
