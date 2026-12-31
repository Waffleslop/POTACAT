// The Log QSO window (Ctrl+L). Saving a contact, and a contact under review, stay in main.js.
const path = require('path');

module.exports = function startLogWindow({
  appRoot, ipcMain, BrowserWindow, windows, windowLook, clusterClients, isQuiet, onClosed,
}) {
const { rememberWindowPlace, getIconPath, windowFrame, themeQuery, getThemeWindowBg } = windowLook;
let win = null;
windows.watch('main', (w) => { win = w; });
let logPopoutWin = null;     // pop-out Log QSO window (W9TEF "ragchew logger" feature)

// The three are called by main.js at start, each where its handlers have always been registered.
function register() {
  // ── Ragchew log pop-out (Ctrl+L) ──────────────────────────────────────
  ipcMain.on('log-popout-open', (_e, prefill) => {
    const quiet = isQuiet();
    if (logPopoutWin && !logPopoutWin.isDestroyed()) {
      if (quiet) { logPopoutWin.showInactive(); logPopoutWin.moveTop(); } else logPopoutWin.focus();
      // Re-send prefill so the open form picks up the latest CAT freq/mode
      // even if the user is reopening from a different state.
      if (prefill) logPopoutWin.webContents.send('log-popout-prefill', prefill);
      return;
    }
    const isMac = process.platform === 'darwin';
    logPopoutWin = new BrowserWindow({
      width: 540,
      height: 740,
      // Loosened min size (W9TEF 2026-05-07): the form now flex-wraps so a
      // 360-wide column is usable. minHeight still has to clear the title bar
      // + callsign row + a couple form rows so the user can see what they're
      // typing.
      minWidth: 360,
      minHeight: 420,
      title: 'Log QSO',
      backgroundColor: getThemeWindowBg(),
      show: false,
      ...windowFrame(),
      icon: getIconPath(),
      webPreferences: {
        preload: path.join(appRoot, 'preload-log-popout.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    windows.set('log', logPopoutWin);
    rememberWindowPlace(logPopoutWin, 'logPopoutBounds', { minWidth: 360, minHeight: 420 });
    if (quiet) logPopoutWin.showInactive(); else logPopoutWin.show();
    logPopoutWin.setMenuBarVisibility(false);
    logPopoutWin.loadFile(path.join(appRoot, 'renderer', 'log-popout.html'), { query: themeQuery() });

    logPopoutWin.on('closed', () => {
      logPopoutWin = null;
      windows.set('log', logPopoutWin);
      onClosed();
    });

    logPopoutWin.webContents.on('did-finish-load', () => {
      if (!logPopoutWin || logPopoutWin.isDestroyed()) return;
      // Tell the main window this surface exists: a spot's Log button routes
      // here instead of opening the in-window overlay when it does (W9TEF —
      // he keeps this window on a second screen and clicking Log gave him a
      // second, redundant form).
      if (win && !win.isDestroyed()) win.webContents.send('log-popout-status', true);
      // Send theme + prefill once the renderer is ready.
      logPopoutWin.webContents.send('log-popout-theme', themeQuery());
      if (prefill) logPopoutWin.webContents.send('log-popout-prefill', prefill);
      // Replay current cluster status so the DX-spot toggle hydrates on
      // open without waiting for the next status broadcast.
      const nodes = [];
      for (const [id, entry] of clusterClients) {
        nodes.push({ id, name: entry.nodeConfig.name, host: entry.nodeConfig.host, connected: entry.client.connected });
      }
      logPopoutWin.webContents.send('cluster-status', { nodes });
    });

    // F12 toggles DevTools, mirroring other pop-outs.
    logPopoutWin.webContents.on('before-input-event', (_e2, input) => {
      if (input.key === 'F12' && input.type === 'keyDown') {
        logPopoutWin.webContents.toggleDevTools();
      }
    });
  });
}

function registerControls() {
  // Frameless window controls for the log pop-out.
  ipcMain.on('log-popout-minimize', () => { if (logPopoutWin) logPopoutWin.minimize(); });
  ipcMain.on('log-popout-close', () => { if (logPopoutWin) logPopoutWin.close(); });
}

function registerTheme() {
  // Theme relay — fired by app.js whenever the user toggles light mode.
  ipcMain.on('log-popout-theme', (_e, theme) => {
    if (logPopoutWin && !logPopoutWin.isDestroyed()) {
      logPopoutWin.webContents.send('log-popout-theme', theme);
    }
  });
}

return { register, registerControls, registerTheme };
};
