// The APRS window: open and close, its buttons, and what it remembers of its map.
const path = require('path');
const AprsMap = require('../lib/aprs-map');                 // the map's saved view (centre and zoom), cleaned before it is kept
const AprsWindowState = require('../lib/aprs-window-state'); // the "Show the last" choices

// Listening, beacons and messages stay in main.js. onClosing comes first when the window closes: a beacon on the air stops at once.
module.exports = function startAprsWindow({
  appRoot, ipcMain, BrowserWindow, windows, windowLook, settingsOwner, saveSettings, onOpened, onClosing, onClosed,
}) {
const { rememberWindowPlace, getIconPath, windowFrame, themeQuery, getThemeWindowBg } = windowLook;
let settings = null;
settingsOwner.watch((s) => { settings = s; });
let aprsWin = null;             // More > APRS

// Called by main.js at start, where these handlers have always been registered.
function register() {
  ipcMain.on('aprs-popout-open', () => {
    if (aprsWin && !aprsWin.isDestroyed()) { aprsWin.focus(); return; }
    const isMac = process.platform === 'darwin'; // #866: main.js has no file-wide isMac (each function declares its own)
    aprsWin = new BrowserWindow({
      minWidth: 640, minHeight: 400,
      width: 1280, height: 860, title: 'APRS', // the approved layout's size; a saved place wins (rememberWindowPlace)
      backgroundColor: getThemeWindowBg(),
      ...windowFrame(), // #866: plain frame:false left a Mac with no way to close it
      icon: getIconPath(),
      webPreferences: { preload: path.join(appRoot, 'preload-aprs-popout.js'), contextIsolation: true, nodeIntegration: false },
    });
    windows.set('aprs', aprsWin);
    rememberWindowPlace(aprsWin, 'aprsPopoutBounds', { minWidth: 640, minHeight: 400 });
    onOpened();
    aprsWin.setMenuBarVisibility(false);
    aprsWin.loadFile(path.join(appRoot, 'renderer', 'aprs-popout.html'), { query: themeQuery() });
    aprsWin.on('closed', () => {
      onClosing();
      aprsWin = null;
      windows.set('aprs', aprsWin);
      onClosed();
    });
    aprsWin.webContents.on('before-input-event', (_e, input) => {
      if (input.key === 'F12' && input.type === 'keyDown') aprsWin.webContents.toggleDevTools();
    });
  });
  // "Show the last" (15 min to 6 h) for the window's list and map, per profile.
  // The window filters its own store; APRS-IS and ECHOCAT are not touched.
  ipcMain.on('aprs-set-show-last', (_e, min) => {
    settings.aprsShowLastMin = AprsWindowState.normShowLast(min);
    saveSettings(settings);
  });
  // The map's centre and zoom (the window sends it, debounced, after a move); restored on every open.
  ipcMain.on('aprs-map-view', (_e, v) => {
    const view = AprsMap.cleanView(v);
    if (!view || AprsMap.sameView(settings.aprsMapView, view)) return;
    settings.aprsMapView = view;
    saveSettings(settings);
  });
  ipcMain.on('aprs-popout-minimize', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) w.minimize(); });
  ipcMain.on('aprs-popout-maximize', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) { w.isMaximized() ? w.unmaximize() : w.maximize(); } });
  ipcMain.on('aprs-popout-close', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) w.close(); });
}

return { register };
};
