'use strict';
// JTCAT: the QSO that our RR73 / RRR / 73 logs (#807) is saved only after
// that transmission's audio has been handed to its route (#1218).
//
// The log rule is unchanged: a QSO is logged as our RR73 starts going out.
// What changed is the order inside the tx-start dispatch. The save used to
// run before PTT and before the audio left; on a sound-card route the audio
// goes to the main window on a 200 ms timer, and a save that kept the main
// process busy for seconds made that timer fire seconds late, so the RR73
// started about 3.5 s into the slot and the other station missed it.
//
// createTxLogGate: the tx-start dispatch holds each log job here, and every
// audio route releases the gate once its audio has been handed on. A
// fallback timer releases it anyway, so a route that never calls release
// (a refused slot, a fallback path) can never lose a log.
//
// measureMainStall: runs one save and reports the longest time the main
// process was blocked while it ran, from a ticking interval whose late
// ticks are the stall. The caller writes a session-log line above a limit.

function createTxLogGate(opts) {
  const o = opts || {};
  const setT = o.setTimeout || setTimeout;
  const clearT = o.clearTimeout || clearTimeout;
  const defer = o.defer || ((fn) => setT(fn, 0));
  const fallbackMs = o.fallbackMs == null ? 1000 : o.fallbackMs;
  const onError = o.onError || (() => {});
  let jobs = [];
  let fallback = null;

  function run(batch) {
    for (const job of batch) {
      try {
        const p = job();
        if (p && typeof p.catch === 'function') p.catch(onError);
      } catch (e) { onError(e); }
    }
  }

  return {
    // Hold one log job until the audio is on its way.
    hold(job) {
      if (typeof job !== 'function') return;
      jobs.push(job);
      if (!fallback) fallback = setT(() => { fallback = null; this.release('fallback'); }, fallbackMs);
    },
    // The audio has been handed to its route: run the held jobs on the next
    // turn of the event loop, so the hand-off itself (an IPC send, the first
    // packets) leaves before any save work starts.
    release(_reason) {
      if (fallback) { clearT(fallback); fallback = null; }
      if (!jobs.length) return 0;
      const batch = jobs;
      jobs = [];
      defer(() => run(batch));
      return batch.length;
    },
    pending() { return jobs.length; },
  };
}

// run() may return a promise. Resolves { result, error, totalMs, worstStallMs }.
// worstStallMs is the longest gap past one tick between interval ticks (or
// between the last tick and the end), so synchronous work inside run() and
// in any later step of it is counted.
function measureMainStall(run, opts) {
  const o = opts || {};
  const now = o.now || Date.now;
  const setI = o.setInterval || setInterval;
  const clearI = o.clearInterval || clearInterval;
  const tickMs = o.tickMs || 50;
  const t0 = now();
  let last = t0;
  let worst = 0;
  const iv = setI(() => {
    const t = now();
    worst = Math.max(worst, t - last - tickMs);
    last = t;
  }, tickMs);
  const finish = (result, error) => {
    const t = now();
    worst = Math.max(worst, t - last - tickMs);
    clearI(iv);
    return { result, error, totalMs: t - t0, worstStallMs: Math.max(0, worst) };
  };
  let p;
  try { p = run(); } catch (e) { return Promise.resolve(finish(undefined, e)); }
  return Promise.resolve(p).then((r) => finish(r, null), (e) => finish(undefined, e));
}

const STALL_LOG_MS = 250;

function stallLogLine(call, m) {
  if (!m || !(m.worstStallMs > STALL_LOG_MS)) return null;
  return `[JTCAT] Logging ${call || 'the QSO'} blocked the main process for ${Math.round(m.worstStallMs)} ms ` +
    `(the save took ${Math.round(m.totalMs)} ms). A block this long delays transmit audio and PTT; please send this session log (#1218).`;
}

module.exports = { createTxLogGate, measureMainStall, stallLogLine, STALL_LOG_MS };
