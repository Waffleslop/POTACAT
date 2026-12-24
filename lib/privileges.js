/**
 * License privilege data and the checks built on it: how a spot is marked
 * (isSpotOutOfPrivilege), the table lookup every transmit gate uses
 * (isOutOfPrivilege) and the key-down refusal (txPrivilegeRefusal).
 *
 * Dual-mode, like lib/spot-row.js: require() in main and the tests,
 * window.Privileges in the renderer (index.html for the spot filter, and the
 * bandspread pop-out for its overlay). This file is the ONLY copy of the
 * tables: renderer/app.js and renderer/bandspread-popout.js used to carry
 * their own, held equal by a test, so every new class meant three edits
 * (GitHub #250 step 1). Nothing here may be declared at column 0: every
 * classic script on a page shares one top-level scope
 * (test/page-script-globals-test.js).
 *
 * Each class is { label, country, ranges, verified, source, cwInPhone? }.
 *   ranges:   [lowerKhz, upperKhz, modes]. modes: 'all' = any mode,
 *             'cw_digi' = CW/digital, 'cw' = CW only, 'phone' = SSB/FM/AM.
 *   cwInPhone: true when the class's own rules let CW go in its 'phone'
 *             ranges too. The US classes set it: FCC Part 97.305(a) permits
 *             CW on every amateur frequency, phone segments included, so a
 *             CW key-down at 28.393 MHz for an Extra is legal (GitHub #1139:
 *             it was refused as "outside US Extra privileges"). It never adds
 *             a frequency: CW is still refused where the class has no range
 *             at all (a General's CW at 7.021 MHz). A class without the flag
 *             keeps 'phone' ranges phone-only until its own rules are checked.
 *   verified: true once the table has been checked against the regulator's
 *             own text. An UNVERIFIED class still filters spots and draws its
 *             bands, but txPrivilegeRefusal never refuses a key-down for it:
 *             a wrong range must never stop a legal transmission (Casey,
 *             2026-11-08: new classes are filter-only until verified).
 *   source:   the regulator document and section the ranges come from.
 *
 * VHF and up are here as well as HF: the tables used to end at 6 m, so once
 * the key-down check (txPrivilegeRefusal, 2026-11-01) used them, every 2 m
 * and 70 cm transmission read as outside every licence (FT8 on 144.174 was
 * refused for an Extra).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Privileges = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 60 m: the five channels (dial = suppressed carrier, 2.8 kHz wide) and the
  // 5351.5-5366.5 kHz band. General and up.
  const US_60M = [
    [5330.5, 5333.5, 'all'], [5346.5, 5349.5, 'all'], [5351.5, 5366.5, 'all'],
    [5371.5, 5374.5, 'all'], [5403.5, 5406.5, 'all'],
  ];
  // 6 m and up: the same for Technician, General, Advanced and Extra.
  const US_VHF_UP = [
    [50000, 50100, 'cw'], [50100, 54000, 'all'],
    [144000, 144100, 'cw'], [144100, 148000, 'all'],
    [222000, 225000, 'all'], [420000, 450000, 'all'],
    [902000, 928000, 'all'], [1240000, 1300000, 'all'],
  ];
  // 30, 17, 12 and 10 m are the same for General, Advanced and Extra.
  const US_WARC_10M = [
    [10100, 10150, 'cw_digi'],
    [18068, 18110, 'cw_digi'], [18110, 18168, 'phone'],
    [24890, 24930, 'cw_digi'], [24930, 24990, 'phone'],
    [28000, 28300, 'cw_digi'], [28300, 29700, 'phone'],
  ];

  const US_EXTRA = [
    [1800, 2000, 'all'],
    [3500, 3600, 'cw_digi'], [3600, 4000, 'phone'],
    ...US_60M,
    [7000, 7125, 'cw_digi'], [7125, 7300, 'phone'],
    [14000, 14150, 'cw_digi'], [14150, 14350, 'phone'],
    [21000, 21200, 'cw_digi'], [21200, 21450, 'phone'],
    ...US_WARC_10M,
    ...US_VHF_UP,
  ];

  const US_ADVANCED = [
    [1800, 2000, 'all'],
    [3525, 3600, 'cw_digi'], [3700, 4000, 'phone'],
    ...US_60M,
    [7025, 7125, 'cw_digi'], [7125, 7300, 'phone'],
    [14025, 14150, 'cw_digi'], [14175, 14350, 'phone'],
    [21025, 21200, 'cw_digi'], [21225, 21450, 'phone'],
    ...US_WARC_10M,
    ...US_VHF_UP,
  ];

  const US_GENERAL = [
    [1800, 2000, 'all'],
    [3525, 3600, 'cw_digi'], [3800, 4000, 'phone'],
    ...US_60M,
    [7025, 7125, 'cw_digi'], [7175, 7300, 'phone'],
    [14025, 14150, 'cw_digi'], [14225, 14350, 'phone'],
    [21025, 21200, 'cw_digi'], [21275, 21450, 'phone'],
    ...US_WARC_10M,
    ...US_VHF_UP,
  ];

  // Technician: CW only on 80, 40 and 15 m; CW/data and phone on 10 m.
  const US_TECHNICIAN = [
    [3525, 3600, 'cw'], [7025, 7125, 'cw'], [21025, 21200, 'cw'],
    [28000, 28300, 'cw_digi'], [28300, 28500, 'phone'],
    ...US_VHF_UP,
  ];

  // Canada: 6 m and up for every class (70 cm is 430-450 there).
  const CA_VHF_UP = [
    [50000, 54000, 'all'], [144000, 148000, 'all'], [222000, 225000, 'all'],
    [430000, 450000, 'all'], [902000, 928000, 'all'], [1240000, 1300000, 'all'],
  ];

  const CA_BASIC = [
    // No HF privileges — above 30 MHz only
    ...CA_VHF_UP,
  ];

  const CA_HONOURS = [
    // Full HF access, no sub-band restrictions
    [1800, 2000, 'all'],
    [3500, 4000, 'all'],
    ...US_60M,
    [7000, 7300, 'all'],
    [10100, 10150, 'all'],
    [14000, 14350, 'all'],
    [18068, 18168, 'all'],
    [21000, 21450, 'all'],
    [24890, 24990, 'all'],
    [28000, 29700, 'all'],
    ...CA_VHF_UP,
  ];

  // ---- United Kingdom (GitHub #250) ------------------------------------------
  // Ofcom licenses by band and power only: no CW/phone segments in law (the
  // CW/data/phone split UK operators follow is the IARU Region 1 band plan,
  // which is voluntary and never belongs in this table). So every UK range is
  // 'all'. Each row is [lowerKhz, upperKhz, max power as the licence states it].
  //
  // Source: Ofcom, "Amateur Radio Wireless Telegraphy Licence Conditions Booklet
  // OFW611", Schedule 1 (in force from 21 February 2024): Table A Foundation,
  // Table B Intermediate, Table C Full / Full (Temporary Reciprocal) / Full
  // (Club). ofcom.org.uk refuses automated fetches, so the rows were read from
  // the RSGB's exam reference booklets, which reproduce Schedule 1 "with approval
  // by Ofcom" (rsgb.org > Exam forms):
  //   Table A: RSGB EX307 "Reference Data for use in the Foundation Level
  //     Examination", Jan 2026, p.2 "Schedule 1 - Foundation Licence Parameters".
  //     https://rsgb.services/public/exams/exam-forms/260122_EX307_Foundation_v1.pdf
  //   Table B: RSGB EX308, Intermediate, Jan 2026, pp.2-3 "Schedule 1 -
  //     Intermediate Licence Parameters".
  //     https://rsgb.services/public/exams/exam-forms/260122_EX308_Intermediate_v1.pdf
  //   Table C: RSGB EX309, Full, Feb 2026, the reproduced OFW611 booklet,
  //     "Schedule 1 ... Table C: Full Licence Parameters" (PDF pp.14-16).
  //     https://rsgb.services/public/exams/exam-forms/260218_EX309_Full_2026_v1.pdf
  // Cross-check: Ofcom "Amateur radio guidance", published 21 Feb 2024, s.4.2
  // Table 3 (Foundation 25 W, Intermediate 100 W, Full 1000 W in Primary bands
  // and 400 W in most others, "consult Schedule 1" for the rest).
  //
  // NOT YET CHECKED BY A UK LICENSEE: verified stays false (Casey, 2026-11-08),
  // so these classes hide spots and draw their bands but never refuse a
  // key-down. Power is information only; POTACAT never limits power by it.
  const UK_CHECK_NOTE = 'The table is from the Ofcom licence schedule; a UK licensee has not checked it yet.';

  const UK_FOUNDATION_ROWS = [
    [135.7, 137.8, '1 W ERP'],
    [1810, 1830, '25 W'], [1830, 1850, '25 W'], [1850, 2000, '25 W'],
    [3500, 3800, '25 W'],
    [7000, 7100, '25 W'], [7100, 7200, '25 W'],
    [10100, 10150, '25 W'],
    [14000, 14250, '25 W'], [14250, 14350, '25 W'],
    [18068, 18168, '25 W'],
    [21000, 21450, '25 W'],
    [24890, 24990, '25 W'],
    [28000, 29700, '25 W'],
    [50000, 51000, '25 W'], [51000, 52000, '25 W'],
    [70000, 70500, '25 W'],
    [144000, 146000, '25 W'],
    [430000, 431000, '25 W ERP'], [431000, 432000, '25 W ERP'],
    [432000, 435000, '25 W'], [435000, 438000, '25 W'], [438000, 440000, '25 W'],
    [2400000, 2450000, '2 W'],
    [5650000, 5670000, '2 W'], [5670000, 5680000, '2 W'],
    [5755000, 5765000, '2 W'], [5820000, 5830000, '2 W'],
    [10000000, 10125000, '1 W'], [10225000, 10450000, '1 W'],
    [10450000, 10475000, '1 W'], [10475000, 10500000, '1 W'],
  ];

  const UK_INTERMEDIATE_ROWS = [
    [135.7, 137.8, '1 W ERP'],
    [1810, 1830, '100 W'], [1830, 1850, '100 W'], [1850, 2000, '32 W'],
    [3500, 3800, '100 W'],
    [7000, 7100, '100 W'], [7100, 7200, '100 W'],
    [10100, 10150, '100 W'],
    [14000, 14250, '100 W'], [14250, 14350, '100 W'],
    [18068, 18168, '100 W'],
    [21000, 21450, '100 W'],
    [24890, 24990, '100 W'],
    [28000, 29700, '100 W'],
    [50000, 51000, '100 W'], [51000, 52000, '100 W'],
    [70000, 70500, '100 W'],
    [144000, 146000, '100 W'],
    [430000, 431000, '40 W ERP'], [431000, 432000, '40 W ERP'],
    [432000, 435000, '100 W'], [435000, 438000, '100 W'], [438000, 440000, '100 W'],
    [1240000, 1260000, '100 W'], [1260000, 1270000, '100 W'], [1270000, 1325000, '100 W'],
    [2310000, 2350000, '100 W'], [2390000, 2400000, '100 W'], [2400000, 2450000, '100 W'],
    [3400000, 3410000, '100 W'],
    [5650000, 5670000, '100 W'], [5670000, 5680000, '100 W'],
    [5755000, 5765000, '100 W'], [5820000, 5830000, '100 W'], [5830000, 5850000, '100 W'],
    [10000000, 10125000, '100 W'], [10225000, 10450000, '100 W'],
    [10450000, 10475000, '100 W'], [10475000, 10500000, '100 W'],
    [24000000, 24050000, '100 W'], [24050000, 24150000, '100 W'], [24150000, 24250000, '100 W'],
    [47000000, 47200000, '100 W'],
    [75500000, 75875000, '100 W'], [75875000, 76000000, '100 W'],
    [76000000, 77500000, '100 W'], [77500000, 78000000, '100 W'],
    [78000000, 79000000, '100 W'], [79000000, 81000000, '100 W'],
    [122250000, 123000000, '100 W'],
    [134000000, 136000000, '100 W'], [136000000, 141000000, '100 W'],
    [241000000, 248000000, '100 W'], [248000000, 250000000, '100 W'],
  ];

  // 5 MHz: eleven channels, 100 W PEP but not over 200 W EIRP (Schedule 1 note (g)).
  const UK_60M_POWER = '100 W, not over 200 W EIRP';
  const UK_FULL_ROWS = [
    [135.7, 137.8, '1 W ERP'],
    [472, 479, '5 W EIRP'],
    [1810, 1830, '1000 W'], [1830, 1850, '1000 W'], [1850, 2000, '32 W'],
    [3500, 3800, '1000 W'],
    [5258.5, 5264, UK_60M_POWER], [5276, 5284, UK_60M_POWER], [5288.5, 5292, UK_60M_POWER],
    [5298, 5307, UK_60M_POWER], [5313, 5323, UK_60M_POWER], [5333, 5338, UK_60M_POWER],
    [5354, 5358, UK_60M_POWER], [5362, 5374.5, UK_60M_POWER], [5378, 5382, UK_60M_POWER],
    [5395, 5401.5, UK_60M_POWER], [5403.5, 5406.5, UK_60M_POWER],
    [7000, 7100, '1000 W'], [7100, 7200, '1000 W'],
    [10100, 10150, '400 W'],
    [14000, 14250, '1000 W'], [14250, 14350, '1000 W'],
    [18068, 18168, '1000 W'],
    [21000, 21450, '1000 W'],
    [24890, 24990, '1000 W'],
    [28000, 29700, '1000 W'],
    [50000, 51000, '1000 W'], [51000, 52000, '100 W'],
    [70000, 70500, '160 W'],
    [144000, 146000, '1000 W'],
    [430000, 431000, '40 W ERP'], [431000, 432000, '40 W ERP'],
    [432000, 435000, '400 W'], [435000, 438000, '400 W'], [438000, 440000, '400 W'],
    [1240000, 1260000, '400 W'], [1260000, 1270000, '400 W'], [1270000, 1325000, '400 W'],
    [2310000, 2350000, '400 W'], [2390000, 2400000, '400 W'], [2400000, 2450000, '400 W'],
    [3400000, 3410000, '400 W'],
    [5650000, 5670000, '400 W'], [5670000, 5680000, '400 W'],
    [5755000, 5765000, '400 W'], [5820000, 5830000, '400 W'], [5830000, 5850000, '400 W'],
    [10000000, 10125000, '400 W'], [10225000, 10450000, '400 W'],
    [10450000, 10475000, '400 W'], [10475000, 10500000, '400 W'],
    [24000000, 24050000, '1000 W'], [24050000, 24150000, '400 W'], [24150000, 24250000, '400 W'],
    [47000000, 47200000, '1000 W'],
    [75500000, 75875000, '400 W'], [75875000, 76000000, '1000 W'],
    [76000000, 77500000, '400 W'], [77500000, 78000000, '1000 W'],
    [78000000, 79000000, '400 W'], [79000000, 81000000, '400 W'],
    [122250000, 123000000, '400 W'],
    [134000000, 136000000, '1000 W'], [136000000, 141000000, '400 W'],
    [241000000, 248000000, '400 W'], [248000000, 250000000, '1000 W'],
  ];

  // Schedule rows -> privilege ranges: every UK range is 'all' (band only),
  // and rows that touch (1810-1830, 1830-1850 ...) join into one range.
  function ukRanges(rows) {
    const out = [];
    for (const [lo, hi] of rows) {
      const last = out[out.length - 1];
      if (last && lo <= last[1]) last[1] = Math.max(last[1], hi);
      else out.push([lo, hi, 'all']);
    }
    return out;
  }

  const FCC = 'FCC Part 97.301/97.305';
  const ISED = 'ISED RBR-4';
  // FCC Part 97.305(a): CW may be sent on any frequency authorized to the
  // control operator, phone segments included (#1139).
  const US_CW_IN_PHONE = true;

  // Every licence class POTACAT knows. Keys are the values the License Class
  // selects store (Settings > Station, Welcome).
  const CLASSES = {
    us_extra: { label: 'US Extra', country: 'US', ranges: US_EXTRA, verified: true, source: FCC, cwInPhone: US_CW_IN_PHONE },
    us_advanced: { label: 'US Advanced', country: 'US', ranges: US_ADVANCED, verified: true, source: FCC, cwInPhone: US_CW_IN_PHONE },
    us_general: { label: 'US General', country: 'US', ranges: US_GENERAL, verified: true, source: FCC, cwInPhone: US_CW_IN_PHONE },
    us_technician: { label: 'US Technician', country: 'US', ranges: US_TECHNICIAN, verified: true, source: FCC, cwInPhone: US_CW_IN_PHONE },
    ca_basic: { label: 'CA Basic', country: 'CA', ranges: CA_BASIC, verified: true, source: ISED },
    ca_honours: { label: 'CA Advanced / Basic with Honours', country: 'CA', ranges: CA_HONOURS, verified: true, source: ISED },
    // UK: filter-only until a UK licensee checks the table (see the source note above).
    uk_full: {
      label: 'UK Full', country: 'GB', ranges: ukRanges(UK_FULL_ROWS), power: UK_FULL_ROWS, verified: false,
      source: 'Ofcom OFW611 Schedule 1 Table C (RSGB EX309, Feb 2026)',
      checkNote: UK_CHECK_NOTE,
      powerNote: '1000 W PEP where amateur radio is primary, 400 W on most other bands, less on a few (60 m 100 W).',
    },
    uk_intermediate: {
      label: 'UK Intermediate', country: 'GB', ranges: ukRanges(UK_INTERMEDIATE_ROWS), power: UK_INTERMEDIATE_ROWS, verified: false,
      source: 'Ofcom OFW611 Schedule 1 Table B (RSGB EX308, Jan 2026)',
      checkNote: UK_CHECK_NOTE,
      powerNote: '100 W PEP on most bands, 32 W on 1850-2000 kHz, 40 W ERP on 430-432 MHz.',
    },
    uk_foundation: {
      label: 'UK Foundation', country: 'GB', ranges: ukRanges(UK_FOUNDATION_ROWS), power: UK_FOUNDATION_ROWS, verified: false,
      source: 'Ofcom OFW611 Schedule 1 Table A (RSGB EX307, Jan 2026)',
      checkNote: UK_CHECK_NOTE,
      powerNote: '25 W PEP on most bands, 2 W on 2.4 and 5.7 GHz, 1 W on 10 GHz.',
    },
  };

  // class -> ranges, and class -> the name Settings > Station > License Class
  // shows. Derived from CLASSES so there is one place to add a class.
  const PRIVILEGE_MAP = {};
  const CLASS_LABELS = {};
  for (const k of Object.keys(CLASSES)) {
    PRIVILEGE_MAP[k] = CLASSES[k].ranges;
    CLASS_LABELS[k] = CLASSES[k].label;
  }

  // Modes that count as CW/digital. Includes both spot-style names
  // (FT8, RTTY) and rig-CAT data-mode names (DIGU/DIGL, PKTUSB/PKTLSB,
  // FSK) — tuneRadio() passes the CAT mode to the Guest Pass
  // interceptor, and an unrecognized mode in a cw_digi-only segment
  // reads as out-of-privilege. That blocked ECHOCAT's FT8 Start QSY
  // (jtcat-set-band tunes with 'DIGU') for pass guests (2026-06-10).
  const CW_DIGI_MODES = new Set([
    'CW', 'CW-R', 'FT8', 'FT4', 'FT2', 'RTTY', 'RTTY-R', 'DIGI', 'JS8',
    'PSK31', 'PSK',
    'DIGU', 'DIGL', 'PKTUSB', 'PKTLSB', 'DATA', 'DATA-U', 'DATA-L', 'FSK', 'FSK-R',
    // Icom and Kenwood data-mode names (USB-D, USB-D1..3) and Yaesu PKT-U/L: an
    // Icom FT8 key-down reported USB-D, which read as an unknown mode.
    'USB-D', 'LSB-D', 'USB-D1', 'USB-D2', 'USB-D3', 'LSB-D1', 'LSB-D2', 'LSB-D3',
    'PKT-U', 'PKT-L', 'JTTY', 'MFSK', 'WSPR', 'OLIVIA', 'VARA', 'ARDOP', 'PACKET',
  ]);
  // Modes that count as phone
  const PHONE_MODES = new Set(['SSB', 'USB', 'LSB', 'FM', 'AM']);
  // The CW names: spot style (CW, CW-R) and the rig CAT names emissionOf knows.
  const CW_MODES = new Set(['CW', 'CW-R', 'CW-L', 'CW-U']);

  /** True when the class's table has been checked against the regulator's text. */
  function isVerified(licenseClass) {
    const c = Object.prototype.hasOwnProperty.call(CLASSES, licenseClass) ? CLASSES[licenseClass] : null;
    return !!(c && c.verified === true);
  }

  /**
   * Returns true if the frequency+mode is NOT allowed for the given license class.
   * Applies to every class with a table, verified or not.
   * The Guest Pass key-down and the ATU wizard ask this one: a mode added here
   * may key where it could not before. Marking a spot is isSpotOutOfPrivilege.
   * @param {number} freqKhz - frequency in kHz
   * @param {string} mode - spot mode (CW, SSB, FT8, etc.)
   * @param {string} licenseClass - a CLASSES key, or 'none'
   */
  function isOutOfPrivilege(freqKhz, mode, licenseClass) {
    if (!licenseClass || licenseClass === 'none') return false;

    const ranges = PRIVILEGE_MAP[licenseClass];
    if (!ranges) return false;

    // Unknown/empty mode — don't flag
    if (!mode) return false;

    const modeUpper = mode.toUpperCase();
    const isCw = CW_MODES.has(modeUpper);
    // CW in a phone range: only where the class's own rules say so (#1139).
    const cwInPhone = CLASSES[licenseClass] && CLASSES[licenseClass].cwInPhone === true;

    for (const [lower, upper, allowed] of ranges) {
      if (freqKhz >= lower && freqKhz <= upper) {
        if (allowed === 'all') return false;
        if (allowed === 'cw' && isCw) return false;
        if (allowed === 'cw_digi' && (isCw || CW_DIGI_MODES.has(modeUpper))) return false;
        if (allowed === 'phone' && PHONE_MODES.has(modeUpper)) return false;
        if (allowed === 'phone' && isCw && cwInPhone) return false;
      }
    }

    // Frequency not in any allowed range for this class+mode
    return true;
  }

  // The names a FreeDV spot carries: FREEDV, FREEDV-<codec> (FREEDV-RADEV1) and
  // DV, the same three the rest of the app takes as FreeDV.
  const FREEDV_SPOT = /^(FREEDV.*|DV)$/;

  /**
   * Is this SPOT outside the licence class? Display only: the spot table, the
   * maps and the "Hide out-of-privilege" filter. FreeDV is digital voice, so
   * its spots are judged as phone (#1231). It is kept out of the lookup above
   * and out of emissionOf on purpose: those decide what may transmit.
   */
  function isSpotOutOfPrivilege(freqKhz, mode, licenseClass) {
    const m = String(mode || '').toUpperCase().trim();
    return isOutOfPrivilege(freqKhz, FREEDV_SPOT.test(m) ? 'USB' : mode, licenseClass);
  }

  /**
   * What a transmission IS, for the privilege table: 'CW', 'DATA' or 'PHONE',
   * or null when the mode is not one we can classify (never refused on a guess).
   * SSTV and other image modes go where phone goes (US Part 97.305).
   */
  function emissionOf(mode) {
    const m = String(mode || '').toUpperCase().trim();
    if (!m) return null;
    if (m === 'CW' || m === 'CW-R' || m === 'CW-L' || m === 'CW-U') return 'CW';
    if (m === 'SSTV' || m === 'IMAGE' || m === 'FAX') return 'PHONE';
    if (PHONE_MODES.has(m)) return 'PHONE';
    if (CW_DIGI_MODES.has(m) || /^(DIG|PKT|DATA)/.test(m) || /-D\d?$/.test(m)) return 'DATA';
    return null;
  }

  /**
   * The operator's OWN licence, at the moment of key-down (K3SBP 2026-11-01: a
   * Technician's FT8 went out on 10 m above 28.300 MHz; the class in Settings
   * filtered spots but never stopped a transmission). Returns null when the
   * transmission is allowed or cannot be judged (no class, unknown frequency or
   * mode, a class with no table, a class not yet verified), else the sentence
   * to show the operator. Listening is never refused; only transmitting.
   */
  function txPrivilegeRefusal({ freqHz, mode, licenseClass }) {
    const cls = licenseClass || 'none';
    if (cls === 'none' || !PRIVILEGE_MAP[cls]) return null;
    // Unverified: filter-only. Never refuse a key-down on an unchecked table.
    if (!isVerified(cls)) return null;
    const khz = Number(freqHz) / 1000;
    if (!Number.isFinite(khz) || khz <= 0) return null;
    const emission = emissionOf(mode);
    if (!emission) return null;
    const probe = emission === 'PHONE' ? 'USB' : emission === 'CW' ? 'CW' : 'FT8';
    if (!isOutOfPrivilege(khz, probe, cls)) return null;
    const what = emission === 'PHONE' ? 'phone' : emission === 'CW' ? 'CW' : 'data';
    return `${(khz / 1000).toFixed(3)} MHz ${what} is outside ${CLASS_LABELS[cls] || cls} privileges. ` +
      `Not transmitted. Tune inside your privileges, or check Settings > Station > License Class.`;
  }

  /**
   * The licence's maximum power at a frequency, as the licence states it
   * ('25 W', '40 W ERP'), or null when the class carries no power table or the
   * frequency is in none of its rows. Information only: never a limit.
   */
  function powerAt(freqKhz, licenseClass) {
    const c = Object.prototype.hasOwnProperty.call(CLASSES, licenseClass) ? CLASSES[licenseClass] : null;
    if (!c || !Array.isArray(c.power)) return null;
    const f = Number(freqKhz);
    if (!Number.isFinite(f)) return null;
    for (const [lo, hi, p] of c.power) if (f >= lo && f <= hi) return p;
    return null;
  }

  /**
   * The plain help line Settings shows under License Class: the power limits
   * (information only) and, for a class not yet verified, that it only hides
   * spots. Empty for a class that needs no note (the US and Canadian classes).
   */
  function classNote(licenseClass) {
    const c = Object.prototype.hasOwnProperty.call(CLASSES, licenseClass) ? CLASSES[licenseClass] : null;
    if (!c) return '';
    const parts = [];
    if (c.powerNote) parts.push(`Power: ${c.powerNote} Shown for your information; POTACAT does not limit power.`);
    if (c.verified !== true) {
      parts.push('This class hides spots outside your bands. It never stops you transmitting.');
      if (c.checkNote) parts.push(c.checkNote);
    }
    return parts.join(' ');
  }

  return { isOutOfPrivilege, isSpotOutOfPrivilege, PRIVILEGE_MAP, CW_DIGI_MODES, PHONE_MODES, CW_MODES, CLASS_LABELS, CLASSES, isVerified, emissionOf, txPrivilegeRefusal, powerAt, classNote };
});
