// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// The K and A indices beside the UTC clock (#1451's idea, as an option that
// starts switched off). Colours and limits are the Conditions window's own,
// which reads them from here. Dual-mode: require() in tests, window.HeaderKA.
'use strict';
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HeaderKA = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const known = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
  const kTone = (k) => (!known(k) ? '' : k <= 2 ? 'good' : k <= 4 ? 'warn' : 'bad');
  const aTone = (a) => (!known(a) ? '' : a <= 7 ? 'good' : a <= 20 ? 'warn' : 'bad');
  const WORDS = { good: 'quiet', warn: 'unsettled', bad: 'disturbed' };

  /** What the button shows for the solar data ({ kIndex, aIndex, updated }); a missing reading is a dash. */
  function view(data) {
    const d = data || {};
    const part = (name, v, tone) => ({ text: known(v) ? String(Number(v)) : '\u2013', tone, say: known(v) ? `${name}-index ${Number(v)} (${WORDS[tone]})` : `${name}-index not known yet` });
    const k = part('K', d.kIndex, kTone(d.kIndex)), a = part('A', d.aIndex, aTone(d.aIndex));
    return { k, a, title: `${k.say}, ${a.say}.${d.updated ? ` Updated ${d.updated}.` : ''} Click for Conditions.` };
  }

  /** Wire the button (main window). show(on) is the option in Settings > Display. */
  function mount(doc, api) {
    const btn = doc.getElementById('header-ka');
    let live = false;
    const render = (data) => {
      const v = view(data);
      for (const [id, p] of [['header-k', v.k], ['header-a', v.a]]) {
        const el = doc.getElementById(id);
        el.textContent = p.text;
        el.className = p.tone;
      }
      btn.title = v.title;
      btn.setAttribute('aria-label', v.title);
    };
    render(null);
    btn.addEventListener('click', () => api.conditionsPopoutOpen());
    api.onSolarData((d) => { live = true; render(d); });
    // The reading main already holds; a live one that came first is newer.
    Promise.resolve(api.getSolar()).then((d) => { if (!live) render(d); }).catch(() => {});
    return { show: (on) => btn.classList.toggle('hidden', !on) };
  }

  return { kTone, aTone, view, mount };
});
