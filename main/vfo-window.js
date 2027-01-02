// The VFO window: open and close, large and small, its place, its theme, and staying on top.
const path = require('path');
const { screen } = require('electron');
const KeepOnTop = require('../lib/keep-on-top');
const VfoCompact = require('../lib/vfo-compact');

// onLoaded sends the open window the radio's state; onClosed is called as soon as it is gone.
// The commands the window gives (mode, filter, tuning, PTT) stay in main.js.
module.exports = function startVfoWindow({
  appRoot, ipcMain, BrowserWindow, windows, windowLook, settingsOwner, saveSettings, onLoaded, onClosed, isAppClosing,
}) {
const { placeWindow, clampToWorkArea, isOnScreen, getIconPath, windowFrame, themeQuery, getThemeWindowBg } = windowLook;
let win = null, settings = null;
windows.watch('main', (w) => { win = w; });
settingsOwner.watch((s) => { settings = s; });
let vfoPopoutWin = null;     // pop-out VFO window
let _vfoCompactNow = false; // the VFO window is the mini strip right now
let _vfoMiniSizedAt = 0;    // when we last resized it ourselves (a resize after that is the operator's)
// The VFO window's place goes into the slot for the size it is now: the Large
// VFO's bounds (vfoPopoutBounds, and vfoFullSize for the way back from small)
// or the Small VFO's spot (vfoMiniPos). True when something changed.
function rememberVfoPlace() {
  const w = vfoPopoutWin;
  if (!w || w.isDestroyed() || w.isMaximized() || w.isMinimized() || w.isFullScreen()) return false;
  const b = w.getBounds();
  if (_vfoCompactNow) {
    const p = settings.vfoMiniPos;
    if (p && p.x === b.x && p.y === b.y) return false;
    settings.vfoMiniPos = { x: b.x, y: b.y };
    return true;
  }
  const o = settings.vfoPopoutBounds;
  if (o && o.x === b.x && o.y === b.y && o.width === b.width && o.height === b.height) return false;
  settings.vfoPopoutBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
  settings.vfoFullSize = { width: b.width, height: b.height };
  return true;
}

// Called by main.js at start, where these handlers have always been registered.
function register() {
  registerOpen();
  registerControls();
}

function registerOpen() {
  // --- VFO Pop-out Window ---
  ipcMain.on('vfo-popout-open', () => {
    if (vfoPopoutWin && !vfoPopoutWin.isDestroyed()) { vfoPopoutWin.focus(); return; }
    const isMac = process.platform === 'darwin';
    const vfoAlwaysOnTop = settings.vfoAlwaysOnTop !== false; // default true
    vfoPopoutWin = new BrowserWindow({
      minWidth: 300, minHeight: 360, // never smaller than its own controls (N0KAH 2026-10-24)
      width: 360, height: 760, title: 'VFO',
      backgroundColor: getThemeWindowBg(),
      show: false,
      alwaysOnTop: vfoAlwaysOnTop,
      ...windowFrame(),
      icon: getIconPath(),
      webPreferences: {
        preload: path.join(appRoot, 'preload-vfo-popout.js'),
        contextIsolation: true, nodeIntegration: false,
      },
    });
    windows.set('vfo', vfoPopoutWin);
    // #1159: restored through placeWindow (its monitor gone: wholly on one that
    // is there; mixed DPI re-applied). Its own save below keeps the two sizes.
    const saved = settings.vfoPopoutBounds;
    placeWindow(vfoPopoutWin, saved, { minWidth: 200, minHeight: 150 });
    // Left small: open small, where it was and as wide as it was, instead of
    // opening large and shrinking (Casey 2026-11-10: the window remembers its
    // open state, size and position).
    // Each size has its own place (VfoCompact.miniBounds): the strip goes back
    // to where it was, not to where the Large VFO was pushed to fit the screen.
    if (settings.vfoCompact) {
      const b = vfoPopoutWin.getBounds();
      if (!settings.vfoFullSize) settings.vfoFullSize = { width: b.width, height: b.height };
      const size = VfoCompact.miniSize({ saved: settings.vfoMiniWidth });
      vfoPopoutWin.setMinimumSize(VfoCompact.MINI.minWidth, VfoCompact.MINI.minHeight);
      _vfoMiniSizedAt = Date.now();
      vfoPopoutWin.setBounds(clampToWorkArea(VfoCompact.miniBounds(settings.vfoMiniPos, saved && isOnScreen(saved) ? saved : b, size, isOnScreen)));
      _vfoCompactNow = true;
    }
    // Opened now, so a restart reopens it even if the app never gets to its
    // tidy quit (the quit path writes the same flag).
    if (!settings.vfoPopoutOpen) { settings.vfoPopoutOpen = true; saveSettings(settings); }
    vfoPopoutWin.show();
    vfoPopoutWin.setMenuBarVisibility(false);
    vfoPopoutWin.loadFile(path.join(appRoot, 'renderer', 'vfo-popout.html'), { query: themeQuery() });
    // The Small VFO's width is the operator's once they drag it; a resize we
    // made ourselves (switching size, the content's own height) is not.
    let _vfoMiniWidthTimer = null;
    vfoPopoutWin.on('resize', () => {
      if (!_vfoCompactNow || Date.now() - _vfoMiniSizedAt < 500) return;
      if (!vfoPopoutWin || vfoPopoutWin.isDestroyed() || vfoPopoutWin.isMaximized()) return;
      settings.vfoMiniWidth = vfoPopoutWin.getBounds().width;
      clearTimeout(_vfoMiniWidthTimer);
      _vfoMiniWidthTimer = setTimeout(() => saveSettings(settings), 800);
    });
    // Remember the place as soon as the operator stops moving or sizing, not
    // only at a tidy close: a crash, an update restart or a profile switch
    // (app.exit) never reaches 'close'. Read when the timer fires, so a size
    // switch in between is already settled and lands in the right size's slot.
    let _vfoPlaceTimer = null;
    const rememberVfoPlaceSoon = () => {
      clearTimeout(_vfoPlaceTimer);
      _vfoPlaceTimer = setTimeout(() => { if (rememberVfoPlace()) saveSettings(settings); }, 700);
    };
    vfoPopoutWin.on('move', rememberVfoPlaceSoon);
    vfoPopoutWin.on('resize', rememberVfoPlaceSoon);
    vfoPopoutWin.webContents.on('did-finish-load', () => { onLoaded(); });
    vfoPopoutWin.on('close', () => {
      clearTimeout(_vfoPlaceTimer);
      if (rememberVfoPlace()) saveSettings(settings);
      _vfoCompactNow = false;
    });
    // "Always on top" kept through the moments Windows drops it: the main
    // window snapping, maximizing or taking focus, monitors changing, sleep
    // (lib/keep-on-top.js; Casey 2026-12-18).
    const { powerMonitor } = require('electron');
    const _vfoKeepOnTopDetach = KeepOnTop.keepOnTop(vfoPopoutWin, () => settings.vfoAlwaysOnTop !== false, /** @type {any[]} */ ([
      ...(win && !win.isDestroyed() ? KeepOnTop.MAIN_WINDOW_EVENTS.map((e) => [win, e]) : []),
      ...KeepOnTop.OWN_WINDOW_EVENTS.map((e) => [vfoPopoutWin, e]),
      ...KeepOnTop.SCREEN_EVENTS.map((e) => [screen, e]),
      ...KeepOnTop.POWER_EVENTS.map((e) => [powerMonitor, e]),
    ]));
    vfoPopoutWin.on('closed', () => {
      _vfoKeepOnTopDetach();
      vfoPopoutWin = null;
      windows.set('vfo', vfoPopoutWin);
      onClosed();
      // Closed by the operator: stays closed next start. Closed by the app
      // quitting: the quit path already wrote whether it was open.
      if (!isAppClosing() && settings.vfoPopoutOpen) { settings.vfoPopoutOpen = false; saveSettings(settings); }
      if (win && !win.isDestroyed()) win.webContents.send('vfo-popout-status', false);
    });
    if (win && !win.isDestroyed()) win.webContents.send('vfo-popout-status', true);
    vfoPopoutWin.webContents.on('before-input-event', (_e, input) => {
      if (input.key === 'F12' && input.type === 'keyDown') vfoPopoutWin.webContents.toggleDevTools();
    });
  });
}

function registerControls() {
  ipcMain.on('vfo-popout-minimize', () => { if (vfoPopoutWin && !vfoPopoutWin.isDestroyed()) vfoPopoutWin.minimize(); });
  ipcMain.on('vfo-popout-maximize', () => {
    if (vfoPopoutWin && !vfoPopoutWin.isDestroyed()) {
      vfoPopoutWin.isMaximized() ? vfoPopoutWin.unmaximize() : vfoPopoutWin.maximize();
    }
  });
  ipcMain.on('vfo-popout-close', () => { if (vfoPopoutWin && !vfoPopoutWin.isDestroyed()) vfoPopoutWin.close(); });

  ipcMain.on('vfo-open-log', () => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('open-log-form');
      win.show();
      win.focus();
    }
  });

  // Mini VFO: the window becomes a strip (VfoCompact.miniSize) and grows back
  // to the size it had (settings.vfoFullSize). The choice is remembered.
  // width = the line's natural width, used until the operator drags their
  // own; fit = forget their width and fit the line again.
  ipcMain.on('vfo-set-compact', (_e, /** @type {any} */ { on, height, save, width, fit } = {}) => {
    const w = vfoPopoutWin;
    if (!w || w.isDestroyed()) return;
    if (w.isMaximized()) w.unmaximize();
    const b = w.getBounds();
    _vfoMiniSizedAt = Date.now();
    let moved = false;
    if (on) {
      // Leaving the Large VFO: keep its place and size for the way back.
      if (!_vfoCompactNow) {
        settings.vfoFullSize = { width: b.width, height: b.height };
        settings.vfoPopoutBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
        moved = true;
      }
      if (fit && settings.vfoMiniWidth) { delete settings.vfoMiniWidth; moved = true; }
      // Only the height follows the content while small; the width is set on the way in.
      const size = _vfoCompactNow && !fit
        ? { width: b.width, height: VfoCompact.miniSize({ height }).height }
        : VfoCompact.miniSize({ width, height, saved: settings.vfoMiniWidth });
      w.setMinimumSize(VfoCompact.MINI.minWidth, VfoCompact.MINI.minHeight);
      // On the way in the strip goes to its own last place; while small it stays put.
      const place = _vfoCompactNow ? { x: b.x, y: b.y, ...size } : clampToWorkArea(VfoCompact.miniBounds(settings.vfoMiniPos, b, size, isOnScreen));
      w.setBounds(place);
    } else if (_vfoCompactNow) {
      // Leaving the Small VFO: keep its place, and the Large VFO goes back to its own.
      settings.vfoMiniPos = { x: b.x, y: b.y };
      moved = true;
      w.setMinimumSize(300, 360);
      w.setBounds(clampToWorkArea(VfoCompact.largeBounds(settings.vfoPopoutBounds || settings.vfoFullSize, b, isOnScreen)));
    }
    _vfoCompactNow = !!on;
    if (save && settings.vfoCompact !== !!on) { settings.vfoCompact = !!on; moved = true; }
    if (moved) saveSettings(settings);
  });

  ipcMain.on('vfo-set-always-on-top', (_e, on) => {
    if (vfoPopoutWin && !vfoPopoutWin.isDestroyed()) vfoPopoutWin.setAlwaysOnTop(on);
    settings.vfoAlwaysOnTop = on;
    saveSettings(settings);
  });

  ipcMain.on('vfo-popout-theme', (_e, theme) => {
    if (vfoPopoutWin && !vfoPopoutWin.isDestroyed()) vfoPopoutWin.webContents.send('vfo-popout-theme', theme);
  });
}

return { register };
};
