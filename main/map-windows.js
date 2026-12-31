// The pop-out map and the propagation map: their windows, and what the main window relays to them.
const path = require('path');

module.exports = function startMapWindows({
  appRoot, ipcMain, BrowserWindow, windows, windowLook, currentRbnSpots, currentPskrMapSpots, sendPropStatus,
}) {
const { rememberWindowPlace, getIconPath, windowFrame, themeQuery, getThemeWindowBg } = windowLook;
let win = null;
windows.watch('main', (w) => { win = w; });
let popoutWin = null; // pop-out map window
let propPopoutWin = null;    // pop-out propagation map window

// Both are called by main.js at start, each where its handlers have always been registered.
function register() {
  // --- Pop-out Map Window ---
  ipcMain.on('popout-map-open', () => {
    if (popoutWin && !popoutWin.isDestroyed()) {
      popoutWin.focus();
      return;
    }

    const isMac = process.platform === 'darwin';
    popoutWin = new BrowserWindow({
      minWidth: 360, minHeight: 300, // never smaller than its own controls (N0KAH 2026-10-24)
      width: 800,
      height: 600,
      title: 'POTACAT Map',
      backgroundColor: getThemeWindowBg(),
      show: false,
      ...windowFrame(),
      icon: getIconPath(),
      webPreferences: {
        preload: path.join(appRoot, 'preload-popout.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    windows.set('map', popoutWin);

    rememberWindowPlace(popoutWin, 'mapPopoutBounds', { minWidth: 360, minHeight: 300 });
    popoutWin.show();

    popoutWin.setMenuBarVisibility(false);
    popoutWin.loadFile(path.join(appRoot, 'renderer', 'map-popout.html'), { query: themeQuery() });


    popoutWin.on('closed', () => {
      popoutWin = null;
      windows.set('map', popoutWin);
      if (win && !win.isDestroyed()) {
        win.webContents.send('popout-map-status', false);
      }
    });

    popoutWin.webContents.on('did-finish-load', () => {
      if (win && !win.isDestroyed()) {
        win.webContents.send('popout-map-status', true);
      }
    });

    // F12 opens DevTools in pop-out
    popoutWin.webContents.on('before-input-event', (_e, input) => {
      if (input.key === 'F12' && input.type === 'keyDown') {
        popoutWin.webContents.toggleDevTools();
      }
    });
  });

  ipcMain.on('popout-map-close', () => {
    if (popoutWin && !popoutWin.isDestroyed()) popoutWin.close();
  });

  // Relay filtered spots from main renderer to pop-out
  ipcMain.on('popout-map-spots', (_e, data) => {
    if (popoutWin && !popoutWin.isDestroyed()) {
      popoutWin.webContents.send('popout-spots', data);
    }
  });

  // Relay tune arc from main renderer to pop-out
  ipcMain.on('popout-map-tune-arc', (_e, data) => {
    if (popoutWin && !popoutWin.isDestroyed()) {
      popoutWin.webContents.send('popout-tune-arc', data);
    }
  });

  // Relay home position updates to pop-out
  ipcMain.on('popout-map-home', (_e, data) => {
    if (popoutWin && !popoutWin.isDestroyed()) {
      popoutWin.webContents.send('popout-home', data);
    }
  });

  // --- Propagation map pop-out ---
  ipcMain.on('prop-popout-open', () => {
    if (propPopoutWin && !propPopoutWin.isDestroyed()) {
      propPopoutWin.focus();
      return;
    }

    const isMac = process.platform === 'darwin';
    propPopoutWin = new BrowserWindow({
      minWidth: 480, minHeight: 360, // never smaller than its own controls (N0KAH 2026-10-24)
      width: 900,
      height: 650,
      title: 'POTACAT — Propagation',
      backgroundColor: getThemeWindowBg(),
      show: false,
      ...windowFrame(),
      icon: getIconPath(),
      webPreferences: {
        preload: path.join(appRoot, 'preload-prop-popout.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    windows.set('prop', propPopoutWin);

    rememberWindowPlace(propPopoutWin, 'propPopoutBounds', { minWidth: 480, minHeight: 360 });
    propPopoutWin.show();
    propPopoutWin.setMenuBarVisibility(false);
    propPopoutWin.loadFile(path.join(appRoot, 'renderer', 'prop-popout.html'), { query: themeQuery() });


    propPopoutWin.on('closed', () => {
      propPopoutWin = null;
      windows.set('prop', propPopoutWin);
      if (win && !win.isDestroyed()) {
        win.webContents.send('prop-popout-status', false);
      }
    });

    propPopoutWin.webContents.on('did-finish-load', () => {
      if (win && !win.isDestroyed()) {
        win.webContents.send('prop-popout-status', true);
      }
      // Send current data to pop-out
      if (currentRbnSpots().length > 0) propPopoutWin.webContents.send('rbn-spots', currentRbnSpots());
      if (currentPskrMapSpots().length > 0) propPopoutWin.webContents.send('pskr-map-spots', currentPskrMapSpots());
      sendPropStatus();
    });

    propPopoutWin.webContents.on('before-input-event', (_e, input) => {
      if (input.key === 'F12' && input.type === 'keyDown') {
        propPopoutWin.webContents.toggleDevTools();
      }
    });
  });

  ipcMain.on('prop-popout-minimize', () => { if (propPopoutWin && !propPopoutWin.isDestroyed()) propPopoutWin.minimize(); });
  ipcMain.on('prop-popout-maximize', () => {
    if (propPopoutWin && !propPopoutWin.isDestroyed()) {
      propPopoutWin.isMaximized() ? propPopoutWin.unmaximize() : propPopoutWin.maximize();
    }
  });
  ipcMain.on('prop-popout-close', () => { if (propPopoutWin && !propPopoutWin.isDestroyed()) propPopoutWin.close(); });
}

function registerMapControls() {
  // Relay theme changes to pop-out
  ipcMain.on('popout-map-theme', (_e, theme) => {
    if (popoutWin && !popoutWin.isDestroyed()) {
      popoutWin.webContents.send('popout-theme', theme);
    }
  });

  // Pop-out window controls
  ipcMain.on('popout-minimize', () => { if (popoutWin) popoutWin.minimize(); });
  ipcMain.on('popout-maximize', () => {
    if (!popoutWin) return;
    if (popoutWin.isMaximized()) popoutWin.unmaximize();
    else popoutWin.maximize();
  });
  ipcMain.on('popout-close', () => { if (popoutWin) popoutWin.close(); });

  // Relay log dialog request from pop-out to main renderer
  ipcMain.on('popout-open-log', (_e, spot) => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('popout-open-log', spot);
      win.focus();
    }
  });
}

return { register, registerMapControls };
};
