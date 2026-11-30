// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// Every window opens where it was, at the size it was (Casey 2026-11-11: new
// windows must open in the same theme and remember position, shape and size).
// main.js rememberWindowPlace() is the glue; test/window-rules-test.js holds
// every BrowserWindow to it. Pure.
'use strict';

function num(v) { return v != null && v !== '' && Number.isFinite(Number(v)); }

/** A saved {x, y, width, height} worth restoring: all four numbers, at least the window's minimum. */
function restorable(saved, minWidth = 0, minHeight = 0) {
  if (!saved || typeof saved !== 'object') return false;
  if (!num(saved.x) || !num(saved.y) || !num(saved.width) || !num(saved.height)) return false;
  return Number(saved.width) >= Math.max(1, minWidth) && Number(saved.height) >= Math.max(1, minHeight);
}

/** The bounds to store: whole numbers, nothing else carried along. */
function toSaved(b) {
  return { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) };
}

/** True when the stored place already matches (no write needed). */
function same(saved, b) {
  return !!saved && !!b && saved.x === Math.round(b.x) && saved.y === Math.round(b.y)
    && saved.width === Math.round(b.width) && saved.height === Math.round(b.height);
}

/**
 * True when all four corners of `b` lie on some work area (each corner may be
 * on a different monitor). Such a window is fully usable where it is, even
 * across two monitors, so it is restored exactly; only one hanging off a
 * screen (or into the gap beside a shorter monitor) is pulled back. Before
 * this, every restore was pushed onto ONE display, so a window straddling two
 * monitors came back shifted (Casey 2026-11-11).
 * areas: [{x, y, width, height}] (Electron display.workArea).
 */
function onWorkAreas(b, areas) {
  if (!b || !Array.isArray(areas) || !areas.length) return false;
  const inside = (px, py) => areas.some((a) => a && px >= a.x && px < a.x + a.width && py >= a.y && py < a.y + a.height);
  const r = b.x + b.width - 1, btm = b.y + b.height - 1;
  return inside(b.x, b.y) && inside(r, b.y) && inside(b.x, btm) && inside(r, btm);
}

// --- #1159: the whole place, across monitors ------------------------------
// A place is { x, y, width, height } (DIP, the un-maximized rect) plus
// maximized and the monitor it was on: displayId, that monitor's bounds and its
// scaleFactor. Places saved before #1159 have only the rect; they still restore.

const rectOf = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) });
const sameRect = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** The place to store: the rect, maximized, and (when known) its monitor. */
function toPlace(b, { display, maximized } = {}) {
  const p = { ...toSaved(b), maximized: !!maximized };
  if (display && display.bounds) {
    p.displayId = display.id;
    p.display = rectOf(display.bounds);
    if (num(display.scaleFactor)) p.scaleFactor = Number(display.scaleFactor);
  }
  return p;
}

/** True when the stored place already matches (rect, maximized and monitor). */
function samePlace(saved, p) {
  return !!saved && !!p && same(saved, p) && !!saved.maximized === !!p.maximized
    && saved.displayId === p.displayId;
}

function overlapArea(a, b) {
  return Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
    * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
}

/** Pull `b` wholly onto one work area, shrinking it only if it is bigger. */
function clampInto(b, wa) {
  const width = Math.min(b.width, wa.width), height = Math.min(b.height, wa.height);
  return {
    x: Math.max(wa.x, Math.min(b.x, wa.x + wa.width - width)),
    y: Math.max(wa.y, Math.min(b.y, wa.y + wa.height - height)),
    width, height,
  };
}

/**
 * Where a saved place goes on the monitors there are now.
 * displays: Electron screen.getAllDisplays() ([{ id, bounds, workArea, scaleFactor }]);
 * the primary is opts.primaryId, else the first.
 * opts.maximized: an older separate flag (windowMaximized) for a place that has none.
 * Returns { bounds, maximized, displayId } or null (nothing worth restoring).
 *  1. Its own monitor, by id; if that monitor moved in the arrangement, the
 *     window keeps its offset inside it.
 *  2. Else a monitor with exactly the saved monitor's bounds (Windows can
 *     renumber monitors after a reboot or a driver update).
 *  3. Else, with no monitor recorded (an older place), wherever its bounds overlap.
 *  4. Else its monitor is gone (undocked): centred on the primary at its size,
 *     shrunk only to fit, never off-screen.
 * A window wholly on the work areas (even across two monitors) stays exactly
 * where it was; otherwise it is pulled wholly onto its monitor.
 */
function resolvePlace(saved, displays, { minWidth = 0, minHeight = 0 } = {}, opts = {}) {
  if (!restorable(saved, minWidth, minHeight)) return null;
  const ds = (Array.isArray(displays) ? displays : []).filter((d) => d && d.bounds && d.workArea);
  if (!ds.length) return null;
  const primary = ds.find((d) => d.id === opts.primaryId) || ds[0];
  const maximized = saved.maximized != null ? !!saved.maximized : !!opts.maximized;
  let rect = toSaved(saved);
  let target = null;
  const was = saved.display && num(saved.display.x) ? rectOf(saved.display) : null;
  if (saved.displayId != null) target = ds.find((d) => d.id === saved.displayId) || null;
  if (target && was && (target.bounds.x !== was.x || target.bounds.y !== was.y)) {
    rect = { ...rect, x: rect.x + target.bounds.x - was.x, y: rect.y + target.bounds.y - was.y };
  }
  if (!target && was) target = ds.find((d) => sameRect(rectOf(d.bounds), was)) || null;
  if (!target && saved.displayId == null && !was) {
    let best = 0;
    for (const d of ds) { const a = overlapArea(d.bounds, rect); if (a > best) { best = a; target = d; } }
  }
  if (!target) {
    const wa = primary.workArea;
    const width = Math.min(rect.width, wa.width), height = Math.min(rect.height, wa.height);
    const bounds = { x: wa.x + Math.round((wa.width - width) / 2), y: wa.y + Math.round((wa.height - height) / 2), width, height };
    return { bounds, maximized, displayId: primary.id };
  }
  const bounds = onWorkAreas(rect, ds.map((d) => d.workArea)) ? rect : clampInto(rect, target.workArea);
  return { bounds, maximized, displayId: target.id };
}

/**
 * Mixed DPI (electron/electron#16444, Windows): a setBounds that moves a window
 * to a monitor with another scale factor sizes it in the OLD monitor's scale.
 * The glue reads the bounds back and sets them once more when they did not
 * land; a pixel of rounding is not a fault.
 */
function needsReapply(want, got) {
  if (!want || !got) return false;
  return ['x', 'y', 'width', 'height'].some((k) => Math.abs(Math.round(got[k]) - Math.round(want[k])) > 1);
}

module.exports = { restorable, toSaved, same, onWorkAreas, toPlace, samePlace, resolvePlace, needsReapply };
