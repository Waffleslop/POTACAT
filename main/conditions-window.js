// The Conditions window: solar and propagation, with its own zoom.
const path = require('path');

module.exports = function startConditionsWindow({
  appRoot, ipcMain, BrowserWindow, windows, windowLook, getSettings, saveSettings, showSolarConditions,
}) {
const { rememberWindowPlace, getIconPath, windowFrame, themeQuery, getThemeWindowBg } = windowLook;
let conditionsPopoutWin = null; // pop-out Conditions (solar / propagation)
// The Conditions pop-out's minimum size, which is also the smallest saved size
// it restores (W9TEF keeps it as a narrow strip on a second screen).
const CONDITIONS_MIN_W = 360;
const CONDITIONS_MIN_H = 280;

// Called by main.js at start, where these handlers have always been registered.
function register() {
  // Conditions popout — solar / propagation panel in its own window.
  // Mirrors the VFO popout pattern: frameless on win/linux, hiddenInset
  // titlebar on mac, bounds restored across sessions, theme propagated
  // on open + on every theme toggle.
  ipcMain.on('conditions-popout-open', () => {
    if (conditionsPopoutWin && !conditionsPopoutWin.isDestroyed()) { conditionsPopoutWin.focus(); return; }
    const isMac = process.platform === 'darwin';
    conditionsPopoutWin = new BrowserWindow({
      minWidth: CONDITIONS_MIN_W, minHeight: CONDITIONS_MIN_H, // never smaller than its own controls (N0KAH 2026-10-24)
      width: 1100, height: 720, title: 'POTACAT — Conditions',
      backgroundColor: getThemeWindowBg(),
      show: false,
      ...windowFrame(),
      icon: getIconPath(),
      webPreferences: {
        preload: path.join(appRoot, 'preload-conditions-popout.js'),
        contextIsolation: true, nodeIntegration: false,
      },
    });
    windows.set('conditions', conditionsPopoutWin);
    const settings = getSettings();
    // Any saved size the window can have is restored. The old floor (wider
    // than 400, taller than 300) threw away the narrow strip people keep on a
    // second screen and reopened it at 1100x720 (W9TEF 2026-10-22: "remembers
    // its open/close status, but not the size/position").
    // #1159: the helper keeps maximized too; conditionsPopoutMaximized is the
    // flag older versions wrote beside the bounds.
    rememberWindowPlace(conditionsPopoutWin, 'conditionsPopoutBounds', { minWidth: CONDITIONS_MIN_W, minHeight: CONDITIONS_MIN_H },
      { maximized: settings.conditionsPopoutMaximized });
    conditionsPopoutWin.show();
    conditionsPopoutWin.setMenuBarVisibility(false);
    conditionsPopoutWin.loadFile(path.join(appRoot, 'renderer', 'conditions-popout.html'), { query: themeQuery() });
    conditionsPopoutWin.webContents.on('did-finish-load', () => {
      conditionsPopoutWin.webContents.send('conditions-popout-theme', themeQuery());
      // Restore the user's last zoom level so Ctrl+ "sticks" across
      // reopens. Default 0 = 100%. Electron clamps -8..+8 internally.
      const settings = getSettings();
      const savedZoom = typeof settings.conditionsPopoutZoom === 'number' ? settings.conditionsPopoutZoom : 0;
      try { conditionsPopoutWin.webContents.setZoomLevel(savedZoom); } catch { /* ignore */ }
      // Push whatever's in cache so the panel paints instantly. If
      // nothing cached yet, kick a refresh — keeps cold-open from
      // staring at "Loading…" for up to 10 minutes.
      showSolarConditions();
    });
    conditionsPopoutWin.on('close', () => {
      if (conditionsPopoutWin && !conditionsPopoutWin.isDestroyed() && !conditionsPopoutWin.isMinimized()) {
        // The place (and maximized) is rememberWindowPlace's; this keeps the zoom.
        const settings = getSettings();
        settings.conditionsPopoutMaximized = conditionsPopoutWin.isMaximized();
        try { settings.conditionsPopoutZoom = conditionsPopoutWin.webContents.getZoomLevel(); } catch { /* ignore */ }
        saveSettings(settings);
      }
    });
    conditionsPopoutWin.on('closed', () => { conditionsPopoutWin = null; windows.set('conditions', conditionsPopoutWin); });
    // Ctrl/Cmd + = / + / - / 0 → zoom in / out / reset. Electron's
    // built-in browser shortcuts don't fire when the menu bar is hidden,
    // so wire them up here. Each step is 0.5 zoom-levels which roughly
    // matches Chromium's default 110% → 125% → 150% progression.
    conditionsPopoutWin.webContents.on('before-input-event', (_e, input) => {
      if (input.type !== 'keyDown') return;
      const wc = conditionsPopoutWin.webContents;
      if (input.key === 'F12') { wc.toggleDevTools(); return; }
      const mod = input.control || input.meta;
      if (!mod) return;
      if (input.key === '=' || input.key === '+') {
        wc.setZoomLevel(Math.min(8, wc.getZoomLevel() + 0.5));
      } else if (input.key === '-' || input.key === '_') {
        wc.setZoomLevel(Math.max(-3, wc.getZoomLevel() - 0.5));
      } else if (input.key === '0') {
        wc.setZoomLevel(0);
      }
    });
  });
  ipcMain.on('conditions-popout-minimize', () => { if (conditionsPopoutWin && !conditionsPopoutWin.isDestroyed()) conditionsPopoutWin.minimize(); });
  ipcMain.on('conditions-popout-maximize', () => {
    if (conditionsPopoutWin && !conditionsPopoutWin.isDestroyed()) {
      conditionsPopoutWin.isMaximized() ? conditionsPopoutWin.unmaximize() : conditionsPopoutWin.maximize();
    }
  });
  ipcMain.on('conditions-popout-close', () => { if (conditionsPopoutWin && !conditionsPopoutWin.isDestroyed()) conditionsPopoutWin.close(); });
  ipcMain.on('conditions-popout-theme', (_e, theme) => {
    if (conditionsPopoutWin && !conditionsPopoutWin.isDestroyed()) conditionsPopoutWin.webContents.send('conditions-popout-theme', theme);
  });
  // Renderer-driven zoom step (Ctrl+wheel). The renderer can't call
  // webContents.setZoomLevel itself with contextIsolation on, so it
  // emits a +1 / -1 hint and main applies the actual delta.
  ipcMain.on('conditions-popout-zoom-by', (_e, delta) => {
    if (!conditionsPopoutWin || conditionsPopoutWin.isDestroyed()) return;
    const wc = conditionsPopoutWin.webContents;
    const step = delta > 0 ? 0.5 : -0.5;
    const next = Math.max(-3, Math.min(8, wc.getZoomLevel() + step));
    wc.setZoomLevel(next);
  });
}

return { register };
};
