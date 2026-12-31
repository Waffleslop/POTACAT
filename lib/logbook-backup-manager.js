'use strict';

const fs = require('node:fs');
const { logbookBackups } = require('./logbook-backup');
const Receipts = require('./logbook-receipts');
const Recovery = require('./logbook-recovery');
const { DEFAULTS } = require('./logbook-retention');
const { isSqliteFile } = require('./adif');

const DAY = 86400000;

// An empty log is normal at first launch and after deleting the last QSO.
// Do not promote it over the last usable version.
async function hasData(file) {
  const stat = await fs.promises.stat(file).catch(err => {
    if (err.code !== 'ENOENT') throw err;
  });
  if (!stat || !stat.size) return false;
  if (!stat.isFile()) throw new Error('Expected an ADIF file');
  // Headers can span many chunks. Stop at the first record in a
  // headerless log, or any non-whitespace after the header. Incomplete
  // records must still reach backup verification.
  let carry = '', headerEnded = false, hasText = false;
  for await (const chunk of fs.createReadStream(file, { encoding: 'utf8' })) {
    if (headerEnded) {
      if (/\S/.test(chunk)) return true;
      continue;
    }
    const text = carry + chunk;
    const marker = /<eo([hr])>/i.exec(text);
    if (marker) {
      if (marker[1].toLowerCase() === 'r') return true;
      headerEnded = true;
      if (/\S/.test(text.slice(marker.index + marker[0].length))) return true;
    } else {
      hasText ||= /\S/.test(chunk);
      carry = text.slice(-4); // A five-character marker may straddle reads.
    }
  }
  return !headerEnded && hasText;
}

function startBackups({ root, getLogPath, report, policy = DEFAULTS, getPolicy = () => policy, storeFor = logbookBackups,
  timers = globalThis, quitMs = 3000, recoveryBlock }) {
  let queue = Promise.resolve();
  let current;
  let closing;
  let settled = false;
  let timer;
  let period;
  let lastTick;
  const nextBackup = new Map();
  const nextCleanup = new Map();
  const failures = new Map();
  const additional = new Set();

  function warn(action, err, file) {
    if (file && action !== 'interrupted recovery' && action !== 'receipt cleanup') failures.set(file, err.message);
    try { report(action, err); } catch (failure) { console.warn('[Logbook backup]', failure.message); }
  }

  // User actions share the writer queue but return errors to the caller.
  function run(work) {
    if (closing) return Promise.reject(new Error('POTACAT is closing.'));
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  }

  function enqueue(file, action, work) {
    queue = queue.then(work).catch(err => warn(action, err, file));
  }

  function recover({ comparison, eligible, mutate, sink, edit }) {
    const baseline = comparison.baseline();
    return run(() => {
      if (!baseline || baseline.file !== getLogPath()) throw new Error('Compare the active logbook again.');
      const store = storeFor(root, baseline.file);
      return Recovery.transact({ root, store, baseline, mutate, sink, edit,
        guard: () => {
          const reason = recoveryBlock?.(comparison);
          if (reason) throw new Error(reason);
          return !closing && comparison.baseline() === baseline && getLogPath() === baseline.file &&
            storeFor(root, baseline.file).dir === baseline.dir && eligible() === true;
        } });
    });
  }

  const { checkpoint, snapshot } = backupTasks({ root, storeFor, getPolicy, enqueue, warn, failures });

  function interval(file) {
    try { return getPolicy(file).intervalMinutes * 60000; }
    catch (err) { warn('preferences', err, file); return DEFAULTS.intervalMinutes * 60000; }
  }

  function schedule(reset = false) {
    // The shortest interval wakes the scheduler. Every additional operator
    // keeps their own due time, including when the active log changes.
    const delay = Math.min(...[current, ...additional].filter(Boolean).map(interval), DAY);
    if (!reset && delay === period) return;
    if (timer) timers.clearInterval(timer);
    period = delay;
    timer = timers.setInterval(tick, delay);
    timer.unref?.();
  }

  function tick(reason = 'scheduled') {
    if (closing) return queue;
    const file = getLogPath();
    const now = Date.now();
    // The interval timer still fires after the wall clock moves back.
    // Rebase all monitored logs instead of waiting for stale deadlines.
    if (now < lastTick) {
      nextBackup.clear();
      nextCleanup.clear();
    }
    lastTick = now;
    if (file !== current) {
      snapshot(current, 'switch', false);
      current = file;
    }
    for (const log of new Set([file, ...additional])) {
      if (!log || (reason === 'scheduled' && now + 1000 < nextBackup.get(log))) continue;
      const cleanup = now >= (nextCleanup.get(log) || 0);
      if (cleanup) nextCleanup.set(log, now + DAY);
      nextBackup.set(log, now + interval(log));
      snapshot(log, reason, cleanup);
    }
    if (reason !== 'shutdown') schedule();
    return queue;
  }

  function track(file) {
    if (closing || additional.has(file)) return;
    additional.add(file);
    schedule();
  }

  // Run only in the manager queue, after confirmation. An empty log can
  // start its schedule but cannot supply a replacement for expired copies.
  async function captureForSettings(file, store) {
    const { location } = getPolicy(file);
    if (location && location !== root) await fs.promises.access(location, fs.constants.W_OK);
    if (!await hasData(file)) return null;
    const result = await store.create({ reason: 'settings', comparable: true });
    failures.delete(file);
    return result.version;
  }

  function reconfigure(file, captured = false) {
    if (closing) return;
    nextBackup.set(file, Date.now() + interval(file));
    schedule(true);
    if (!captured) snapshot(file, 'settings', false);
    return queue;
  }

  tick('startup');

  // Only start this after TX release and pending log reviews. An unavailable
  // network drive must not hold up shutdown indefinitely.
  function shutdown() {
    if (closing) return closing;
    timers.clearInterval(timer);
    const final = tick('shutdown');
    closing = new Promise(resolve => {
      const timeout = timers.setTimeout(() => {
        warn('shutdown', new Error('Backup timed out. Will retry at next startup.'));
        resolve();
      }, quitMs);
      final.then(() => { timers.clearTimeout(timeout); resolve(); });
    }).then(() => { settled = true; });
    return closing;
  }

  function holdQuit(resume) {
    if (settled) return false;
    if (!closing) shutdown().then(resume);
    return true;
  }

  return { checkpoint, recover, tick, shutdown, holdQuit, track, captureForSettings, reconfigure, run, failure: file => failures.get(file), idle: () => queue };
}

module.exports = { startBackups };

function backupTasks({ root, storeFor, getPolicy, enqueue, warn, failures }) {
  const staged = new Set();
  function checkpoint(file, reason) {
    if (!file || isSqliteFile(file)) return;
    try {
      const store = storeFor(root, file);
      const name = store.stageRecovery(reason);
      if (!name) return;
      staged.add(name);
      enqueue(file, reason, async () => {
        try { await store.finishRecovery(name); } finally { staged.delete(name); }
      });
    } catch (err) {
      warn(reason, err, file);
      // The caller is a bulk operation, never the ordinary contact writer.
      throw new Error('Logbook change cancelled. Could not save a recovery copy. ' + err.message);
    }
  }

  function snapshot(file, reason, cleanup) {
    if (!file || isSqliteFile(file)) return;
    enqueue(file, reason, async () => {
      const notice = cleanup && await Recovery.interruption(root, file);
      if (notice) warn('interrupted recovery', new Error(notice.message), file);
      const store = storeFor(root, file);
      if (cleanup) {
        // Expire local metadata even when the external backup drive is offline.
        try { Receipts.list(root, file); } catch (err) {
          // The ordinary startup check already reports a blocked backup root.
          if (err.code !== 'ENOTDIR') warn('receipt cleanup', err, file);
        }
        for (const name of await store.pending()) {
          if (staged.has(name)) continue;
          try { await store.finishRecovery(name); } catch (err) { warn('recovery', err, file); }
        }
      }
      const options = getPolicy(file);
      if (options.enabled === false) return;
      // An old automatic copy cannot protect newer recovery points
      // while the active log is empty or missing.
      if (!await hasData(file)) return;
      const { version } = await store.create({ reason });
      if (cleanup) await store.rotate(options, undefined, undefined, version);
      failures.delete(file);
    });
  }

  return { checkpoint, snapshot };
}
