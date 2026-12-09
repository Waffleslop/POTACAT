'use strict';
// Rate-limited diagnostic lines for meter polls (#312: IC-7300 MK II S-meter
// and ALC freeze while CAT stays healthy). session.log never showed the meter
// request or the radio's reply, so a report could not tell "the radio stopped
// answering" from "the reading stopped reaching the screen".
//
// Per meter (key) and per connection (one instance per codec):
//   - the first `first` requests and the first `first` replies are logged
//     whole (raw bytes, and the decoded value for a reply);
//   - after that, one summary line at most every `everyMs`: requests and
//     replies counted since the last line, and the last reply. A summary that
//     reads "12 requests, 0 replies" is the frozen meter caught in the act.
// The S-meter is polled once a second, so nothing here logs per poll.
//
// Pure: returns the line (or null); the caller emits it.

const DEFAULT_FIRST = 5;
const DEFAULT_EVERY_MS = 15000;

function createMeterDiagLog(opts = {}) {
  const first = opts.first != null ? opts.first : DEFAULT_FIRST;
  const everyMs = opts.everyMs != null ? opts.everyMs : DEFAULT_EVERY_MS;
  const now = opts.now || Date.now;
  const meters = new Map();

  function state(key) {
    let s = meters.get(key);
    if (!s) {
      s = { reqLogged: 0, repLogged: 0, req: 0, rep: 0, since: null, lastHex: null, lastValue: null };
      meters.set(key, s);
    }
    return s;
  }

  const hexOf = (h) => (typeof h === 'function' ? h() : h);

  // Once both first-N runs are spent: a summary when the window is up.
  function summary(s, label) {
    const t = now();
    if (s.since == null) { s.since = t; return null; }
    if (t - s.since < everyMs) return null;
    const secs = Math.round((t - s.since) / 1000);
    const last = s.lastHex != null ? `last reply ${s.lastHex} -> ${s.lastValue}` : 'no reply yet this connection';
    const line = `meter diag: ${label} ${s.req} request${s.req === 1 ? '' : 's'}, ` +
      `${s.rep} repl${s.rep === 1 ? 'y' : 'ies'} in the last ${secs} s; ${last}`;
    s.req = 0; s.rep = 0; s.since = t;
    return line;
  }

  return {
    /** A meter request was sent. `hex` may be a function (only called when logged). */
    request(key, label, hex) {
      const s = state(key);
      if (s.reqLogged < first) {
        s.reqLogged++;
        return `meter diag: ${label} request ${hexOf(hex)}`;
      }
      s.req++;
      return s.repLogged < first ? null : summary(s, label);
    },
    /** The radio answered a meter request. */
    reply(key, label, hex, value) {
      const s = state(key);
      const h = hexOf(hex);
      s.lastHex = h;
      s.lastValue = value;
      if (s.repLogged < first) {
        s.repLogged++;
        return `meter diag: ${label} reply ${h} -> ${value}`;
      }
      s.rep++;
      return s.reqLogged < first ? null : summary(s, label);
    },
  };
}

module.exports = { createMeterDiagLog, DEFAULT_FIRST, DEFAULT_EVERY_MS };
