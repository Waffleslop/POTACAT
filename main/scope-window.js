// The Band Scope window: open and close, its theme and its buttons.
const path = require('path');

// onLoaded sends the open window its spots and starts the scope; onClosed stops it when nobody else watches.
module.exports = function startScopeWindow({
  appRoot, ipcMain, BrowserWindow, windows, windowLook, onLoaded, onClosed,
}) {
const { rememberWindowPlace, getIconPath, windowFrame, themeQuery, getThemeWindowBg } = windowLook;
let scopePopoutWin = null;   // pop-out Band Scope window (the FT-710's own spectrum over USB)

// Called by main.js at start, where these handlers have always been registered. Gives back what opens the window.
function register() {
  // --- Band Scope pop-out (the FT-710's own spectrum over USB) ---
  const open = () => {
    if (scopePopoutWin && !scopePopoutWin.isDestroyed()) { scopePopoutWin.focus(); return; }
    const isMac = process.platform === 'darwin';
    scopePopoutWin = new BrowserWindow({
      minWidth: 480, minHeight: 300, // never smaller than its own controls (N0KAH 2026-10-24)
      width: 1000,
      height: 640,
      title: 'POTACAT — Band Scope',
      backgroundColor: getThemeWindowBg(),
      show: false,
      ...windowFrame(),
      icon: getIconPath(),
      webPreferences: {
        preload: path.join(appRoot, 'preload-scope-popout.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    windows.set('scope', scopePopoutWin);
    // #252: opens where it was, on the monitor it was on, and saves on move and
    // resize. Its own code saved only at close and never while maximized, so a
    // scope kept maximized on a second or third monitor came back on the first.
    rememberWindowPlace(scopePopoutWin, 'scopePopoutBounds', { minWidth: 480, minHeight: 300 });
    scopePopoutWin.show();
    scopePopoutWin.setMenuBarVisibility(false);
    scopePopoutWin.loadFile(path.join(appRoot, 'renderer', 'scope-popout.html'), { query: themeQuery() });
    scopePopoutWin.on('closed', () => {
      scopePopoutWin = null;
      windows.set('scope', scopePopoutWin);
      onClosed();
    });
    scopePopoutWin.webContents.on('did-finish-load', () => {
      if (!scopePopoutWin || scopePopoutWin.isDestroyed()) return;
      scopePopoutWin.webContents.send('scope-popout-theme', themeQuery());
      onLoaded();
    });
    scopePopoutWin.webContents.on('before-input-event', (_e, input) => {
      if (input.key === 'F12' && input.type === 'keyDown') scopePopoutWin.webContents.toggleDevTools();
    });
  };

  ipcMain.on('scope-popout-open', () => open());
  ipcMain.on('scope-popout-theme', (_e, theme) => {
    if (scopePopoutWin && !scopePopoutWin.isDestroyed()) scopePopoutWin.webContents.send('scope-popout-theme', theme);
  });
  ipcMain.on('scope-popout-close', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) w.close(); });
  ipcMain.on('scope-popout-minimize', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) w.minimize(); });
  ipcMain.on('scope-popout-maximize', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) { if (w.isMaximized()) w.unmaximize(); else w.maximize(); } });
  return open;
}

return { register };
};
