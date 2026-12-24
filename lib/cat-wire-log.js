'use strict';
// The bytes POTACAT sends to a radio, and a radio's bare "?;" refusal, for the
// verbose CAT log (#1352). Without them a report could show a width change
// handed to the radio and not whether the radio refused it.
//
// Runs only while enabled() is true (Settings > Verbose CAT log, which Report a
// Bug also turns on): otherwise nothing is logged and nothing is kept.
//
// Polls repeat for ever, so a command sent again and again is logged its first
// REPEAT_FIRST times and after that only counted, one summary line at most every
// SUMMARY_MS. A command not sent for REPEAT_GAP_MS is logged whole again.
//
// Credentials: this wraps transport.write(), which carries CAT and nothing else.
// The logins do not pass through it: the Icom network (RS-BA1) login goes out on
// its control stream, the SCU-LAN10 login through _sendRaw, the K4's hash
// straight to its socket (and the K4 is a CatClient, never attached here), Flex,
// SmartLink and TCI on clients of their own. The one login that can be typed as
// a command is Hamlib's "\password"; redact() takes it out.

const REPEAT_FIRST = 3;
const REPEAT_GAP_MS = 10000;
const SUMMARY_MS = 30000;
const MAX_CHARS = 160;
const MAX_BYTES = 48;
const PENDING_MS = 1000; // a refusal is about something sent within this
const PENDING_MAX = 8;

function redact(text) {
  return text.replace(/(password)\b[\s\S]*/i, '$1 <redacted>');
}

/** One sent command as text: CAT ASCII as it is, binary (CI-V) as hex. */
function describe(data) {
  if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
    const b = Buffer.from(data);
    const ascii = b.length > 0 && b.every((c) => c === 10 || c === 13 || (c >= 32 && c < 127));
    if (!ascii) {
      const hex = Array.from(b.subarray(0, MAX_BYTES), (c) => c.toString(16).toUpperCase().padStart(2, '0')).join(' ');
      return b.length > MAX_BYTES ? `${hex} ... (${b.length} bytes)` : hex;
    }
    data = b.toString('latin1');
  }
  const text = redact(String(data))
    .replace(/\r/g, '\\r').replace(/\n/g, '\\n')
    .replace(/[^\x20-\x7e]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}... (${text.length} characters)` : text;
}

function createCatWireLog({ enabled, log, now = Date.now }) {
  let seen, pending, tail, summaryAt;
  function reset() { seen = new Map(); pending = []; tail = ''; summaryAt = null; }
  reset();

  function on() {
    if (enabled()) return true;
    if (seen.size || pending.length || tail) reset();
    return false;
  }

  // Log `line` unless it keeps repeating; `label` names it in the summary.
  function say(label, line) {
    const t = now();
    let s = seen.get(label);
    if (!s || t - s.at > REPEAT_GAP_MS) {
      s = { n: 0, skipped: s ? s.skipped : 0, at: t };
      seen.set(label, s);
    }
    s.at = t;
    if (s.n < REPEAT_FIRST) { s.n++; log(line); } else s.skipped++;
    summarise(t);
  }

  function summarise(t) {
    if (summaryAt == null) summaryAt = t;
    if (t - summaryAt < SUMMARY_MS) return;
    const secs = Math.round((t - summaryAt) / 1000);
    const parts = [];
    for (const [label, s] of seen) {
      if (s.skipped) parts.push(`${label} x${s.skipped}`);
      s.skipped = 0;
      if (t - s.at > REPEAT_GAP_MS) seen.delete(label);
    }
    summaryAt = t;
    if (parts.length) log(`CAT repeats in the last ${secs} s, not logged one by one: ${parts.join(', ')}`);
  }

  return {
    sent(data) {
      if (!on()) return;
      const text = describe(data);
      pending.push({ text, at: now() });
      if (pending.length > PENDING_MAX) pending.shift();
      say(text, `CAT > ${text}`);
    },

    /** Raw bytes from a radio that speaks ";"-terminated CAT (Kenwood, Yaesu, Elecraft). */
    received(chunk) {
      if (!on()) return;
      tail += chunk.toString('latin1');
      let idx;
      while ((idx = tail.indexOf(';')) !== -1) {
        const msg = tail.slice(0, idx).trim();
        tail = tail.slice(idx + 1);
        if (msg === '?') refused(); else if (msg) answered(msg);
      }
      if (tail.length > 64) tail = tail.slice(0, 64); // still not a "?", whatever follows
    },
  };

  // A radio answers in order, so the answer to a read clears that read and what
  // went before it: none of those is what a later "?;" is about.
  function answered(msg) {
    const i = pending.findIndex((p) => {
      const q = p.text.replace(/;$/, '');
      return q.length >= 2 && msg.length > q.length && msg.startsWith(q);
    });
    if (i >= 0) pending.splice(0, i + 1);
  }

  // "?;" does not name the command. Say what was sent and is still unanswered.
  function refused() {
    const t = now();
    const cands = pending.filter((p) => t - p.at <= PENDING_MS);
    pending = [];
    const what = cands.length === 0 ? 'nothing was sent in the second before it'
      : cands.length === 1 ? `sent before it: ${cands[0].text}`
        : `one of these, sent before it, oldest first: ${cands.map((p) => p.text).join(' ')}`;
    const line = `CAT < ?; the radio refused a command (${what})`;
    say(`?; (${cands.map((p) => p.text).join(' ')})`, line);
  }
}

/**
 * Log what goes through one transport. Logging never stops a write: a throw in
 * here is swallowed, and the write's own result is what the caller gets.
 * @param {object} transport — anything with write(data) and 'data' events
 * @param {{ enabled: () => boolean, log: (line: string) => void, semicolonCat?: boolean, now?: () => number }} opts
 *   semicolonCat: the radio answers in ";"-terminated text, so "?;" is a refusal
 *   (in a CI-V stream those two bytes can be scope data).
 */
function attachCatWireLog(transport, opts) {
  const wire = createCatWireLog(opts);
  const write = transport.write;
  transport.write = function (data, ...rest) {
    try { wire.sent(data); } catch { /* a log line never costs a command */ }
    return write.call(this, data, ...rest);
  };
  if (opts.semicolonCat) {
    transport.on('data', (chunk) => { try { wire.received(chunk); } catch { /* same */ } });
  }
  return wire;
}

module.exports = { attachCatWireLog, createCatWireLog, describe, REPEAT_FIRST, REPEAT_GAP_MS, SUMMARY_MS };
