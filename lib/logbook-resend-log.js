'use strict';
// Session-log lines for "Resend to Logbook" in the Log window (#1232).
// A resend used to leave nothing in the session log, so a bug report could
// not show whether each QSO was sent to the external logger. Logging only.

function resendStartLine({ type, total } = {}) {
  const n = Number(total) || 0;
  return `[Logbook] Resend to ${type || 'logbook'}: ${n} QSO${n === 1 ? '' : 's'}`;
}

function resendQsoLine({ type, index, total, call, error } = {}) {
  const who = call ? String(call).toUpperCase() : '(no call)';
  const head = `[Logbook] Resend ${index}/${total} to ${type || 'logbook'}: ${who}`;
  return error ? `${head} FAILED: ${error}` : `${head} sent`;
}

function resendDoneLine({ type, sent, total } = {}) {
  return `[Logbook] Resend to ${type || 'logbook'} done: sent ${Number(sent) || 0} of ${Number(total) || 0}`;
}

module.exports = { resendStartLine, resendQsoLine, resendDoneLine };
