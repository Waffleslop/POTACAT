// The Logbook window (the QSO pop-out). Reading and writing the log is not done here.
const path = require('path');

module.exports = function startLogbookWindow({
  appRoot, ipcMain, BrowserWindow, windows, windowLook, getFreqHz, sendCatLog,
}) {
const { rememberWindowPlace, getIconPath, windowFrame, themeQuery, getThemeWindowBg } = windowLook;
let win = null;
windows.watch('main', (w) => { win = w; });
let qsoPopoutWin = null; // pop-out QSO log window

// Both are called by main.js at start, each where its handlers have always been registered.
function register() {
  // --- QSO Pop-out window ---
  ipcMain.on('qso-popout-open', () => {
    if (qsoPopoutWin && !qsoPopoutWin.isDestroyed()) {
      // Self-heal a zombie window: if ready-to-show never fired (K4PEZ
      // v1.9.4 — Logbook button dead after a JTCAT session until app
      // relaunch), the window exists but was never shown, and focus()
      // alone won't surface it.
      if (qsoPopoutWin.isMinimized()) qsoPopoutWin.restore();
      if (!qsoPopoutWin.isVisible()) {
        sendCatLog('[Logbook] pop-out existed but was not visible — forcing show (ready-to-show was missed)');
        qsoPopoutWin.show();
      }
      qsoPopoutWin.focus();
      return;
    }

    const isMac = process.platform === 'darwin';
    qsoPopoutWin = new BrowserWindow({
      minWidth: 560, minHeight: 360, // never smaller than its own controls (N0KAH 2026-10-24)
      width: 900,
      height: 600,
      title: 'POTACAT Logbook',
      show: false,
      backgroundColor: getThemeWindowBg(),
      ...windowFrame(),
      icon: getIconPath(),
      webPreferences: {
        preload: path.join(appRoot, 'preload-qso-popout.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    windows.set('logbook', qsoPopoutWin);

    rememberWindowPlace(qsoPopoutWin, 'qsoPopoutBounds', { minWidth: 560, minHeight: 360 });

    qsoPopoutWin.setMenuBarVisibility(false);
    qsoPopoutWin.loadFile(path.join(appRoot, 'renderer', 'qso-popout.html'), { query: themeQuery() });
    // Show only once the page has painted, so the user never sees the empty
    // (white) window surface flash before the dark theme loads. Pair with the
    // backgroundColor above as a belt-and-suspenders guard. (N3VD)
    //
    // ready-to-show is NOT guaranteed on Windows — after a GPU-heavy
    // session (JTCAT waterfall/audio) the hidden window's first paint can
    // be skipped and the event never fires, leaving an invisible zombie
    // that eats every later Logbook click (K4PEZ v1.9.4). Fall back to a
    // timer; backgroundColor already prevents the white flash in that path.
    const showQsoPopout = () => {
      if (qsoPopoutWin && !qsoPopoutWin.isDestroyed() && !qsoPopoutWin.isVisible()) qsoPopoutWin.show();
    };
    qsoPopoutWin.once('ready-to-show', showQsoPopout);
    const qsoShowFallback = setTimeout(() => {
      if (qsoPopoutWin && !qsoPopoutWin.isDestroyed() && !qsoPopoutWin.isVisible()) {
        sendCatLog('[Logbook] ready-to-show never fired — showing pop-out via fallback timer');
        showQsoPopout();
      }
    }, 1500);
    qsoPopoutWin.on('closed', () => clearTimeout(qsoShowFallback));


    qsoPopoutWin.on('closed', () => {
      qsoPopoutWin = null;
      windows.set('logbook', qsoPopoutWin);
      if (win && !win.isDestroyed()) {
        win.webContents.send('qso-popout-status', false);
      }
    });

    qsoPopoutWin.webContents.on('did-finish-load', () => {
      if (win && !win.isDestroyed()) {
        win.webContents.send('qso-popout-status', true);
      }
      // Push current rig frequency immediately so "+ New QSO" can
      // auto-fill the Freq field on the very first click — otherwise
      // the user has to wait for the next cat-frequency tick (~1s) to
      // populate the cache.
      const _currentFreqHz = getFreqHz();
      if (typeof _currentFreqHz === 'number' && _currentFreqHz > 0) {
        qsoPopoutWin.webContents.send('cat-frequency', _currentFreqHz);
      }
    });

    // F12 opens DevTools in pop-out
    qsoPopoutWin.webContents.on('before-input-event', (_e, input) => {
      if (input.key === 'F12' && input.type === 'keyDown') {
        qsoPopoutWin.webContents.toggleDevTools();
      }
    });
  });

  // QSO pop-out window controls
  ipcMain.on('qso-popout-minimize', () => { if (qsoPopoutWin) qsoPopoutWin.minimize(); });
  ipcMain.on('qso-popout-maximize', () => {
    if (!qsoPopoutWin) return;
    if (qsoPopoutWin.isMaximized()) qsoPopoutWin.unmaximize();
    else qsoPopoutWin.maximize();
  });
  ipcMain.on('qso-popout-close', () => { if (qsoPopoutWin) qsoPopoutWin.close(); });

  // Open the QSO pop-out (logbook) and set its search input to a callsign.
  // Used by "View all in Logbook →" link in the ragchew log pop-out.
  ipcMain.on('qso-popout-search-call', (_e, call) => {
    const search = String(call || '').trim();
    if (!search) return;
    const fire = () => {
      if (qsoPopoutWin && !qsoPopoutWin.isDestroyed()) {
        qsoPopoutWin.webContents.send('qso-popout-set-search', search);
      }
    };
    if (qsoPopoutWin && !qsoPopoutWin.isDestroyed()) {
      qsoPopoutWin.focus();
      fire();
    } else {
      ipcMain.emit('qso-popout-open');
      // Window's renderer needs to load before it can accept the search msg.
      setTimeout(fire, 600);
    }
  });

  // Open the Logbook filtered to a date range (#1239: "Open today in the
  // Logbook" from the QSOs-today panel). from/to are the date inputs' YYYY-MM-DD.
  ipcMain.on('qso-popout-open-dates', (_e, range) => {
    const from = String((range && range.from) || '');
    const to = String((range && range.to) || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return;
    const fire = () => {
      if (qsoPopoutWin && !qsoPopoutWin.isDestroyed()) qsoPopoutWin.webContents.send('qso-popout-set-dates', { from, to });
    };
    if (qsoPopoutWin && !qsoPopoutWin.isDestroyed()) {
      ipcMain.emit('qso-popout-open'); // restores and shows it if it was hidden
      fire();
    } else {
      ipcMain.emit('qso-popout-open');
      if (qsoPopoutWin && !qsoPopoutWin.isDestroyed()) qsoPopoutWin.webContents.once('did-finish-load', fire);
    }
  });
}

function registerTheme() {
  // Relay theme to QSO pop-out
  ipcMain.on('qso-popout-theme', (_e, theme) => {
    if (qsoPopoutWin && !qsoPopoutWin.isDestroyed()) {
      qsoPopoutWin.webContents.send('qso-popout-theme', theme);
    }
  });
}

return { register, registerTheme };
};
