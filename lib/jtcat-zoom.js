/**
 * The JTCAT window's zoom (Ctrl and plus / minus / 0), remembered across
 * restarts (#684). Pure: renderer/jtcat-popout.js applies it and keeps it in
 * localStorage, as the Logbook, log and JS8 windows keep theirs.
 *
 * A zoom chosen in a large window can bury the controls when the window comes
 * back smaller (another monitor, a laptop off its dock). So the size of the
 * window is saved with the zoom, and on opening the zoom is reduced until the
 * page has as much room as it had then, or the window's own minimum (760 x 480,
 * main.js), whichever is less. The saved zoom is not changed by that: back on
 * the large monitor it returns in full.
 *
 * Dual-mode: require() in tests, window.JtcatZoom in the JTCAT window.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.JtcatZoom = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const KEY = 'potacat-jtcat-popout-zoom';
  const MIN = 0.5, MAX = 2.0, STEP = 0.1;
  const ROOM_W = 760, ROOM_H = 480;

  const tenth = (z) => Math.round(z * 10) / 10;

  /** A zoom the keys can reach: 0.5 to 2.0 in tenths; anything unreadable is 1. */
  function clamp(z) {
    const n = Number(z);
    return Number.isFinite(n) && n > 0 ? tenth(Math.max(MIN, Math.min(MAX, n))) : 1;
  }

  /** The text to save. width / height: the window's inside at 100 %, in px. */
  function toSaved(zoom, width, height) {
    return JSON.stringify({ zoom: clamp(zoom), w: Math.round(width) || 0, h: Math.round(height) || 0 });
  }

  /** The zoom to open with, for a window this size at 100 %. */
  function fromSaved(text, width, height) {
    let s = null;
    try { s = JSON.parse(text); } catch (e) { return 1; }
    if (!s || typeof s !== 'object') return 1;
    const zoom = clamp(s.zoom);
    if (zoom <= 1 || !(width > 0) || !(height > 0)) return zoom;
    const needW = s.w > 0 ? Math.min(ROOM_W, s.w / zoom) : ROOM_W;
    const needH = s.h > 0 ? Math.min(ROOM_H, s.h / zoom) : ROOM_H;
    const fits = Math.floor(Math.min(width / needW, height / needH) * 10 + 1e-6) / 10;
    return Math.max(1, Math.min(zoom, fits));
  }

  return { KEY, MIN, MAX, STEP, clamp, toSaved, fromSaved };
});
