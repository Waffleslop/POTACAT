'use strict';

const fs = require('node:fs');
const { logbookBackups } = require('./logbook-backup');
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
  if (stat.size > 4096) return true;
  const text = await fs.promises.readFile(file, 'utf8');
  return !!text.split(/<eoh>/i).pop().trim();
}

function startBackups({ root, getLogPath, report, policy = DEFAULTS, storeFor = logbookBackups,
  timers = globalThis, quitMs = 3000 }) {
  let queue = Promise.resolve();
  let current;
  let closing;
  let settled = false;
  const nextCleanup = new Map();
  const additional = new Set();
  const staged = new Set();

  function warn(action, err) {
    try { report(action, err); } catch (failure) { console.warn('[Logbook backup]', failure.message); }
  }

  function enqueue(action, work) {
    queue = queue.then(work).catch(err => warn(action, err));
    return queue;
  }

  function checkpoint(file, reason) {
    if (!file || isSqliteFile(file)) return;
    try {
      const store = storeFor(root, file);
      const name = store.stageRecovery(reason);
      if (!name) return;
      staged.add(name);
      enqueue(reason, async () => {
        try { await store.finishRecovery(name); } finally { staged.delete(name); }
      });
    } catch (err) {
      warn(reason, err);
      // The caller is a bulk operation, never the ordinary contact writer.
      throw new Error('Logbook change cancelled. Could not save a recovery copy. ' + err.message);
    }
  }

  function snapshot(file, reason, cleanup) {
    if (!file || isSqliteFile(file)) return;
    enqueue(reason, async () => {
      const store = storeFor(root, file);
      if (cleanup) {
        for (const name of await store.pending()) {
          if (staged.has(name)) continue;
          try { await store.finishRecovery(name); } catch (err) { warn('recovery', err); }
        }
      }
      if (await hasData(file)) await store.create({ reason });
      if (cleanup) await store.rotate(policy);
    });
  }

  function tick(reason = 'scheduled') {
    if (closing) return queue;
    const file = getLogPath();
    if (file !== current) {
      snapshot(current, 'switch', false);
      current = file;
    }
    for (const log of new Set([file, ...additional])) {
      const cleanup = Date.now() >= (nextCleanup.get(log) || 0);
      if (cleanup) nextCleanup.set(log, Date.now() + DAY);
      snapshot(log, reason, cleanup);
    }
    return queue;
  }

  tick('startup');
  const timer = timers.setInterval(tick, policy.intervalMinutes * 60000);
  timer.unref?.();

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

  return { checkpoint, tick, shutdown, holdQuit, track: file => additional.add(file), idle: () => queue };
}

module.exports = { startBackups };
