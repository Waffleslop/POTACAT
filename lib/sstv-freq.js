/**
 * The SSTV window's frequency box (#359).
 *
 *  - It takes kHz or MHz. A number under 1000 is MHz (no amateur SSTV runs
 *    below 1 MHz), so "145.8", "145.800 MHz" and "145800" are the same, and
 *    "14230" and "14.230" are the same. A trailing "kHz" or "MHz" says so
 *    outright; a comma counts as the decimal point.
 *  - The mode for a frequency: FM from 2 m up (the ISS and 2 m / 70 cm SSTV
 *    are FM); below that the voice sideband from lib/ssb-sideband.js, the one
 *    copy of that rule (6 m SSTV on 50.680 stays USB).
 *  - The operator may choose LSB or USB for a band in the SSTV window, for as
 *    long as the window is open or as the band's default. resolveSideband is
 *    the one answer every SSTV tune uses; with no choice it is the mode above.
 *  - The radio's frequency poll never writes the box while the operator is in
 *    it, nor for a while after he typed and clicked away without tuning: an
 *    edit is his until he tunes it, picks a channel, or leaves it alone for
 *    EDIT_HOLD_MS.
 *
 * Dual-mode: require() in tests, window.SstvFreq in the SSTV window (loaded
 * after lib/ssb-sideband.js and lib/rig-bands.js).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./ssb-sideband'), require('./rig-bands'));
  else root.SstvFreq = factory(root.SsbSideband, root.RigBands);
})(typeof self !== 'undefined' ? self : this, function (SsbSideband, RigBands) {
  'use strict';

  var FM_FROM_KHZ = 144000;      // 2 m and up: FM
  var MIN_KHZ = 1000;            // 1 MHz
  var MAX_KHZ = 1500000;         // 1.5 GHz
  var EDIT_HOLD_MS = 10000;      // an unsent edit is kept this long after the last keystroke

  /**
   * What the operator typed -> kHz (one decimal), or null when it is not a
   * frequency SSTV can use.
   */
  function parseFreqKhz(text) {
    var s = String(text == null ? '' : text).trim().toLowerCase().replace(/,/g, '.').replace(/\s+/g, '');
    var unit = '';
    var m = /^(.*?)(mhz|khz)$/.exec(s);
    if (m) { s = m[1]; unit = m[2]; }
    if (!/^\d+(\.\d+)?$|^\.\d+$/.test(s)) return null;
    var n = parseFloat(s);
    if (!(n > 0)) return null;
    var khz = unit === 'mhz' || (!unit && n < 1000) ? n * 1000 : n;
    if (khz < MIN_KHZ || khz > MAX_KHZ) return null;
    return Math.round(khz * 10) / 10;
  }

  /** The mode SSTV uses on a frequency in kHz: FM from 2 m up, else the voice sideband. */
  function modeForKhz(freqKhz) {
    var k = Number(freqKhz) || 0;
    if (k >= FM_FROM_KHZ) return 'FM';
    return SsbSideband.ssbSideband(k * 1000);
  }

  // A radio this close to an SSTV channel is taken to be on SSTV.
  var NEAR_CHANNEL_KHZ = 10;

  /** Bands where the sideband is fixed: USB on 60 m. */
  var FIXED_BANDS = ['60m'];

  /** The band a sideband choice belongs to, or '' where there is none to make (FM, 60 m, off the bands). */
  function sidebandBand(freqKhz) {
    var k = Number(freqKhz) || 0;
    var band = k >= FM_FROM_KHZ ? '' : RigBands.bandOfMhz(k / 1000);
    return isChoiceBand(band) ? band : '';
  }

  function isChoiceBand(band) { return RigBands.ALL_BANDS.indexOf(band) >= 0 && FIXED_BANDS.indexOf(band) < 0; }

  /** Why there is no sideband to choose on a frequency, or ''. */
  function noChoiceText(freqKhz) {
    var k = Number(freqKhz) || 0;
    if (k >= FM_FROM_KHZ) return 'SSTV is FM from 2 m up, so there is no sideband to choose here.';
    if (FIXED_BANDS.indexOf(RigBands.bandOfMhz(k / 1000)) >= 0) return 'SSB is always USB on 60 m, so there is no sideband to choose here.';
    return sidebandBand(k) ? '' : 'This frequency is outside the amateur bands, so there is no choice to keep for it.';
  }

  /** { band: 'LSB' | 'USB' | 'auto' } with anything else dropped. 'auto' is kept only when asked. */
  function cleanSidebands(map, keepAuto) {
    var out = {};
    Object.keys(map && typeof map === 'object' ? map : {}).forEach(function (band) {
      var v = map[band];
      if (!isChoiceBand(band)) return;
      if (v === 'LSB' || v === 'USB' || (keepAuto && v === 'auto')) out[band] = v;
    });
    return out;
  }

  /**
   * The mode SSTV uses on a frequency, with the operator's choices.
   *   choices.forNow  { band: 'auto'|'LSB'|'USB' } until the SSTV window closes
   *   choices.saved   { band: 'LSB'|'USB' } the bands' remembered defaults
   * Returns { mode, auto, band, choice, remembered }: auto is what Automatic
   * means here; band is '' where there is no choice (FM); remembered says the
   * choice in force is the saved one.
   */
  function resolveSideband(freqKhz, choices) {
    var auto = modeForKhz(freqKhz);
    var band = sidebandBand(freqKhz);
    if (!band) return { mode: auto, auto: auto, band: '', choice: 'auto', remembered: false };
    var c = choices || {};
    var now = cleanSidebands(c.forNow, true)[band];
    var saved = cleanSidebands(c.saved)[band];
    var choice = now || saved || 'auto';
    return { mode: choice === 'auto' ? auto : choice, auto: auto, band: band, choice: choice, remembered: !!saved && choice === saved };
  }

  /**
   * The operator picks `choice` for `band`. remember: it becomes the band's
   * default (Automatic: the band has none again). Not remembered: it lasts
   * until the window closes; a default equal to it is forgotten, since the
   * operator just unticked it. Returns { forNow, saved }, or null for a pick
   * that makes no sense.
   */
  function chooseSideband(choices, pick) {
    var p = pick || {};
    if (!isChoiceBand(p.band) || ['auto', 'LSB', 'USB'].indexOf(p.choice) < 0) return null;
    var c = choices || {};
    var forNow = cleanSidebands(c.forNow, true);
    var saved = cleanSidebands(c.saved);
    if (p.remember) {
      delete forNow[p.band];
      if (p.choice === 'auto') delete saved[p.band]; else saved[p.band] = p.choice;
    } else {
      forNow[p.band] = p.choice;
      if (saved[p.band] === p.choice) delete saved[p.band];
    }
    return { forNow: forNow, saved: saved };
  }

  var DATA_NAME = /^(DIG[UL]|PKT(USB|LSB)|(USB|LSB)-D\d?|DATA-?(U|L|USB|LSB))$/;
  var LOWER_NAME = /LSB|DIGL|^DATA-?L/;

  /** 'LSB' or 'USB' for an SSB or data mode name, else ''. */
  function sideOf(mode) {
    var m = String(mode || '').trim().toUpperCase();
    return DATA_NAME.test(m) || m === 'USB' || m === 'LSB' ? (LOWER_NAME.test(m) ? 'LSB' : 'USB') : '';
  }

  /**
   * What to send a radio so that it is on `side`, or '' when it already is.
   * radio: { mode, dataOn }. A radio in a data mode stays in one (USB-D to LSB-D).
   */
  function radioModeFor(radio, side) {
    var m = String((radio && radio.mode) || '').trim().toUpperCase();
    var data = DATA_NAME.test(m) || (!!(radio && radio.dataOn) && (m === 'USB' || m === 'LSB'));
    var now = sideOf(m);
    if (now === side) return '';
    return data ? (side === 'LSB' ? 'DIGL' : 'DIGU') : side;
  }

  /**
   * May the radio's frequency poll write the box now?
   * @param {{ focused: boolean, editedAtMs: number, nowMs: number }} s
   *   focused: the box has the keyboard; editedAtMs: the last keystroke of an
   *   edit not yet tuned (0 when there is none).
   */
  function radioMayWriteBox(s) {
    var st = s || {};
    if (st.focused) return false;
    var at = Number(st.editedAtMs) || 0;
    if (at > 0 && (Number(st.nowMs) || 0) - at < EDIT_HOLD_MS) return false;
    return true;
  }

  return {
    FM_FROM_KHZ: FM_FROM_KHZ,
    EDIT_HOLD_MS: EDIT_HOLD_MS,
    parseFreqKhz: parseFreqKhz,
    modeForKhz: modeForKhz,
    NEAR_CHANNEL_KHZ: NEAR_CHANNEL_KHZ,
    sidebandBand: sidebandBand,
    cleanSidebands: cleanSidebands,
    resolveSideband: resolveSideband,
    chooseSideband: chooseSideband,
    noChoiceText: noChoiceText,
    sideOf: sideOf,
    radioModeFor: radioModeFor,
    radioMayWriteBox: radioMayWriteBox,
  };
});
