'use strict';
// Session-log lines for JTCAT's audio latency (#1232). The automatic value
// moves the DT shown on every decode; a bad value (1880 ms on a Linux
// PipeWire setup, 2026-12-06) stalled contacts and left no trace in a bug
// report. Logging only: nothing here changes decoding or transmit timing.

function fmtMs(ms) {
  const n = Math.round(Number(ms) || 0);
  return `${n > 0 ? '+' : ''}${n} ms`;
}

// { from, ms, reason } from the engine's 'audio-latency-changed' event.
function latencyChangeLine(evt) {
  const e = evt || {};
  const why = e.reason === 'rebaseline'
    ? 'reset after a clock step'
    : 'measured from decodes';
  const from = typeof e.from === 'number' ? fmtMs(e.from) : 'unknown';
  return `JTCAT audio latency (auto): ${from} -> ${fmtMs(e.ms)}, ${why}`;
}

// The value a new JTCAT engine starts with: a manual pin, or the saved
// automatic value it keeps refining.
function latencyStartLine({ manual, ms } = {}) {
  if (manual) return `JTCAT audio latency: pinned at ${fmtMs(ms)} (manual)`;
  if (typeof ms === 'number') return `JTCAT audio latency (auto): starting at ${fmtMs(ms)} (saved)`;
  return `JTCAT audio latency (auto): starting at ${fmtMs(0)}`;
}

const api = { latencyChangeLine, latencyStartLine };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
