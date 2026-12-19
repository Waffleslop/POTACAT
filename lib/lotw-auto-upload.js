'use strict';
// Automatic LoTW upload after logging (#155). Opt-in: Settings > Logging >
// "Upload to LoTW automatically after logging", off by default.
//
// About 60 s after the last contact is logged (each new contact starts the
// wait again), main.js signs and uploads the contacts not yet marked sent to
// LoTW (LOTW_QSL_SENT=Y, stamped by lib/lotw-flags.js after TQSL succeeds).
// The same "unsent only" rule serves the Logbook's Send > Upload to LoTW.
//
// Pure logic: the timers are injected so the tests run without waiting.

/** Quiet time after the last contact before an automatic upload runs. */
const QUIET_MS = 60 * 1000;

// ---------------------------------------------------------------------------
// OPEN QUESTION FOR CASEY (#155): should the automatic upload wait until an
// activation ends? A park's grid, state or county may still change while it
// runs. This one switch decides it.
//   false (today): upload after 60 s of quiet, activation or not.
//   true: hold QSOs made at a park that is still the running activation
//         (settings.activatorParkRefs); they go up with the first automatic
//         run after the activation is ended, or with Send > Upload to LoTW.
// ---------------------------------------------------------------------------
const WAIT_FOR_ACTIVATION_END = false;

/** True when the record is already marked sent to LoTW. */
function isLotwSent(q) {
  return String((q && q.LOTW_QSL_SENT) || '').trim().toUpperCase() === 'Y';
}

/** The records not yet marked sent to LoTW, in their order. */
function unsentOnly(records) {
  return (records || []).filter((q) => q && q.CALL && !isLotwSent(q));
}

/** Every park/summit reference the record was made AT (its MY_ refs). */
function myRefs(q) {
  const out = new Set();
  for (const f of ['MY_POTA_REF', 'MY_SIG_INFO', 'MY_SOTA_REF', 'MY_WWFF_REF']) {
    for (const r of String((q && q[f]) || '').split(',')) {
      const t = r.trim().toUpperCase();
      if (t) out.add(t);
    }
  }
  return out;
}

/**
 * Is it safe to upload this QSO automatically now? The one rule the
 * automatic path asks (see WAIT_FOR_ACTIVATION_END above).
 * @param {object} q - a raw log record (ADIF field names)
 * @param {object} [ctx]
 * @param {string[]} [ctx.activeRefs] - the running activation's park refs
 * @param {boolean} [ctx.waitForActivationEnd] - overrides the switch (tests)
 */
function readyForAutoUpload(q, ctx = {}) {
  if (!q || !q.CALL || isLotwSent(q)) return false;
  const wait = typeof ctx.waitForActivationEnd === 'boolean' ? ctx.waitForActivationEnd : WAIT_FOR_ACTIVATION_END;
  if (!wait) return true;
  const active = new Set((ctx.activeRefs || []).map((r) => String(r || '').trim().toUpperCase()).filter(Boolean));
  if (!active.size) return true;
  for (const r of myRefs(q)) if (active.has(r)) return false;
  return true;
}

/** The setting is on and LoTW is set up enough to sign a home QSO. */
function autoUploadOn(s) {
  return !!(s && s.lotwAutoUpload === true && s.lotwEnable === true && s.lotwStationLocation);
}

/**
 * Run `run()` once `quietMs` have passed with no new note(). A note() during
 * a run waits for that run to finish and then starts the quiet time again, so
 * two uploads never overlap and a contact logged mid-upload is never missed.
 * `run` may return 'retry' (LoTW busy with a manual upload): the quiet time
 * starts again.
 * @param {object} o
 * @param {() => Promise<any>} o.run
 * @param {number} [o.quietMs]
 * @param {{ setTimeout: Function, clearTimeout: Function }} [o.timers]
 */
function createQuietTimer({ run, quietMs = QUIET_MS, timers } = {}) {
  const t = timers || { setTimeout, clearTimeout };
  let handle = null;
  let running = false;
  let again = false;
  function arm() {
    if (handle) t.clearTimeout(handle);
    handle = t.setTimeout(fire, quietMs);
    if (handle && typeof handle.unref === 'function') handle.unref();
  }
  async function fire() {
    handle = null;
    running = true;
    let res;
    try { res = await run(); } catch { res = null; }
    running = false;
    if (again || res === 'retry') { again = false; arm(); }
  }
  return {
    note() {
      if (running) { again = true; return; }
      arm();
    },
    cancel() {
      if (handle) t.clearTimeout(handle);
      handle = null;
      again = false;
    },
    pending() { return !!handle || again; },
    running() { return running; },
  };
}

module.exports = {
  QUIET_MS,
  WAIT_FOR_ACTIVATION_END,
  isLotwSent,
  unsentOnly,
  readyForAutoUpload,
  autoUploadOn,
  createQuietTimer,
};
