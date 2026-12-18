// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// The Elecraft K4's S-meter over its network link, on the 0-255 scale every
// POTACAT meter draws (S9 = 120).
//
// The network session puts the K4 in K4 mode (K41;, lib/cat.js). There, per the
// Elecraft K4 Programmer's Reference rev D5 (2025):
//   SM$ (S-Meter; GET only)  "RESP format: SM$nn; where nn is meter bars 00-42
//                             (matches K4 bar graph)." No S-unit table is given.
//   SMH$ (High-Resolution S-meter; GET only)
//                            "RESP format: SMH$+nnn; where +nnn is the signal
//                             level in dBm."
// Until 1.14.11 the bar count (00-42) was drawn as if it were 0-255, so a K4
// showing S6 read S1 in POTACAT (2026-12-17 report). The bars have no published
// S-unit map, so they are not used; SMH gives dBm, which converts exactly.
//
// dBm -> 0-255 is the scale the flrig and rigctld paths use
// (lib/codecs/flrig-codec.js smeterFromDbm): S9 = -73 dBm lands on 120.
//
// Pure. Dual-mode not needed (main process only).
'use strict';

/** "SMH+073" / "SMH-073" / "SMH$-101" (the trailing ';' already stripped) -> dBm, or null. */
function parseSmh(msg) {
  const m = /^SMH\$?([+-]?\d{1,3})$/.exec(String(msg || '').trim());
  if (!m) return null;
  const v = parseInt(m[1], 10);
  return Number.isFinite(v) ? v : null;
}

/** dBm -> 0..255 (S9 = -73 dBm = 120; S0 = -127 dBm = 0; 255 = about S9+60). */
function scaleFromDbm(dbm) {
  const v = Number(dbm);
  if (!Number.isFinite(v)) return null;
  return Math.max(0, Math.min(255, Math.round((v + 73 + 54) * 255 / 114)));
}

module.exports = { parseSmh, scaleFromDbm };
