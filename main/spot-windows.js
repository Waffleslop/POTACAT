// The Spots window and the DX Cluster window.
const path = require('path');

module.exports = function startSpotWindows({
  appRoot, ipcMain, BrowserWindow, windows, windowLook, spotsNow, getClusterNodeList,
}) {
const { rememberWindowPlace, getIconPath, windowFrame, themeQuery, getThemeWindowBg } = windowLook;
let win = null;
windows.watch('main', (w) => { win = w; });
let spotsPopoutWin = null; // pop-out spots window (activator mode)
let clusterPopoutWin = null; // pop-out DX cluster terminal window

// Called by main.js at start, where these handlers have always been registered.
function register() {
  registerSpots();
  registerCluster();
}

function registerSpots() {
  // --- Spots Pop-out Window ---
  ipcMain.on('spots-popout-open', () => {
    if (spotsPopoutWin && !spotsPopoutWin.isDestroyed()) {
      spotsPopoutWin.focus();
      return;
    }

    const isMac = process.platform === 'darwin';
    spotsPopoutWin = new BrowserWindow({
      minWidth: 480, minHeight: 300, // never smaller than its own controls (N0KAH 2026-10-24)
      width: 900,
      height: 500,
      title: 'POTACAT Spots',
      backgroundColor: getThemeWindowBg(),
      show: false,
      ...windowFrame(),
      icon: getIconPath(),
      webPreferences: {
        preload: path.join(appRoot, 'preload-spots-popout.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    windows.set('spots', spotsPopoutWin);

    rememberWindowPlace(spotsPopoutWin, 'spotsPopoutBounds', { minWidth: 480, minHeight: 300 });
    spotsPopoutWin.show();

    spotsPopoutWin.setMenuBarVisibility(false);
    spotsPopoutWin.loadFile(path.join(appRoot, 'renderer', 'spots-popout.html'), { query: themeQuery() });


    spotsPopoutWin.on('closed', () => {
      spotsPopoutWin = null;
      windows.set('spots', spotsPopoutWin);
      if (win && !win.isDestroyed()) {
        win.webContents.send('spots-popout-status', false);
      }
    });

    spotsPopoutWin.webContents.on('did-finish-load', () => {
      // Send current spots immediately
      spotsPopoutWin.webContents.send('spots-popout-data', spotsNow());
      if (win && !win.isDestroyed()) {
        win.webContents.send('spots-popout-status', true);
      }
    });

    // F12 opens DevTools in pop-out
    spotsPopoutWin.webContents.on('before-input-event', (_e, input) => {
      if (input.key === 'F12' && input.type === 'keyDown') {
        spotsPopoutWin.webContents.toggleDevTools();
      }
    });
  });

  // Spots pop-out window controls
  ipcMain.on('spots-popout-minimize', () => { if (spotsPopoutWin) spotsPopoutWin.minimize(); });
  ipcMain.on('spots-popout-maximize', () => {
    if (!spotsPopoutWin) return;
    if (spotsPopoutWin.isMaximized()) spotsPopoutWin.unmaximize();
    else spotsPopoutWin.maximize();
  });
  ipcMain.on('spots-popout-close', () => { if (spotsPopoutWin) spotsPopoutWin.close(); });

  // Relay theme to spots pop-out
  ipcMain.on('spots-popout-theme', (_e, theme) => {
    if (spotsPopoutWin && !spotsPopoutWin.isDestroyed()) {
      spotsPopoutWin.webContents.send('spots-popout-theme', theme);
    }
  });

  // Relay log dialog request from spots pop-out to main renderer
  ipcMain.on('spots-popout-open-log', (_e, spot) => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('popout-open-log', spot);
      win.focus();
    }
  });
}

function registerCluster() {
  // --- DX Cluster Terminal Pop-out ---
  ipcMain.on('cluster-popout-open', () => {
    if (clusterPopoutWin && !clusterPopoutWin.isDestroyed()) {
      clusterPopoutWin.focus();
      return;
    }

    const isMac = process.platform === 'darwin';
    clusterPopoutWin = new BrowserWindow({
      minWidth: 420, minHeight: 260, // never smaller than its own controls (N0KAH 2026-10-24)
      width: 700,
      height: 450,
      title: 'DX Cluster Terminal',
      backgroundColor: getThemeWindowBg(),
      show: false,
      ...windowFrame(),
      icon: getIconPath(),
      webPreferences: {
        preload: path.join(appRoot, 'preload-cluster-popout.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    windows.set('cluster', clusterPopoutWin);

    rememberWindowPlace(clusterPopoutWin, 'clusterPopoutBounds', { minWidth: 420, minHeight: 260 });
    clusterPopoutWin.show();

    clusterPopoutWin.setMenuBarVisibility(false);
    clusterPopoutWin.loadFile(path.join(appRoot, 'renderer', 'cluster-popout.html'), { query: themeQuery() });


    clusterPopoutWin.on('closed', () => {
      clusterPopoutWin = null;
      windows.set('cluster', clusterPopoutWin);
      if (win && !win.isDestroyed()) {
        win.webContents.send('cluster-popout-status', false);
      }
    });

    clusterPopoutWin.webContents.on('did-finish-load', () => {
      // Send current node list
      clusterPopoutWin.webContents.send('cluster-popout-nodes', getClusterNodeList());
      if (win && !win.isDestroyed()) {
        win.webContents.send('cluster-popout-status', true);
      }
    });

    // F12 opens DevTools in pop-out
    clusterPopoutWin.webContents.on('before-input-event', (_e, input) => {
      if (input.key === 'F12' && input.type === 'keyDown') {
        clusterPopoutWin.webContents.toggleDevTools();
      }
    });
  });

  // Cluster pop-out window controls
  ipcMain.on('cluster-popout-minimize', () => { if (clusterPopoutWin) clusterPopoutWin.minimize(); });
  ipcMain.on('cluster-popout-maximize', () => {
    if (!clusterPopoutWin) return;
    if (clusterPopoutWin.isMaximized()) clusterPopoutWin.unmaximize();
    else clusterPopoutWin.maximize();
  });
  ipcMain.on('cluster-popout-close', () => { if (clusterPopoutWin) clusterPopoutWin.close(); });

  // Relay theme to cluster pop-out
  ipcMain.on('cluster-popout-theme', (_e, theme) => {
    if (clusterPopoutWin && !clusterPopoutWin.isDestroyed()) {
      clusterPopoutWin.webContents.send('cluster-popout-theme', theme);
    }
  });
}

return { register };
};
