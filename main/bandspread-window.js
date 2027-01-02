// The Bandspread window: open and close, and what the main window relays to it.
const path = require('path');

// ownPanadapterSpots gives null while the panadapter follows the table.
module.exports = function startBandspreadWindow({
  appRoot, ipcMain, BrowserWindow, windows, windowLook, dialView, scopeState, ownPanadapterSpots, onClosed,
}) {
const { rememberWindowPlace, getIconPath, windowFrame, themeQuery, getThemeWindowBg } = windowLook;
let win = null;
windows.watch('main', (w) => { win = w; });
let bandspreadPopoutWin = null; // pop-out bandspread window

// Called by main.js at start, where these handlers have always been registered.
function register() {
  // --- Bandspread Pop-out ---
  ipcMain.on('bandspread-popout-open', () => {
    if (bandspreadPopoutWin && !bandspreadPopoutWin.isDestroyed()) {
      bandspreadPopoutWin.focus();
      return;
    }
    const isMac = process.platform === 'darwin';
    bandspreadPopoutWin = new BrowserWindow({
      minWidth: 480, minHeight: 240, // never smaller than its own controls (N0KAH 2026-10-24)
      width: 900,
      height: 320,
      title: 'Bandspread',
      backgroundColor: getThemeWindowBg(),
      show: false,
      ...windowFrame(),
      icon: getIconPath(),
      webPreferences: {
        preload: path.join(appRoot, 'preload-bandspread-popout.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    windows.set('bandspread', bandspreadPopoutWin);
    // #252: the same rule as the Band Scope. Its own code never saved while
    // maximized, so the monitor it was maximized on was forgotten.
    rememberWindowPlace(bandspreadPopoutWin, 'bandspreadPopoutBounds', { minWidth: 480, minHeight: 240 });
    bandspreadPopoutWin.show();
    bandspreadPopoutWin.setMenuBarVisibility(false);
    bandspreadPopoutWin.loadFile(path.join(appRoot, 'renderer', 'bandspread-popout.html'), { query: themeQuery() });

    bandspreadPopoutWin.on('closed', () => {
      bandspreadPopoutWin = null;
      windows.set('bandspread', bandspreadPopoutWin);
      onClosed();
      if (win && !win.isDestroyed()) {
        win.webContents.send('bandspread-popout-status', false);
      }
    });
    bandspreadPopoutWin.webContents.on('did-finish-load', () => {
      const themePayload = themeQuery();
      bandspreadPopoutWin.webContents.send('bandspread-popout-theme', themePayload);
      // Whether the active rig has a scope: the window shows its Scope toggle only then.
      bandspreadPopoutWin.webContents.send('scope-state', scopeState());
      // Tell the main renderer the popout is up so it can push the filtered
      // view (spots + active band) immediately. We no longer push an initial
      // unfiltered snapshot from main — the renderer is the source of truth.
      if (win && !win.isDestroyed()) {
        win.webContents.send('bandspread-popout-status', true);
      }
      // Also push the current frequency right away so the cursor draws on
      // first paint, instead of waiting for the next CAT poll.
      if (typeof dialView.hz() === 'number' && dialView.hz() > 0) {
        bandspreadPopoutWin.webContents.send('bandspread-popout-freq', dialView.hz() / 1000);
      }
      if (typeof dialView.mode() === 'string' && dialView.mode()) {
        bandspreadPopoutWin.webContents.send('bandspread-popout-mode', dialView.mode());
      }
    });
    bandspreadPopoutWin.webContents.on('before-input-event', (_e, input) => {
      if (input.key === 'F12' && input.type === 'keyDown') {
        bandspreadPopoutWin.webContents.toggleDevTools();
      }
    });
  });

  ipcMain.on('bandspread-popout-minimize', () => { if (bandspreadPopoutWin) bandspreadPopoutWin.minimize(); });
  ipcMain.on('bandspread-popout-maximize', () => {
    if (!bandspreadPopoutWin) return;
    if (bandspreadPopoutWin.isMaximized()) bandspreadPopoutWin.unmaximize();
    else bandspreadPopoutWin.maximize();
  });
  ipcMain.on('bandspread-popout-close', () => { if (bandspreadPopoutWin) bandspreadPopoutWin.close(); });

  ipcMain.on('bandspread-popout-theme', (_e, theme) => {
    if (bandspreadPopoutWin && !bandspreadPopoutWin.isDestroyed()) {
      bandspreadPopoutWin.webContents.send('bandspread-popout-theme', theme);
    }
  });

  // Forwards the main window's filtered spot list + active-band hint to the
  // bandspread popout. The popout used to receive raw `spots` and run its own
  // (frequency-only) filter, which meant disabled sources / age limits / mode
  // filters / watchlist all leaked into the bandspread.
  ipcMain.on('bandspread-popout-push', (_e, payload) => {
    if (bandspreadPopoutWin && !bandspreadPopoutWin.isDestroyed()) {
      // When the operator has chosen an independent panadapter source set,
      // substitute the renderer's table-filtered payload with the
      // panadapter allowlist so DX-only-panadapter / POTA-only-table
      // setups actually behave that way for the bandspread too.
      const panaSpots = ownPanadapterSpots();
      if (panaSpots) {
        payload = Object.assign({}, payload || {}, { spots: panaSpots });
      }
      bandspreadPopoutWin.webContents.send('bandspread-popout-view', payload);
    }
  });

  // Bandspread-side click-to-tune sends the spot here so the main window can
  // mark it as the active tuned spot — same highlight + scroll behavior as
  // clicking the freq cell in Table View.
  ipcMain.on('bandspread-popout-tuned-spot', (_e, payload) => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('bandspread-tuned-spot', payload);
    }
  });
}

return { register };
};
