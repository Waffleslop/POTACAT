// SPDX-License-Identifier: Apache-2.0
// Copyright 2024-2026 Casey Stanton
//
// The time on a PSKReporter reception report (#1246). PSKReporter, like
// WSJT-X, wants the time the signal was on the air, not the moment our
// decoder finished with it. A WSPR decode finishes a minute or more after
// its 2-minute window starts, so stamping it "now" put every WSPR report a
// slot late. The wsprnet path already uses the window start
// (lib/wspr/wsprnet.js wsprWindowStartMs); this keeps PSKReporter the same.

const wsprnet = require('./wspr/wsprnet');

/**
 * Seconds since the epoch for a WSPR report: the start of the 2-minute
 * window the spot was heard in.
 * @param {number|null} periodStartMs  window start from the decoder, if known
 * @param {number} nowMs               the clock when the decode came back
 */
function wsprReportTimeSec(periodStartMs, nowMs) {
  return Math.floor(wsprnet.wsprWindowStartMs(periodStartMs, nowMs) / 1000);
}

/**
 * Seconds since the epoch for an FT8/FT4 report: the start of the slot the
 * audio came from. A decode can land after the next slot has begun, so the
 * clock at arrival is wrong by a slot. Slot unknown: the clock at arrival.
 * @param {number|null} periodStartMs  slot start from the decoder, if known
 * @param {number} nowMs               the clock when the decode came back
 */
function slotReportTimeSec(periodStartMs, nowMs) {
  return Math.floor((Number.isFinite(periodStartMs) ? periodStartMs : nowMs) / 1000);
}

module.exports = { wsprReportTimeSec, slotReportTimeSec };
