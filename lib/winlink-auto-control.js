// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// Winlink answering calls when idle (the P2P listener): the legal check, and
// the only place Pat's --listen flag is ever written.
//
// With "Answer Winlink calls when idle" turned on, the station answers a
// caller with nobody at the controls: automatic control, 47 CFR 97.109(d).
// 97.221 is the rule that allows it for a data station, and only:
//   (b) on 6 m and up, and inside these HF segments, at any bandwidth;
//   (c) anywhere else the licence allows data (never the 60 m channels), when
//       answering a station under local or remote control, and with no
//       transmission wider than 500 Hz.
// Read from the Cornell LII copy of Part 97 on 2026-12-07; to be checked
// against the official eCFR text before anyone relies on it.
//
// These checks are not settings. The operator picks the channel and the
// bandwidth; this module says yes or no, in plain words, and why.
//
// Dual-mode (require() in main and tests, window.WinlinkAutoControl in a page),
// like lib/privileges.js. Nothing at column 0 is a global in a page.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./privileges'));
  else root.WinlinkAutoControl = factory(root.Privileges);
})(typeof self !== 'undefined' ? self : this, function (Privileges) {
  'use strict';

  // 97.221(b), in kHz. Inclusive at both ends.
  var SEGMENTS = [
    { band: '80m', loKhz: 3585, hiKhz: 3600 },
    { band: '40m', loKhz: 7100, hiKhz: 7105 },
    { band: '30m', loKhz: 10140, hiKhz: 10150 },
    { band: '20m', loKhz: 14095, hiKhz: 14099.5 },
    { band: '20m', loKhz: 14100.5, hiKhz: 14112 },
    { band: '17m', loKhz: 18105, hiKhz: 18110 },
    { band: '15m', loKhz: 21090, hiKhz: 21100 },
    { band: '12m', loKhz: 24925, hiKhz: 24930 },
    { band: '10m', loKhz: 28120, hiKhz: 28189 },
  ];

  // 97.221(b): 6 m and shorter wavelengths.
  var VHF_UP_KHZ = 50000;
  // 97.221(c)(2).
  var NARROW_MAX_HZ = 500;
  // ARDOP's audio centre (lib/winlink-pat.js: dial = centre - 1500 Hz).
  var AUDIO_CENTRE_HZ = 1500;
  // ARDOP's bandwidths (ardopcf ARQBW): what the picker offers.
  var ARDOP_BWS = [200, 500, 1000, 2000];
  // 60 m (97.303(h)): never under automatic control. The whole 5 MHz allocation.
  var SIXTY_M = { loKhz: 5250, hiKhz: 5450 };

  function fmtKhz(k) {
    var n = Math.round(Number(k) * 10) / 10;
    return (n % 1 === 0 ? n.toFixed(0) : n.toFixed(1)) + ' kHz';
  }
  function fmtMhz(k) { return (Number(k) / 1000).toFixed(4) + ' MHz'; }

  /** The 97.221(b) segment that holds [loKhz, hiKhz] whole, or null. */
  function segmentHolding(loKhz, hiKhz) {
    for (var i = 0; i < SEGMENTS.length; i++) {
      var s = SEGMENTS[i];
      if (loKhz >= s.loKhz - 1e-9 && hiKhz <= s.hiKhz + 1e-9) return s;
    }
    return null;
  }
  /** A segment the signal touches but does not fit inside, or null. */
  function segmentTouching(loKhz, hiKhz) {
    for (var i = 0; i < SEGMENTS.length; i++) {
      var s = SEGMENTS[i];
      if (hiKhz >= s.loKhz && loKhz <= s.hiKhz) return s;
    }
    return null;
  }

  /**
   * Where the signal sits for a dial frequency and an ARDOP bandwidth.
   * @returns {{dialKhz:number, centreKhz:number, loKhz:number, hiKhz:number}}
   */
  function signalSpan(dialKhz, bwHz) {
    var dial = Number(dialKhz);
    var bw = Number(bwHz);
    var centre = dial + AUDIO_CENTRE_HZ / 1000;
    return { dialKhz: dial, centreKhz: centre, loKhz: centre - bw / 2000, hiKhz: centre + bw / 2000 };
  }

  /** True when every part of [lo, hi] is inside the class's data privileges (checked every 50 Hz). */
  function insidePrivileges(loKhz, hiKhz, licenseClass) {
    if (!Privileges || typeof Privileges.isOutOfPrivilege !== 'function') return false;
    var step = 0.05;
    for (var k = loKhz; k < hiKhz; k += step) {
      if (Privileges.isOutOfPrivilege(k, 'ARDOP', licenseClass)) return false;
    }
    return !Privileges.isOutOfPrivilege(hiKhz, 'ARDOP', licenseClass);
  }

  /**
   * The legal check for one channel. Never throws.
   * @param {object} o
   * @param {number} o.dialKhz      the radio's dial (USB) frequency in kHz; callers set the same dial
   * @param {number} o.bwHz         ARDOP bandwidth, one of ARDOP_BWS
   * @param {string} o.licenseClass Settings > Station > License Class (a Privileges.CLASSES key)
   * @returns {{ok:boolean, why:string, rule:string, classLabel:string, span:object|null, segment:object|null, maxBwHz:number}}
   *   rule: 'segment' (97.221(b) HF segment), 'vhf' (6 m and up), 'narrow' (97.221(c), 500 Hz or less), '' when refused.
   *   maxBwHz: the widest ARDOP bandwidth this channel allows (0 = none).
   */
  function checkChannel(o) {
    o = o || {};
    var cls = String(o.licenseClass || 'none');
    var classLabel = (Privileges && Privileges.CLASS_LABELS && Privileges.CLASS_LABELS[cls]) || '';
    var out = { ok: false, why: '', rule: '', classLabel: classLabel, licenseClass: cls, span: null, segment: null, maxBwHz: 0 };
    var dial = Number(o.dialKhz);
    var bw = Number(o.bwHz);
    if (!(dial > 0) || !isFinite(dial)) { out.why = 'Type the channel\'s dial frequency in kHz, for example 14105.'; return out; }
    if (ARDOP_BWS.indexOf(bw) < 0) { out.why = 'Pick an ARDOP bandwidth: 200, 500, 1000 or 2000 Hz.'; return out; }
    if (cls === 'none' || !classLabel) { out.why = 'Set your licence class first, in Settings > Station > License Class.'; return out; }
    var c = Privileges.CLASSES && Privileges.CLASSES[cls];
    // 97.221 is a US rule: POTACAT checks unattended operation only against it.
    if (!c || c.country !== 'US') { out.why = 'POTACAT can check unattended operation only against the US rules (47 CFR 97.221). Your licence class is ' + classLabel + ', so answering when idle is not offered.'; return out; }
    if (!Privileges.isVerified(cls)) { out.why = 'The band table for ' + classLabel + ' is not checked yet, so answering when idle is not offered.'; return out; }
    var span = signalSpan(dial, bw);
    out.span = span;
    if (span.hiKhz >= SIXTY_M.loKhz && span.loKhz <= SIXTY_M.hiKhz) { out.why = '60 m is never allowed for a station answering on its own (47 CFR 97.221(c)).'; return out; }
    if (!insidePrivileges(span.loKhz, span.hiKhz, cls)) {
      out.why = 'The signal, ' + fmtKhz(span.loKhz) + ' to ' + fmtKhz(span.hiKhz) + ', is not all inside ' + classLabel + ' data privileges.';
      return out;
    }
    if (span.loKhz >= VHF_UP_KHZ) {
      out.ok = true; out.rule = 'vhf'; out.maxBwHz = 2000;
      out.why = 'Allowed: 6 m and up may answer on its own at any bandwidth (47 CFR 97.221(b)).';
      return out;
    }
    var seg = segmentHolding(span.loKhz, span.hiKhz);
    if (seg) {
      out.ok = true; out.rule = 'segment'; out.segment = seg;
      out.maxBwHz = maxBwInSegment(dial, seg);
      out.why = 'Allowed: the whole signal is inside the ' + seg.band + ' automatic-control segment, ' + fmtMhz(seg.loKhz) + ' to ' + fmtMhz(seg.hiKhz) + ' (47 CFR 97.221(b)).';
      return out;
    }
    if (bw <= NARROW_MAX_HZ) {
      out.ok = true; out.rule = 'narrow'; out.maxBwHz = NARROW_MAX_HZ;
      out.why = 'Allowed at ' + bw + ' Hz: outside the automatic-control segments a station answering on its own may use 500 Hz or less (47 CFR 97.221(c)).';
      return out;
    }
    var touch = segmentTouching(span.loKhz, span.hiKhz);
    out.maxBwHz = Math.max(NARROW_MAX_HZ, touch ? maxBwInSegment(dial, touch) : 0);
    out.why = touch
      ? 'At ' + bw + ' Hz the signal, ' + fmtKhz(span.loKhz) + ' to ' + fmtKhz(span.hiKhz) + ', goes past the edge of the ' + touch.band + ' automatic-control segment (' + fmtMhz(touch.loKhz) + ' to ' + fmtMhz(touch.hiKhz) + '). Pick ' + out.maxBwHz + ' Hz or less, or move the channel.'
      : 'Outside the automatic-control segments only 500 Hz or less is allowed (47 CFR 97.221(c)). Pick 500 Hz or 200 Hz, or a channel inside a segment.';
    return out;
  }

  /** The widest ARDOP bandwidth whose whole signal fits in the segment at this dial. */
  function maxBwInSegment(dialKhz, seg) {
    var best = 0;
    for (var i = 0; i < ARDOP_BWS.length; i++) {
      var sp = signalSpan(dialKhz, ARDOP_BWS[i]);
      if (sp.loKhz >= seg.loKhz - 1e-9 && sp.hiKhz <= seg.hiKhz + 1e-9) best = ARDOP_BWS[i];
    }
    return best;
  }

  /**
   * The grant to listen: a passing check for exactly this channel, frozen.
   * Returns null when the check fails. Only a grant opens patListenArgs.
   */
  function listenGrant(o) {
    var r = checkChannel(o);
    if (!r.ok) return null;
    return Object.freeze({ granted: true, dialKhz: Number(o.dialKhz), bwHz: Number(o.bwHz), licenseClass: r.licenseClass, rule: r.rule });
  }

  /**
   * Pat's arguments with --listen ardop. THE ONLY place in POTACAT that writes
   * --listen (test/winlink-listen-guard-test.js). The grant is checked again
   * here, so a forged or stale object cannot open it.
   * @param {string[]} baseArgs  WinlinkPat.buildPatArgs(...) (ends in 'http')
   * @param {object} grant       listenGrant(...)
   * @returns {string[]|null}
   */
  function patListenArgs(baseArgs, grant) {
    if (!grant || grant.granted !== true) return null;
    var again = checkChannel({ dialKhz: grant.dialKhz, bwHz: grant.bwHz, licenseClass: grant.licenseClass });
    if (!again.ok) return null;
    var args = Array.isArray(baseArgs) ? baseArgs.slice() : [];
    var at = args.indexOf('http');
    if (at < 0) return null;
    // Pat's global flag goes before the command: `pat --listen ardop http`.
    args.splice(at, 0, '--listen', 'ardop');
    return args;
  }

  return {
    SEGMENTS: SEGMENTS, VHF_UP_KHZ: VHF_UP_KHZ, NARROW_MAX_HZ: NARROW_MAX_HZ, AUDIO_CENTRE_HZ: AUDIO_CENTRE_HZ, ARDOP_BWS: ARDOP_BWS,
    signalSpan: signalSpan, checkChannel: checkChannel, maxBwInSegment: maxBwInSegment, listenGrant: listenGrant, patListenArgs: patListenArgs,
  };
});
