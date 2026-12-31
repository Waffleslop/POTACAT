// How every window opens: in the theme, in the right frame, with the icon, and where it was the last time.
const path = require('path');
const AppTheme = require('../lib/app-theme');
const WindowFrame = require('../lib/window-frame');

module.exports = function startWindowLook({ appRoot, screen, nativeTheme, getSettings, saveSettings }) {
function isOnScreen(saved) {
  const displays = screen.getAllDisplays();
  return displays.some(d => {
    const b = d.bounds;
    return saved.x < b.x + b.width && saved.x + saved.width > b.x &&
           saved.y < b.y + b.height && saved.y + saved.height > b.y;
  });
}

/** Clamp bounds so window fits within the nearest display's work area */
function clampToWorkArea(bounds) {
  // A window wholly on the work areas (one monitor or across two) stays exactly
  // where it was; only one hanging off a screen is pulled onto the nearest.
  if (require('../lib/window-place').onWorkAreas(bounds, screen.getAllDisplays().map((d) => d.workArea))) {
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
  }
  const display = screen.getDisplayMatching(bounds) || screen.getPrimaryDisplay();
  const wa = display.workArea;
  const w = Math.min(bounds.width, wa.width);
  const h = Math.min(bounds.height, wa.height);
  const x = Math.max(wa.x, Math.min(bounds.x, wa.x + wa.width - w));
  const y = Math.max(wa.y, Math.min(bounds.y, wa.y + wa.height - h));
  return { x, y, width: w, height: h };
}

// Every window opens where it was, at the size it was (Casey 2026-11-11).
// Restores settings[key] while it is on a screen, then saves it 0.7 s after
// the operator stops moving or sizing and again at close, so a crash, an update
// restart or a profile switch (app.exit, no 'close') keeps the last place.
// getNormalBounds: a maximized window keeps the size it un-maximizes to.
// New windows use this; test/window-rules-test.js holds every window to it.
// #1159: the place carries maximized and the monitor it was on, so the window
// comes back on that monitor (lib/window-place.js resolvePlace). opts.maximized:
// an older separate flag for a place saved before #1159. Returns the place used.
function rememberWindowPlace(w, key, { minWidth = 200, minHeight = 150 } = {}, opts = {}) {
  const WindowPlace = require('../lib/window-place');
  const settings = getSettings();
  const place = placeWindow(w, settings[key], { minWidth, minHeight }, opts);
  let timer = null;
  const save = () => {
    if (!w || w.isDestroyed() || w.isMinimized() || w.isFullScreen()) return;
    const b = w.getNormalBounds();
    const settings = getSettings(); // the ones in force now, not those of when it opened
    const p = WindowPlace.toPlace(b, { display: screen.getDisplayMatching(b), maximized: w.isMaximized() });
    if (WindowPlace.samePlace(settings[key], p)) return;
    settings[key] = p;
    saveSettings(settings);
  };
  const soon = () => { clearTimeout(timer); timer = setTimeout(save, 700); };
  w.on('move', soon);
  w.on('resize', soon);
  w.on('maximize', soon);
  w.on('unmaximize', soon);
  w.on('close', () => { clearTimeout(timer); save(); });
  return place;
}

// #1159: put a window at a saved place on the monitors there are now: its own
// monitor (by id, then by that monitor's bounds, then by the rect), wholly on a
// monitor that exists when its own is gone, and maximized if it was.
// Mixed DPI (Windows, electron/electron#16444): a setBounds that moves a window
// onto a monitor with another scale factor sizes it in the old monitor's scale,
// so the size is read back and set once more when it did not land, and again
// once the window is shown. Bounds are DIP throughout. Returns the place or null.
function placeWindow(w, saved, { minWidth = 200, minHeight = 150 } = {}, opts = {}) {
  const WindowPlace = require('../lib/window-place');
  const place = WindowPlace.resolvePlace(saved, screen.getAllDisplays(), { minWidth, minHeight },
    { primaryId: screen.getPrimaryDisplay().id, maximized: opts.maximized });
  if (!place) return null;
  w.setBounds(place.bounds);
  if (WindowPlace.needsReapply(place.bounds, w.getBounds())) w.setBounds(place.bounds);
  w.once('show', () => setTimeout(() => {
    if (w.isDestroyed() || w.isMaximized() || w.isMinimized()) return;
    if (WindowPlace.needsReapply(place.bounds, w.getBounds())) w.setBounds(place.bounds);
  }, 0));
  if (place.maximized) w.maximize();
  return place;
}

function getIconPath() {
  const settings = getSettings();
  const variant = settings.lightIcon ? 'icon-light.png' : 'icon.png';
  return path.join(appRoot, 'assets', variant);
}

// Native window surface color, matched to the active theme so a freshly-created
// BrowserWindow doesn't paint the Electron default (white) for a frame before
// the page CSS loads. Values mirror --bg-primary in styles.css for each theme:
// light #f0f2f5, dark navy #1a1a2e, dark charcoal #0b0d10. (N3VD: white flash
// opening the logbook in dark mode.)
// The theme every window opens in: {theme, variant[, ds]} for loadFile's
// query (popout-theme-bootstrap.js stamps it before first paint) and for the
// live theme payloads. One place, so a design-system theme (lib/app-theme.js,
// settings.appTheme) reaches every pop-out the classic themes reach.
function resolveTheme() {
  const settings = getSettings();
  let dark = true;
  try { dark = !!nativeTheme.shouldUseDarkColors; } catch { /* no nativeTheme in a test harness */ }
  return AppTheme.resolveAppTheme(settings, dark);
}
// #345: the frame every visible window opens with (lib/window-frame.js). The
// setting is read once, at the first window, so a change applies on restart and
// every window of a run matches the main window.
let _windowFrameSettings = null;
function windowFrameSettings() {
  const settings = getSettings();
  if (!_windowFrameSettings && settings) _windowFrameSettings = { linuxNativeFrame: settings.linuxNativeFrame === true };
  return _windowFrameSettings || {};
}
function windowFrame() {
  return WindowFrame.windowFrameFor(process.platform, windowFrameSettings());
}

function themeQuery() {
  const r = resolveTheme();
  const q = { theme: r.theme, variant: r.variant };
  if (r.ds) q.ds = r.ds;
  // The page hides its own window buttons under the system frame (native-frame.css).
  if (WindowFrame.usesNativeFrame(process.platform, windowFrameSettings())) q.frame = 'native';
  return q;
}

function getThemeWindowBg() {
  // Mirrors --ds-bg in renderer/tokens.css (lib/app-theme.js WINDOW_BG).
  return AppTheme.WINDOW_BG[resolveTheme().ds] || AppTheme.WINDOW_BG.night;
}

return {
  isOnScreen, clampToWorkArea, rememberWindowPlace, placeWindow, getIconPath, resolveTheme, windowFrame, themeQuery, getThemeWindowBg,
};
};
