'use strict';
// Keeps a window that the operator set "Always on top" on top (the VFO window).
// Windows can drop a topmost window's place: after another window maximizes,
// snaps or goes full screen, after sleep, when monitors change. The flag set
// when the window opened is not enough, and the VFO window ended up behind a
// main window snapped full screen (Casey, 2026-12-18, now and then). This puts
// it back on each of those moments and whenever the main window takes focus.
// It never focuses the window and never shows a hidden or minimized one.

/**
 * @param {object} target       the window to keep on top (BrowserWindow-like)
 * @param {() => boolean} wanted  true while the operator wants it on top
 * @param {Array<[object, string]>} sources  [emitter, event] pairs that can drop it
 * @param {{ delayMs?: number, setTimeout?: Function, clearTimeout?: Function }} [opts]
 * @returns {() => void} detach
 */
function keepOnTop(target, wanted, sources, opts = {}) {
  const delay = opts.delayMs != null ? opts.delayMs : 150;
  const st = opts.setTimeout || setTimeout;
  const ct = opts.clearTimeout || clearTimeout;
  let timer = null;
  const apply = () => {
    timer = null;
    if (!target || (typeof target.isDestroyed === 'function' && target.isDestroyed())) return;
    if (!wanted()) return;
    try {
      target.setAlwaysOnTop(true, 'floating');
      const visible = typeof target.isVisible !== 'function' || target.isVisible();
      const minimized = typeof target.isMinimized === 'function' && target.isMinimized();
      if (visible && !minimized && typeof target.moveTop === 'function') target.moveTop();
    } catch { /* a window closing under us */ }
  };
  // After the window manager has finished its own move (a snap, a maximize).
  const soon = () => { if (timer) ct(timer); timer = st(apply, delay); };
  const attached = [];
  for (const [em, ev] of sources || []) {
    if (!em || typeof em.on !== 'function') continue;
    em.on(ev, soon);
    attached.push([em, ev]);
  }
  return () => {
    if (timer) ct(timer);
    timer = null;
    for (const [em, ev] of attached) {
      try { (em.removeListener || em.off).call(em, ev, soon); } catch { /* gone */ }
    }
  };
}

// The moments Windows can drop a topmost window's place.
const MAIN_WINDOW_EVENTS = ['focus', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen', 'show'];
const OWN_WINDOW_EVENTS = ['show', 'restore'];
const SCREEN_EVENTS = ['display-added', 'display-removed', 'display-metrics-changed'];
const POWER_EVENTS = ['resume', 'unlock-screen'];

module.exports = { keepOnTop, MAIN_WINDOW_EVENTS, OWN_WINDOW_EVENTS, SCREEN_EVENTS, POWER_EVENTS };
