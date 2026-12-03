'use strict';
// A frequency no radio can tune (above 2000 MHz, zero, or not a number) is
// refused by tuneRadio. Before #1202 the refusal was one CAT log line and the
// operator saw the display snap back with no reason. This module is the rule
// and the words the window that asked (or the ECHOCAT / remote POTACAT device)
// is shown. It does not change which frequencies are accepted.

const MAX_TUNE_MHZ = 2000;

/** Up to six decimals, no trailing zeros: 3581.5, 3.5815, 14.074. */
function plain(n) {
  return String(Number(n.toFixed(6)));
}

/**
 * null when freqHz is a frequency tuneRadio will try; otherwise
 * { reason } with the plain-words reason for the operator.
 */
function implausibleTune(freqHz) {
  if (Number.isFinite(freqHz) && freqHz > 0 && freqHz / 1e6 <= MAX_TUNE_MHZ) return null;
  if (!Number.isFinite(freqHz) || freqHz <= 0) {
    return { reason: 'Not tuned: that is not a frequency a radio can tune.' };
  }
  const mhz = freqHz / 1e6;
  let reason = `Not tuned: ${plain(mhz)} MHz is beyond any radio.`;
  // A typed kHz value with a point (3581.5) is read as MHz. Say how to type it.
  const asKhzMhz = mhz / 1000;
  if (asKhzMhz > 0 && asKhzMhz <= MAX_TUNE_MHZ) {
    reason += ` For ${plain(mhz)} kHz, type ${plain(asKhzMhz)} (a point means MHz).`;
  }
  return { reason };
}

module.exports = { MAX_TUNE_MHZ, implausibleTune };
