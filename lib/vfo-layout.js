// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// The VFO window's two layouts (Casey 2026-11-10, approved as a plan page):
// a Large VFO and a Small VFO, each with its own list of what is shown and in
// what order. The Large VFO keeps the settings it always had (vfoWidgets,
// vfoSections, vfoOrder); the Small VFO is settings.vfoSmall. Both choose
// their CAT buttons from CAT_CHOICES. Pure, dual-mode: `require` in tests,
// `window.VfoLayout` in renderer/vfo-popout.html.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.VfoLayout = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // The Small VFO is one line, left to right in this order. "fixed" cannot be
  // switched off or moved (always first); "keep" never hides when the window
  // is too narrow. Casey's defaults: frequency, mode, band, Audio, PTT, Log,
  // S-meter, Volume, Scan. Listen controls sit together and PTT and Log end
  // the line, where a hand goes for them.
  var SMALL_ITEMS = [
    { key: 'freq',   name: 'Frequency',      on: true,  fixed: true, keep: true },
    { key: 'mode',   name: 'Mode',           on: true },
    { key: 'band',   name: 'Band',           on: true },
    { key: 'smeter', name: 'S-meter',        on: true },
    { key: 'scan',   name: 'Scan',           on: true },
    { key: 'audio',  name: 'Audio on/off',   on: true },
    { key: 'volume', name: 'Volume',         on: true },
    { key: 'ptt',    name: 'PTT',            on: true,  keep: true },
    { key: 'log',    name: 'Log',            on: true },
    { key: 'cat',    name: 'CAT buttons',    on: false },
    { key: 'filter', name: 'Filter width',   on: false },
    { key: 'step',   name: 'Tuning step',    on: false },
    { key: 'lock',   name: 'Frequency lock', on: false },
    // #689: Split up N and its offset; shown only where the radio can set its TX VFO.
    { key: 'splitup', name: 'Split up',      on: false },
  ];
  var SMALL_KEYS = SMALL_ITEMS.map(function (i) { return i.key; });

  // The Large VFO's body blocks, top to bottom by default. The WebSDR sits
  // under the knob (Casey 2026-11-10: "set the SDR higher up on the large VFO
  // as the default - under the VFO knob"). An operator who already moved a
  // block keeps their own order.
  var LARGE_BLOCKS = [
    { key: 'knob',          name: 'VFO knob and activator' },
    { key: 'kiwi',          name: 'WebSDR' },
    { key: 'band',          name: 'Bands' },
    { key: 'favorites',     name: 'Favorites' },
    { key: 'filter',        name: 'Filter buttons' },
    { key: 'filter-slider', name: 'Filter slider' },
    { key: 'txpower',       name: 'TX power' },
    { key: 'controls',      name: 'CAT buttons' },
    // #570: contour, manual notch and IF shift, on a Yaesu that has them: under the
    // buttons that switch the first two on.
    { key: 'rx-dsp',        name: 'Contour, notch and shift' },
    { key: 'solar',         name: 'Solar (SFI, K, A)' },
    { key: 'profiles',      name: 'Profiles' },
    { key: 'cw-controls',   name: 'CW speed and text' },
    { key: 'cw',            name: 'CW macros' },
    { key: 'voice',         name: 'Voice macros' },
    // Radio power: shown only for a radio that can be switched over CAT. It
    // used to be fixed below every other block; now it moves like them.
    { key: 'power',         name: 'Radio power' },
  ];
  var LARGE_KEYS = LARGE_BLOCKS.map(function (b) { return b.key; });

  // CAT buttons either size can show. Every action is in lib/rig-controls.js
  // with the same caps flag (test/vfo-layout-test.js holds them together);
  // `state` is the vfo-radio-state field that lights the button; `help`, where
  // given, is the button's tooltip (the main window's Rig panel wording).
  var CAT_CHOICES = [
    { key: 'set-nb',     label: 'NB',     caps: 'nb',     state: 'nb' },
    { key: 'set-nr',     label: 'NR',     caps: 'nr',     state: 'nr' },
    // Flex 8000/Aurora firmware DSP: offered only where the radio's caps have them.
    { key: 'set-nrl',    label: 'NRL',    caps: 'nrl',    state: 'nrl', help: 'LMS Adaptive Noise Reduction' },
    { key: 'set-nrs',    label: 'NRS',    caps: 'nrs',    state: 'nrs', help: 'Spectral Noise Reduction, kills noise between words' },
    { key: 'set-rnn',    label: 'RNN',    caps: 'rnn',    state: 'rnn', help: 'Neural-Net Noise Reduction (voice-trained)' },
    { key: 'set-nrf',    label: 'NRF',    caps: 'nrf',    state: 'nrf', help: 'NRF Noise Reduction' },
    { key: 'set-wnb',    label: 'WNB',    caps: 'wnb',    state: 'wnb', help: 'Wideband Noise Blanker (whole panadapter)' },
    { key: 'set-anf',    label: 'ANF',    caps: 'anf',    state: 'anf' },
    { key: 'set-apf',    label: 'APF',    caps: 'apf',    state: 'apf' },
    { key: 'set-notch',  label: 'Notch',  caps: 'manualNotch', state: 'notch', help: 'manual, removes one steady tone' },
    { key: 'set-contour', label: 'Contour', caps: 'contour', state: 'contour', help: 'cuts or lifts one part of the audio' },
    { key: 'set-preamp', label: 'Preamp', caps: 'preamp', state: 'preamp' },
    { key: 'set-att',    label: 'Att',    caps: 'att',    state: 'att' },
    { key: 'set-comp',   label: 'COMP',   caps: 'comp',   state: 'comp' },
    { key: 'set-vox',    label: 'VOX',    caps: 'vox',    state: 'vox' },
    { key: 'set-mon',    label: 'MON',    caps: 'mon',    state: 'mon' },
    { key: 'set-rit',    label: 'RIT',    caps: 'rit',    state: 'rit' },
    { key: 'set-split',  label: 'Split',  caps: 'split',  state: 'split' },
    { key: 'atu-tune',   label: 'ATU',    caps: 'atu',    state: 'atu', momentary: true },
  ];
  var CAT_KEYS = CAT_CHOICES.map(function (c) { return c.key; });
  // A custom CAT button (Settings > Rig > Custom CAT) is picked by its name.
  var CUSTOM_PREFIX = 'custom:';
  // Every CAT control the radio takes shows by default; the operator hides the
  // ones they do not use (Casey 2026-12-17: "All available CAT commands should
  // show on VFO for the radio, then users can hide the ones they don't use").
  // What is stored is the hidden list, so a control a radio gains later shows.
  // These were the shown defaults before that rule; they are kept only to read
  // a pick list saved before it (normalizeCatHide).
  var CAT_DEFAULT_SMALL = ['set-nr', 'set-nb', 'atu-tune'];
  var CAT_DEFAULT_LARGE = ['set-nb', 'atu-tune'];   // what the fixed row always had

  /**
   * A saved order made whole: unknown keys dropped, duplicates dropped, and a
   * key the save never had placed after its default predecessor.
   */
  function normalizeOrder(saved, defaults) {
    var out = [];
    if (Array.isArray(saved)) {
      for (var i = 0; i < saved.length; i++) {
        var k = saved[i];
        if (defaults.indexOf(k) >= 0 && out.indexOf(k) < 0) out.push(k);
      }
    }
    defaults.forEach(function (k, idx) {
      if (out.indexOf(k) >= 0) return;
      var at = 0;
      for (var j = idx - 1; j >= 0; j--) {
        var p = out.indexOf(defaults[j]);
        if (p >= 0) { at = p + 1; break; }
      }
      out.splice(at, 0, k);
    });
    return out;
  }

  /**
   * The Large VFO's order. Radio power was fixed at the bottom before it could
   * move, so a saved order that does not have it yet gets it last (where the
   * operator had it), not after Voice macros wherever those were moved.
   */
  function normalizeLarge(saved) {
    var out = normalizeOrder(saved, LARGE_KEYS);
    if (Array.isArray(saved) && saved.indexOf('power') < 0) {
      out.splice(out.indexOf('power'), 1);
      out.push('power');
    }
    return out;
  }

  /** The CAT picks: known actions and custom names, in the order chosen, no repeats. */
  function normalizeCat(saved, defaults) {
    if (!Array.isArray(saved)) return defaults.slice();
    var out = [];
    saved.forEach(function (k) {
      if (typeof k !== 'string' || out.indexOf(k) >= 0) return;
      if (CAT_KEYS.indexOf(k) >= 0 || (k.indexOf(CUSTOM_PREFIX) === 0 && k.length > CUSTOM_PREFIX.length)) out.push(k);
    });
    return out;
  }

  /**
   * The built-in CAT controls the operator has hidden, for one VFO size.
   *   hide         the stored hidden list (wins whenever it is an array)
   *   savedPicks   a pick list saved before the hide list existed
   *   oldDefaults  what that size showed by default then
   * With no hide list, a saved pick list is read as: a default the operator
   * took off stays hidden; everything else shows (they never saw it offered
   * as on, so it was not a choice). No saved list at all: nothing hidden.
   */
  function normalizeCatHide(hide, savedPicks, oldDefaults) {
    var out = [];
    function add(k) { if (CAT_KEYS.indexOf(k) >= 0 && out.indexOf(k) < 0) out.push(k); }
    if (Array.isArray(hide)) { hide.forEach(add); return out; }
    if (Array.isArray(savedPicks)) {
      (oldDefaults || []).forEach(function (k) { if (savedPicks.indexOf(k) < 0) add(k); });
    }
    return out;
  }

  /** The custom buttons picked for a size ("custom:<name>"), in order. */
  function customPicks(saved) {
    return normalizeCat(saved, []).filter(function (k) { return k.indexOf(CUSTOM_PREFIX) === 0; });
  }

  /**
   * The picks to draw: every built-in not hidden, in CAT_CHOICES order, then the
   * custom ones picked. catButtons drops what the radio does not take.
   */
  function catShown(hide, customs) {
    var h = Array.isArray(hide) ? hide : [];
    return CAT_KEYS.filter(function (k) { return h.indexOf(k) < 0; }).concat(customs || []);
  }

  /** A hidden list with key shown (on) or hidden (off). */
  function setCatHidden(hide, key, hidden) {
    var out = (Array.isArray(hide) ? hide : []).filter(function (k) { return k !== key; });
    if (hidden && CAT_KEYS.indexOf(key) >= 0) out.push(key);
    return out;
  }

  /**
   * The Large VFO's CAT settings: { hide, cat }. settings.vfoCatLargeHide is the
   * hidden list; settings.vfoCatLarge (the old pick list) is read once to make
   * it, and is still written as the shown list so an older POTACAT opened on
   * the same settings shows the same buttons.
   */
  function normalizeLargeCat(savedHide, savedPicks) {
    var hide = normalizeCatHide(savedHide, savedPicks, CAT_DEFAULT_LARGE);
    return { hide: hide, cat: catShown(hide, []) };
  }

  /**
   * settings.vfoSmall made whole: { order, on, cat, catHide, rows }. Frequency
   * is always first and on. catHide is the hidden built-ins; cat is what shows
   * (every built-in not hidden, then the custom buttons picked). rows: 1 = one
   * line (the default), 2 = the line wraps onto a second row, so the strip is
   * narrower and taller (Casey 2026-11-11).
   */
  function normalizeSmall(saved) {
    var s = saved && typeof saved === 'object' ? saved : {};
    var order = normalizeOrder(s.order, SMALL_KEYS).filter(function (k) { return k !== 'freq'; });
    order.unshift('freq');
    var on = {};
    SMALL_ITEMS.forEach(function (it) {
      var v = s.on && typeof s.on[it.key] === 'boolean' ? s.on[it.key] : it.on;
      on[it.key] = it.fixed ? true : v;
    });
    // An operator who already had the CAT row on in the one-line strip chose
    // its buttons with the strip in view: keep exactly those (everything else
    // hidden), so the line does not grow by a dozen buttons on update.
    var hadRowOn = !!(s.on && s.on.cat === true);
    var catHide = normalizeCatHide(s.catHide, s.cat, hadRowOn ? CAT_KEYS : CAT_DEFAULT_SMALL);
    return { order: order, on: on, cat: catShown(catHide, customPicks(s.cat)), catHide: catHide, rows: s.rows === 2 ? 2 : 1 };
  }

  /**
   * The narrowest width that fits the items, in order, on at most `rows` rows
   * (each row filled left to right before the next starts, as the strip
   * wraps). widths: each item's width in px; gap: the space between items.
   * Never narrower than the widest single item.
   */
  function rowsWidth(widths, gap, rows) {
    var ws = (widths || []).map(function (w) { return Math.max(0, Number(w) || 0); });
    var g = Math.max(0, Number(gap) || 0);
    var n = Math.max(1, rows || 1);
    if (!ws.length) return 0;
    var one = ws.reduce(function (a, w) { return a + w; }, 0) + g * (ws.length - 1);
    if (n === 1) return Math.ceil(one);
    function fits(limit) {
      var used = 1, line = 0;
      for (var i = 0; i < ws.length; i++) {
        var add = line ? g + ws[i] : ws[i];
        if (line && line + add > limit) { used++; line = ws[i]; } else line += add;
        if (used > n) return false;
      }
      return true;
    }
    var lo = Math.max.apply(null, ws), hi = Math.ceil(one);
    while (lo < hi) { var mid = Math.floor((lo + hi) / 2); if (fits(mid)) hi = mid; else lo = mid + 1; }
    return Math.ceil(lo);
  }

  function item(key) {
    for (var i = 0; i < SMALL_ITEMS.length; i++) if (SMALL_ITEMS[i].key === key) return SMALL_ITEMS[i];
    return null;
  }

  /** Move key to index in a copy of order. Frequency stays first. */
  function move(order, key, toIndex) {
    var out = order.slice();
    var from = out.indexOf(key);
    if (from < 0 || key === 'freq') return out;
    var lo = out[0] === 'freq' ? 1 : 0;
    var to = Math.max(lo, Math.min(out.length - 1, toIndex));
    if (to === from) return out;
    out.splice(from, 1);
    out.splice(to, 0, key);
    return out;
  }

  /**
   * When the Small VFO is narrower than its line, what hides first: the shown
   * items from the end of the order back, never frequency or PTT. The page
   * hides them one at a time until the line fits.
   */
  function hideOrder(small) {
    var s = normalizeSmall(small);
    var out = [];
    for (var i = s.order.length - 1; i >= 0; i--) {
      var k = s.order[i];
      var it = item(k);
      if (!s.on[k] || !it || it.keep) continue;
      out.push(k);
    }
    return out;
  }

  /**
   * The CAT buttons to draw from a list of picks: a built-in action only when
   * the radio offers it (caps[flag] true; caps null = not known yet, offer
   * all), a custom one only while that custom button still exists.
   *   customs  [{ name, command, type }]
   * Returns [{ key, label, action?, custom?, state?, momentary? }].
   */
  function catButtons(picks, caps, customs) {
    var out = [];
    (picks || []).forEach(function (k) {
      if (k.indexOf(CUSTOM_PREFIX) === 0) {
        var name = k.slice(CUSTOM_PREFIX.length);
        var c = (customs || []).filter(function (b) { return b && b.name === name && b.command; })[0];
        if (c) out.push({ key: k, label: name, custom: c });
        return;
      }
      var ch = CAT_CHOICES.filter(function (x) { return x.key === k; })[0];
      if (!ch) return;
      if (caps && !caps[ch.caps]) return;
      out.push({ key: k, label: ch.label, action: ch.key, state: ch.state, momentary: !!ch.momentary });
    });
    return out;
  }

  /** What the picker offers: built-ins this radio supports, then the custom buttons. */
  function catOffer(caps, customs) {
    var out = CAT_CHOICES.filter(function (c) { return !caps || caps[c.caps]; })
      .map(function (c) { return { key: c.key, label: c.label }; });
    (customs || []).forEach(function (b) {
      if (b && b.name && b.command) out.push({ key: CUSTOM_PREFIX + b.name, label: b.name });
    });
    return out;
  }

  return {
    rowsWidth: rowsWidth,
    SMALL_ITEMS: SMALL_ITEMS, SMALL_KEYS: SMALL_KEYS, LARGE_BLOCKS: LARGE_BLOCKS, LARGE_KEYS: LARGE_KEYS,
    CAT_CHOICES: CAT_CHOICES, CAT_DEFAULT_SMALL: CAT_DEFAULT_SMALL, CAT_DEFAULT_LARGE: CAT_DEFAULT_LARGE,
    CUSTOM_PREFIX: CUSTOM_PREFIX,
    normalizeOrder: normalizeOrder, normalizeLarge: normalizeLarge, normalizeCat: normalizeCat, normalizeSmall: normalizeSmall,
    normalizeCatHide: normalizeCatHide, normalizeLargeCat: normalizeLargeCat, catShown: catShown, setCatHidden: setCatHidden,
    customPicks: customPicks,
    move: move, hideOrder: hideOrder, catButtons: catButtons, catOffer: catOffer, item: item,
  };
});
