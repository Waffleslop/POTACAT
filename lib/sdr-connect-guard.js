'use strict';
/**
 * Gentle automatic connects to a listening SDR (#1339).
 *
 * A tune the radio cannot reach brings up the first SDR in Settings > Station
 * > WebSDR that covers it (listenSdrConnectFor in main.js). Nothing remembered
 * that the last attempt to that receiver had failed, so every spot click or
 * scan step outside the radio's range connected again. A KiwiSDR whose owner
 * limits how often one address may connect then locked the operator's address
 * out for 24 hours.
 *
 * This keeps one record per receiver (host:port) and answers whether an
 * AUTOMATIC connect may go ahead:
 * - after a failure, wait before the next one: 30 s, then 60 s, 120 s, ...
 *   up to 10 minutes;
 * - after MAX_AUTO_FAILS failures in a row, no more automatic connects;
 * - after a refusal (the receiver said no: busy, password, a time or address
 *   limit), no more automatic connects, and the receiver's own words are kept
 *   to show the operator.
 * A connect the operator asks for by hand always goes ahead and clears the
 * record's block; a connect that delivers audio clears the record.
 *
 * Pure: the clock is passed in, nothing here touches the network.
 */

const FIRST_WAIT_MS = 30 * 1000;
const MAX_WAIT_MS = 10 * 60 * 1000;
const MAX_AUTO_FAILS = 5;

function createSdrConnectGuard(opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const records = new Map(); // key -> { fails, nextAt, refused }

  function rec(key) {
    let r = records.get(key);
    if (!r) { r = { fails: 0, nextAt: 0, refused: '' }; records.set(key, r); }
    return r;
  }

  /** Wait after the nth failure in a row (n >= 1). */
  function waitAfter(n) {
    return Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * Math.pow(2, Math.max(0, n - 1)));
  }

  /**
   * May POTACAT connect to this receiver by itself now?
   * { ok: true } or { ok: false, why } with a sentence for the operator.
   */
  function allowAuto(key, label) {
    const r = records.get(key);
    const name = label || key;
    if (!r) return { ok: true };
    if (r.refused) {
      return { ok: false, why: `${name} refused the last connection (${r.refused}). POTACAT will not connect to it again by itself; connect it by hand when you want it.` };
    }
    if (r.fails >= MAX_AUTO_FAILS) {
      return { ok: false, why: `${name} failed ${r.fails} times in a row. POTACAT will not connect to it again by itself; connect it by hand when you want it.` };
    }
    const left = r.nextAt - now();
    if (left > 0) {
      return { ok: false, why: `${name} failed a moment ago. POTACAT waits ${Math.ceil(left / 1000)} s before trying it again by itself.` };
    }
    return { ok: true };
  }

  /** The operator connected by hand: their choice, so the block is lifted. */
  function noteManual(key) {
    const r = records.get(key);
    if (!r) return;
    r.refused = '';
    r.fails = 0;
    r.nextAt = 0;
  }

  /** The attempt failed (an error, or it closed before any audio). */
  function noteFailure(key) {
    const r = rec(key);
    r.fails += 1;
    r.nextAt = now() + waitAfter(r.fails);
  }

  /** The receiver said no. `message` is its reason, shown to the operator. */
  function noteRefusal(key, message) {
    const r = rec(key);
    r.fails += 1;
    r.nextAt = now() + waitAfter(r.fails);
    r.refused = String(message || 'refused').trim() || 'refused';
  }

  /** Audio arrived: the receiver works, forget its failures. */
  function noteSuccess(key) {
    records.delete(key);
  }

  function state(key) {
    const r = records.get(key);
    return r ? { fails: r.fails, nextAt: r.nextAt, refused: r.refused } : null;
  }

  return { allowAuto, noteManual, noteFailure, noteRefusal, noteSuccess, state };
}

module.exports = { createSdrConnectGuard, FIRST_WAIT_MS, MAX_WAIT_MS, MAX_AUTO_FAILS };
