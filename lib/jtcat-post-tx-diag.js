'use strict';
/**
 * What the FT8 receiver got after our own transmission, in the CAT log (#133,
 * with #757). A diagnostic only: it changes nothing the engine, the capture or
 * the phone does.
 *
 * Operators driving FT8 from ECHOCAT report "0 decodes" every cycle after their
 * own transmission until Restart audio, with signals on the S-meter. No log on
 * file shows that state: the engine's silence watchdog only speaks for zeros or
 * a capture that runs short, and a capture that keeps delivering audio the
 * decoder cannot use (a second capture, a changed format, clipping) says
 * nothing. These lines say, for the first receive cycles after a transmission:
 * how many decodes, how many samples arrived against what one slot needs (two
 * captures feeding one engine read near 200%), the peak level (clipping reads
 * 1.000), which window fed them, and whether a phone and the listen bridge
 * were there.
 *
 * When a line is written (onDecode):
 *  - only receive periods that start after the transmission ended (the slot we
 *    transmitted in is not a receive cycle), the first MAX_CYCLES of them;
 *  - a cycle with no decodes, or the first cycle when a phone drives FT8
 *    (the phone may show 0 while the shack decodes: the line says how many
 *    went out), so a station that keeps decoding adds at most one line per
 *    transmission and none when no phone drives it.
 *
 * Pure and CommonJS (main process only).
 */

const MAX_CYCLES = 4;

function createPostTxDiag(opts) {
  const o = opts || {};
  const maxCycles = Number.isFinite(o.maxCycles) && o.maxCycles > 0 ? o.maxCycles : MAX_CYCLES;
  let trackedTxEnd = 0;
  let k = 0;
  let feeds = {};

  return {
    /** Samples a window handed the engine (main's jtcat-audio handler). */
    noteFeed(source, n) {
      const key = String(source || 'unknown');
      const v = Number(n) || 0;
      if (v <= 0) return;
      feeds[key] = (feeds[key] || 0) + v;
    },
    /** The tally since the last call, then a fresh one (one call per decode event). */
    takeFeeds() {
      const out = feeds;
      feeds = {};
      return out;
    },
    /**
     * One decode event. s = { lastTxEndMs, periodStartMs, cycleMs, decodes, phoneDriven }.
     * Returns { log, k } where k is the receive cycle after the transmission (1 = the first).
     */
    onDecode(s) {
      const st = s || {};
      const txEnd = Number(st.lastTxEndMs) || 0;
      if (!txEnd) return { log: false, k: 0 };
      if (txEnd !== trackedTxEnd) { trackedTxEnd = txEnd; k = 0; }
      const cycleMs = Number(st.cycleMs) || 15000;
      const start = Number(st.periodStartMs);
      // The period we transmitted in started before the transmission ended
      // (FT8: about 12.6 s before); the next one starts after it.
      if (!Number.isFinite(start) || start < txEnd - cycleMs / 2) return { log: false, k: 0 };
      k++;
      if (k > maxCycles) return { log: false, k };
      const decodes = Number(st.decodes) || 0;
      return { log: decodes === 0 || (k === 1 && !!st.phoneDriven), k };
    },
  };
}

function pct(a, b) {
  return b > 0 ? Math.round((100 * a) / b) : 0;
}

/**
 * The line (without the "[JTCAT] " prefix main adds). d = { k, sinceTxMs,
 * decodes, audio: { written, expected, peak } | null, feeds, phoneConnected,
 * bridgeOpen }.
 */
function formatLine(d) {
  const x = d || {};
  const parts = [];
  const ago = Number.isFinite(x.sinceTxMs) ? (x.sinceTxMs / 1000).toFixed(1) + ' s ago' : 'time unknown';
  parts.push(`after our transmission (ended ${ago}), receive cycle ${x.k || '?'}: ${Number(x.decodes) || 0} decode${Number(x.decodes) === 1 ? '' : 's'}`);
  const a = x.audio;
  if (a && Number(a.expected) > 0) {
    const p = pct(Number(a.written) || 0, Number(a.expected));
    let note = '';
    if (p > 120) note = ', more than one slot of audio: two captures feeding the engine?';
    else if (p < 50) note = ', the capture is running short';
    const peak = Number(a.peak) || 0;
    parts.push(`audio ${Number(a.written) || 0} of ${a.expected} samples (${p}%${note}), peak ${peak.toFixed(3)}${peak >= 0.99 ? ' (clipped)' : peak === 0 ? ' (silence)' : ''}`);
  } else {
    parts.push('audio for this cycle not measured');
  }
  const f = x.feeds || {};
  const names = Object.keys(f);
  parts.push(names.length ? 'fed by ' + names.map((n) => `${n} ${f[n]}`).join(' + ') : 'fed by no window (an IP or SDR audio route, or no capture)');
  parts.push(x.phoneConnected ? 'an ECHOCAT device is connected' : 'no ECHOCAT device connected');
  parts.push(`listen bridge ${x.bridgeOpen ? 'open' : 'closed'}`);
  return parts.join('; ');
}

module.exports = { createPostTxDiag, formatLine, MAX_CYCLES };
