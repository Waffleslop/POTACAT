// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// The receive DSP controls a Yaesu has beside its filter width (#570, #324):
// contour, manual notch and IF shift. One list of what they are (FIELDS: the
// rig-control action, the range, the wording) and the sliders that draw them,
// shared by the VFO window and ECHOCAT Web. The radio's side is
// lib/codecs/yaesu-rx-dsp.js.
//
// A value is null until the radio has answered for it, and a slider is drawn
// only for a value: a radio without the command shows nothing. The contour and
// notch sliders come up when that control is on, as on the radio's own screen.
//
// Dual-mode: `require` in the main process and the tests, `window.RxDsp` in
// renderer/vfo-popout.html and in ECHOCAT Web (inlined by lib/remote-server.js).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RxDsp = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // key = the field in the state and in ECHOCAT's status. min/max/step are the
  // radios' own; the same on every model that has them (the pages are in
  // lib/codecs/yaesu-rx-dsp.js). `with` = drawn only while that control is on.
  var FIELDS = [
    { key: 'contour',      action: 'set-contour',       toggle: true },
    { key: 'contourHz',    action: 'set-contour-freq',  with: 'contour', min: 10, max: 3200, step: 10, label: 'Contour', unit: 'Hz', title: 'Where in the audio the contour works' },
    { key: 'contourLevel', action: 'set-contour-level', with: 'contour', min: -40, max: 20, step: 1, label: 'Level', sign: true, title: 'Contour level: below 0 cuts, above 0 lifts' },
    { key: 'contourWidth', action: 'set-contour-width', with: 'contour', min: 1, max: 11, step: 1, label: 'Width', title: 'Contour width: 1 is narrow, 11 is wide' },
    { key: 'notch',        action: 'set-notch',         toggle: true },
    { key: 'notchHz',      action: 'set-notch-freq',    with: 'notch', min: 10, max: 3200, step: 10, label: 'Notch', unit: 'Hz', title: 'The audio tone the manual notch removes' },
    { key: 'notchWide',    action: 'set-notch-width',   with: 'notch', toggle: true, label: 'Wide', title: 'Notch width: wide or narrow' },
    { key: 'ifShift',      action: 'set-if-shift',      min: -1200, max: 1200, step: 20, label: 'Shift', unit: 'Hz', sign: true, center: true, title: 'IF shift: moves the filter up or down without moving the dial' },
  ];
  var BY_KEY = {}, BY_ACTION = {};
  FIELDS.forEach(function (f) { BY_KEY[f.key] = f; BY_ACTION[f.action] = f; });

  function empty() {
    var out = {};
    FIELDS.forEach(function (f) { out[f.key] = null; });
    return out;
  }

  /** The value the radio can take, or null when it is not one. */
  function normalize(key, value) {
    var f = BY_KEY[key];
    if (!f || value == null || value === '') return null;
    if (f.toggle) return value === true || value === 1 || value === '1' || value === 'true';
    var n = Number(value);
    if (!isFinite(n)) return null;
    n = Math.round(n / f.step) * f.step;
    return Math.max(f.min, Math.min(f.max, n)) || 0; // never -0
  }

  function text(key, value) {
    var f = BY_KEY[key];
    if (!f || value == null) return '';
    return (f.sign && value > 0 ? '+' : '') + value + (f.unit ? ' ' + f.unit : '');
  }

  // A drag sends at most this often, and always its last value.
  var SEND_MS = 200;
  // After a drag the slider ignores the state this long: what is on its way
  // from the radio still shows where the slider was.
  var HOLD_MS = 1500;

  /**
   * The sliders, in `box`. `send(action, value)` is the page's rig-control.
   * update(state) takes the fields; one left out keeps its value (a status
   * from an older shack has none of them).
   */
  function createPanel(box, send) {
    var doc = box.ownerDocument;
    var state = empty();
    var els = {};

    function el(tag, cls, words) {
      var e = doc.createElement(tag);
      if (cls) e.className = cls;
      if (words) e.textContent = words;
      return e;
    }
    // The radio's answer to a drag comes while the slider ignores the state. It
    // is shown afterwards: the radio may have taken less than was asked.
    function later(f, v) {
      var e = els[f.key];
      clearTimeout(e.late);
      e.late = setTimeout(function () { state[f.key] = v; paintAll(); }, e.until - Date.now());
    }
    function sender(f) {
      var last = 0, timer = null, value;
      function go() { timer = null; last = Date.now(); send(f.action, value); }
      return function (v) {
        value = v;
        if (timer) return;
        var wait = last + SEND_MS - Date.now();
        if (wait <= 0) go(); else timer = setTimeout(go, wait);
      };
    }
    function slider(f, row) {
      var part = el('label', 'rxdsp-part');
      part.title = f.title;
      part.appendChild(el('span', 'rxdsp-name', f.label));
      var input = el('input');
      input.type = 'range';
      input.min = f.min; input.max = f.max; input.step = f.step;
      input.setAttribute('aria-label', f.with === 'contour' && f.key !== 'contourHz' ? 'Contour ' + f.label.toLowerCase() : f.label);
      var val = el('span', 'rxdsp-val');
      var out = sender(f);
      var e = { part: part, input: input, val: val, until: 0 };
      function moved(v) {
        state[f.key] = v;
        e.until = Date.now() + HOLD_MS;
        clearTimeout(e.late); // that was the answer to an older place
        paint(f);
        out(v);
      }
      input.addEventListener('input', function () { moved(Number(input.value)); });
      part.appendChild(input);
      part.appendChild(val);
      row.appendChild(part);
      if (f.center) {
        e.center = el('button', 'rxdsp-btn', 'Center');
        e.center.type = 'button';
        e.center.title = 'Put the shift back to 0';
        e.center.addEventListener('click', function () { moved(0); });
        row.appendChild(e.center);
      }
      els[f.key] = e;
    }
    function button(f, row) {
      var b = el('button', 'rxdsp-btn', f.label);
      b.type = 'button';
      b.title = f.title;
      b.addEventListener('click', function () {
        state[f.key] = !state[f.key];
        els[f.key].until = Date.now() + HOLD_MS;
        clearTimeout(els[f.key].late);
        paint(f);
        send(f.action, state[f.key]);
      });
      row.appendChild(b);
      els[f.key] = { part: b, button: b, until: 0 };
    }
    function shown(f) { return state[f.key] != null && (!f.with || state[f.with] === true); }
    function paint(f) {
      var e = els[f.key];
      if (!e) return;
      e.part.hidden = !shown(f);
      if (e.center) { e.center.hidden = e.part.hidden; e.center.disabled = state[f.key] === 0; }
      if (e.button) {
        e.button.classList.toggle('on', !!state[f.key]);
        e.button.setAttribute('aria-pressed', String(!!state[f.key]));
        return;
      }
      if (state[f.key] == null) return;
      e.input.value = String(state[f.key]);
      e.val.textContent = text(f.key, state[f.key]);
      e.input.setAttribute('aria-valuetext', e.val.textContent);
    }

    // One row for each control; the contour's level and width sit under it.
    [['contourHz'], ['contourLevel', 'contourWidth'], ['notchHz', 'notchWide'], ['ifShift']].forEach(function (keys) {
      var row = el('div', 'rxdsp-row');
      keys.forEach(function (k) { (BY_KEY[k].toggle ? button : slider)(BY_KEY[k], row); });
      box.appendChild(row);
    });
    function paintAll() {
      FIELDS.forEach(paint);
      Array.prototype.forEach.call(box.children, function (row) {
        row.hidden = !Array.prototype.some.call(row.children, function (c) { return !c.hidden; });
      });
      box.hidden = !Array.prototype.some.call(box.children, function (row) { return !row.hidden; });
    }
    paintAll();

    return {
      update: function (s) {
        if (!s) return;
        FIELDS.forEach(function (f) {
          if (s[f.key] === undefined) return;
          // No value at all (radio changed, link lost) is taken at once.
          var e = els[f.key];
          if (s[f.key] !== null && e && Date.now() < e.until) { later(f, s[f.key]); return; }
          if (e) clearTimeout(e.late);
          state[f.key] = s[f.key];
        });
        paintAll();
      },
    };
  }

  // ECHOCAT Web: the sliders under the VFO's CAT buttons, from each status.
  var webPanel = null;
  function web(box, status, sendToServer) {
    if (box && !webPanel) webPanel = createPanel(box, function (action, value) { sendToServer({ type: 'rig-control', data: { action: action, value: value } }); });
    if (webPanel) webPanel.update(status);
  }

  return { FIELDS: FIELDS, BY_KEY: BY_KEY, BY_ACTION: BY_ACTION, empty: empty, normalize: normalize, text: text, createPanel: createPanel, web: web, SEND_MS: SEND_MS, HOLD_MS: HOLD_MS };
});
