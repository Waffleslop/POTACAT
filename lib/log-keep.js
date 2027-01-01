'use strict';
// The meeting point of the log's writers (main thread) and the log backup's
// reader (lib/log-backup-worker.js). Two jobs, both cheap for the writer:
//
// 1. The reader gives way. On Windows a rename over a file that is open for
//    reading is refused, so a rewrite of the log (an edit, a delete, a Cloud
//    merge) would stop for its retries and then write over the log in place.
//    The writer says it is waiting; the reader closes the log between two
//    small reads and tries again later.
// 2. The log as it was before a change. A second name (hard link) for the file
//    is made next to it; the rewrite then puts a new file under the log's
//    name and the old one stays whole under the other name until the worker
//    has compressed it. No bytes are copied, so nobody waits for it. A drive
//    without hard links gives no such copy, and the change goes ahead.
//    When the log has to be written over in place (another program holds it),
//    the other name would show the changed log: it is moved first to the copy
//    that write makes anyway (beforeInPlace).
//
// Nothing here may stop a write: every failure is swallowed. Saving a contact
// is an append and never comes through here.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const WAITING = 0; // writers waiting to replace the log
const OPEN = 1; // 1 while the reader has a log open
const IN_PLACE = 2; // how often a log was written over in place
const gate = new Int32Array(new SharedArrayBuffer(12));
const WAIT_MS = 200; // longest a rewrite waits for the reader to let go
const EVERY_MS = 10 * 60 * 1000; // a run of single edits or deletes gives one copy
const SHRINKS_BY = 2000; // bytes: more than one contact going always gives one

let onKept = null; // set while backups are on
const lastKept = new Map(); // log path -> performance.now() of the last copy
const noLinks = new Set(); // logs on a drive without hard links
const sharing = new Map(); // log path -> kept files that are still the live log under another name

/** Start (with what to do with a kept file) or stop (null) keeping the log before changes. */
function setKeeper(fn) { onKept = typeof fn === 'function' ? fn : null; }

const KEPT_RE = /^(.+)\.before-change-(\d{13})-[0-9a-f]{8}\.potacat-part$/;
/** Files left beside this log by a POTACAT that closed before its backup was made. */
function leftBeside(logPath, names) {
  const base = path.basename(logPath);
  return names.filter((n) => { const m = KEPT_RE.exec(n); return !!m && m[1] === base; })
    .map((n) => path.join(path.dirname(logPath), n));
}

function link(logPath, st) {
  if (!st.size || noLinks.has(logPath)) return null;
  const file = `${logPath}.before-change-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.potacat-part`;
  try { fs.linkSync(logPath, file); } catch { noLinks.add(logPath); return null; }
  const kept = { logPath, file, bytes: st.size, mtimeMs: st.mtimeMs, ino: inoOf(file), inPlace: Atomics.load(gate, IN_PLACE), own: false };
  sharing.set(path.resolve(logPath), [...(sharing.get(path.resolve(logPath)) || []).filter((k) => fs.existsSync(k.file)), kept]);
  return kept;
}
const inoOf = (file) => String(fs.statSync(file, { bigint: true }).ino);

/**
 * The log is about to be written over in place; `bak` is a whole copy of it as
 * it is now. The other names move to that copy: contacts were only added since
 * they were made, so their part of it is the same. One that cannot be moved is
 * known by the count: its file is still the one the log was (isWhole).
 */
function beforeInPlace(logPath, bak) {
  const moved = [];
  for (const kept of sharing.get(path.resolve(logPath)) || []) {
    try {
      fs.unlinkSync(kept.file);
      fs.linkSync(bak, kept.file);
      kept.ino = inoOf(kept.file);
      kept.own = true;
      moved.push(kept);
    } catch { /* done with already, or held open: then it is not whole */ }
  }
  sharing.delete(path.resolve(logPath));
  const count = Atomics.add(gate, IN_PLACE, 1) + 1;
  for (const kept of moved) kept.inPlace = count;
}

/** After reading a kept file (`ino`: of the file that was read): was it never written over? */
function isWhole(kept, ino, theGate) {
  return kept.inPlace === undefined || Atomics.load(theGate, IN_PLACE) === kept.inPlace || String(ino) !== kept.ino;
}

function hand(kept) {
  lastKept.set(kept.logPath, performance.now());
  try { onKept(kept); } catch { /* the backup's trouble, never the writer's */ }
}

/**
 * Around one replacement of the log. Call the returned function with the way
 * it went ('renamed...', 'copied'), or null when it failed.
 * @param {number} newLength - length of the new content, about
 */
function beforeRewrite(logPath, newLength) {
  Atomics.add(gate, WAITING, 1);
  const until = performance.now() + WAIT_MS;
  while (Atomics.load(gate, OPEN) === 1) {
    const left = until - performance.now();
    if (left <= 0) break;
    Atomics.wait(gate, OPEN, 1, left);
  }
  let kept = null;
  if (onKept) {
    try {
      const st = fs.statSync(logPath);
      const last = lastKept.get(logPath);
      if (st.size - newLength > SHRINKS_BY || last === undefined || performance.now() - last > EVERY_MS) kept = link(logPath, st);
    } catch { /* no log yet */ }
  }
  return (how) => {
    Atomics.sub(gate, WAITING, 1);
    Atomics.notify(gate, WAITING);
    const renamed = /^renamed/.test(String(how));
    if (renamed) sharing.delete(path.resolve(logPath)); // the log is another file now
    if (!kept) return;
    // Not changed at all, or written in place without a copy of its own: no copy from before.
    if ((renamed || (how && kept.own)) && onKept) hand(kept);
    else { try { fs.unlinkSync(kept.file); } catch { /* swept later */ } }
  };
}

/** Before an import adds many contacts: the log up to here. */
function beforeImport(logPath) {
  if (!onKept) return;
  try {
    const kept = link(logPath, fs.statSync(logPath));
    if (kept) hand(kept);
  } catch { /* no log yet */ }
}

/** The reader stopped for good: no writer waits for it. */
function readerGone() { Atomics.store(gate, OPEN, 0); Atomics.notify(gate, OPEN); }

module.exports = { gate, WAITING, OPEN, IN_PLACE, setKeeper, beforeRewrite, beforeInPlace, isWhole, beforeImport, leftBeside, readerGone };
