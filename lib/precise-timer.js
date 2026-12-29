'use strict';
// Timers for Morse elements: fire within about a millisecond of the time asked for.
//
// Why: setTimeout in Node and in Electron's main process is only as fine as
// the timer Windows gives the process, which can be 15.6 ms. Measured on
// Windows 11 (2026-12-29): setTimeout(5) took 15 ms, and a 20 WPM dot (60 ms)
// from lib/keyer.js came out as long as 76 ms. Uneven dots and spaces are what
// the other operator hears.
//
// How: sleep with setTimeout until one Windows tick before the time, then
// watch the clock with setImmediate for the rest. setImmediate lets I/O and
// other timers run between looks, so nothing else in the app waits.
//
// ONE queue, fired in order of time (then of asking). With a separate wait per
// timer, a stall of the main process could fire a key-up before the key-down
// it belongs to and leave the radio keyed.
//
// For key edges only. Safety timers and polls stay on setTimeout: they do not
// need this, and must not depend on it.

const { performance } = require('perf_hooks');

/** How late setTimeout may run, ms: sleep only until this long before the time. */
const COARSE_TICK_MS = process.platform === 'win32' ? 17 : 2;

function createPreciseTimers(o = {}) {
  const now = o.now || (() => performance.now());
  const sleep = o.setTimeout || ((fn, ms) => setTimeout(fn, ms));
  const unsleep = o.clearTimeout || ((h) => clearTimeout(h));
  const soon = o.setImmediate || ((fn) => setImmediate(fn));
  const unsoon = o.clearImmediate || ((h) => clearImmediate(h));
  const tickMs = o.coarseTickMs != null ? o.coarseTickMs : COARSE_TICK_MS;

  const queue = []; // { due, fn }, soonest first; equal times in the order asked
  let sleeping = null;
  let watching = null;

  function disarm() {
    if (sleeping !== null) { unsleep(sleeping); sleeping = null; }
    if (watching !== null) { unsoon(watching); watching = null; }
  }

  function arm() {
    disarm();
    if (!queue.length) return;
    const wait = queue[0].due - now();
    if (wait > tickMs) sleeping = sleep(() => { sleeping = null; run(); }, Math.max(1, Math.floor(wait - tickMs)));
    else watching = soon(() => { watching = null; run(); });
  }

  function run() {
    try {
      while (queue.length && queue[0].due <= now()) queue.shift().fn();
    } finally {
      arm(); // also after a callback threw: the key-ups behind it still go out
    }
  }

  function set(fn, ms) {
    const wait = Number(ms);
    const entry = { due: now() + (wait > 0 ? wait : 0), fn };
    let i = queue.length;
    while (i > 0 && queue[i - 1].due > entry.due) i--;
    queue.splice(i, 0, entry);
    if (i === 0) arm();
    return entry;
  }

  function clear(entry) {
    const i = queue.indexOf(entry);
    if (i < 0) return;
    queue.splice(i, 1);
    if (i === 0) arm();
  }

  return { set, clear, get pending() { return queue.length; } };
}

const shared = createPreciseTimers();

module.exports = {
  /** Like setTimeout, on time. Cancel with clearPreciseTimeout, not clearTimeout. */
  setPreciseTimeout: shared.set,
  clearPreciseTimeout: shared.clear,
  createPreciseTimers,
  COARSE_TICK_MS,
};
