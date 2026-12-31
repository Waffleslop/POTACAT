// The pairing window (QR code) and the window that asks Approve or Deny. Who may pair is decided by lib/remote-server.js.
const path = require('path');

module.exports = function startPairWindows({
  appRoot, ipcMain, BrowserWindow, windows, windowLook, onRemoteServer, getRemoteServer, sendCatLog,
}) {
const { rememberWindowPlace, getIconPath, windowFrame, themeQuery, getThemeWindowBg } = windowLook;
let win = null;
windows.watch('main', (w) => { win = w; });
let pairPopoutWin = null;    // pop-out ECHOCAT pairing QR window
let pairRequestPopoutWin = null; // tap-to-pair Approve/Deny popout

// Tap-to-pair Approve/Deny popout. RemoteServer emits 'pair-request'
// when a phone POSTs /api/pair-request; this opens a small
// alwaysOnTop window with the device name + countdown + buttons.
// Also pulls the main window forward and fires an Electron
// notification as a fallback when POTACAT is minimized so the
// operator actually sees the request.
function _openPairRequestPopout(req) {
  if (pairRequestPopoutWin && !pairRequestPopoutWin.isDestroyed()) {
    // Same zombie-window self-heal as the Logbook pop-out: if
    // ready-to-show never fired, the window exists but is invisible.
    if (pairRequestPopoutWin.isMinimized()) pairRequestPopoutWin.restore();
    if (!pairRequestPopoutWin.isVisible()) pairRequestPopoutWin.show();
    pairRequestPopoutWin.focus();
    pairRequestPopoutWin.webContents.send('pair-request', req);
    return;
  }
  const isMac = process.platform === 'darwin';
  pairRequestPopoutWin = new BrowserWindow({
    minWidth: 340, minHeight: 540, // room for the six-digit number; never smaller than its own controls (N0KAH 2026-10-24)
    width: 420,
    height: 580,
    title: 'POTACAT — Pair request',
    show: false,
    backgroundColor: getThemeWindowBg(),
    resizable: false,
    alwaysOnTop: true,
    ...windowFrame(),
    icon: getIconPath(),
    webPreferences: {
      preload: path.join(appRoot, 'preload-pair-request-popout.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  windows.set('pairRequest', pairRequestPopoutWin);
  rememberWindowPlace(pairRequestPopoutWin, 'pairRequestPopoutBounds', { minWidth: 340, minHeight: 540 });
  pairRequestPopoutWin.setMenuBarVisibility(false);
  pairRequestPopoutWin.loadFile(path.join(appRoot, 'renderer', 'pair-request-popout.html'), { query: themeQuery() });
  pairRequestPopoutWin.once('ready-to-show', () => {
    if (!pairRequestPopoutWin || pairRequestPopoutWin.isDestroyed()) return;
    pairRequestPopoutWin.show();
    pairRequestPopoutWin.focus();
  });
  // ready-to-show is not guaranteed (see Logbook pop-out) — and a pair
  // request the operator never sees is a hard failure, so fall back.
  const pairShowFallback = setTimeout(() => {
    if (pairRequestPopoutWin && !pairRequestPopoutWin.isDestroyed() && !pairRequestPopoutWin.isVisible()) {
      pairRequestPopoutWin.show();
      pairRequestPopoutWin.focus();
    }
  }, 1500);
  pairRequestPopoutWin.on('closed', () => clearTimeout(pairShowFallback));
  // Push the request data only AFTER the renderer has loaded and registered
  // its onPairRequest listener. `ready-to-show` can fire BEFORE the popout's
  // script runs — especially in packaged/asar builds, which load slower than
  // `npm start` — so sending there dropped the message and the box rendered
  // its blank placeholders (name "--", fingerprint "—", a frozen "Expires in
  // 60s"). `did-finish-load` fires after the synchronous popout script, so the
  // listener is always ready (same pattern as the QR pair popout above).
  pairRequestPopoutWin.webContents.once('did-finish-load', () => {
    if (!pairRequestPopoutWin || pairRequestPopoutWin.isDestroyed()) return;
    // Capture the fingerprint so the popout can show it.
    let fingerprint = '';
    try {
      if (getRemoteServer() && getRemoteServer()._tlsCertPem) {
        const x509 = new (require('crypto').X509Certificate)(getRemoteServer()._tlsCertPem);
        fingerprint = x509.fingerprint256 || '';
      }
    } catch {}
    pairRequestPopoutWin.webContents.send('pair-request', { ...req, fingerprint });
  });
  pairRequestPopoutWin.on('closed', () => {
    // If the popout was closed without Approve/Deny while a
    // request is still pending, treat it as a Deny so the held
    // HTTP response actually resolves.
    if (getRemoteServer() && req && req.requestId) {
      try { getRemoteServer().denyPairRequest(req.requestId); } catch {}
    }
    pairRequestPopoutWin = null;
    windows.set('pairRequest', pairRequestPopoutWin);
  });
  pairRequestPopoutWin.webContents.on('before-input-event', (_e, input) => {
    if (input.key === 'F12' && input.type === 'keyDown') {
      pairRequestPopoutWin.webContents.toggleDevTools();
    }
  });

  // Bring the main window forward + system notification as a
  // belt-and-suspenders for the minimized / tray case.
  try {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
    }
  } catch {}
  try {
    const { Notification } = require('electron');
    if (Notification.isSupported()) {
      const note = new Notification({
        title: 'POTACAT — Pair request',
        body: (req.deviceName || 'A device') + ' wants to pair with this station.',
        urgency: 'critical',
      });
      note.on('click', () => {
        if (pairRequestPopoutWin && !pairRequestPopoutWin.isDestroyed()) pairRequestPopoutWin.focus();
      });
      note.show();
    }
  } catch {}
}

// Called by main.js at start, where these handlers have always been registered.
function register() {
  // --- ECHOCAT pairing QR popout ---
  // Settings → ECHOCAT → "Open pairing QR" opens a small dedicated window
  // sized for the QR + URL + countdown. The Settings dialog is too cramped
  // for a comfortable scan target. (K3SBP 2026-05-04.)
  ipcMain.on('pair-popout-open', () => {
    sendCatLog('[Pair QR] Opening pairing popout window…');
    if (pairPopoutWin && !pairPopoutWin.isDestroyed()) {
      pairPopoutWin.focus();
      return;
    }
    const isMac = process.platform === 'darwin';
    pairPopoutWin = new BrowserWindow({
      minWidth: 360, minHeight: 420, // never smaller than its own controls (N0KAH 2026-10-24)
      width: 500,
      height: 600,
      title: 'POTACAT — Pair ECHOCAT',
      backgroundColor: getThemeWindowBg(),
      show: false,
      resizable: true,
      ...windowFrame(),
      icon: getIconPath(),
      webPreferences: {
        preload: path.join(appRoot, 'preload-pair-popout.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    windows.set('pair', pairPopoutWin);
    rememberWindowPlace(pairPopoutWin, 'pairPopoutBounds', { minWidth: 360, minHeight: 420 });
    pairPopoutWin.show();
    pairPopoutWin.setMenuBarVisibility(false);
    pairPopoutWin.loadFile(path.join(appRoot, 'renderer', 'pair-popout.html'), { query: themeQuery() });
    pairPopoutWin.on('closed', () => { pairPopoutWin = null; windows.set('pair', pairPopoutWin); });
    pairPopoutWin.webContents.on('did-finish-load', () => {
      if (!pairPopoutWin || pairPopoutWin.isDestroyed()) return;
      pairPopoutWin.webContents.send('pair-popout-theme', themeQuery());
    });
    pairPopoutWin.webContents.on('before-input-event', (_e, input) => {
      if (input.key === 'F12' && input.type === 'keyDown') {
        pairPopoutWin.webContents.toggleDevTools();
      }
    });
  });
  ipcMain.on('pair-popout-close', () => { if (pairPopoutWin && !pairPopoutWin.isDestroyed()) pairPopoutWin.close(); });

  onRemoteServer((rs) => {
    rs.on('pair-request', (req) => _openPairRequestPopout(req));
    // Note: pair-request-cancelled listener was here. Removed
    // 2026-06-04 — the popout now stays open for the full 60-s
    // window regardless of the phone-socket state so iOS's
    // aggressive socket teardown doesn't close the operator's
    // approval window before they can click. See remote-server.js
    // `req.on('close')` comment for the full rationale.
    rs.on('pair-request-resolved', ({ requestId, approved, reason }) => {
      if (pairRequestPopoutWin && !pairRequestPopoutWin.isDestroyed()) {
        // 60-second timeout auto-resolved without the popout buttons
        // being clicked — close the now-stale window.
        if (reason === 'timeout') {
          pairRequestPopoutWin.webContents.send('pair-request-expired', 'timeout');
          setTimeout(() => {
            if (pairRequestPopoutWin && !pairRequestPopoutWin.isDestroyed()) pairRequestPopoutWin.close();
          }, 1500);
        }
      }
    });
  });

  ipcMain.on('pair-request-approve', (_e, requestId) => {
    if (getRemoteServer() && typeof getRemoteServer().approvePairRequest === 'function') {
      try { getRemoteServer().approvePairRequest(String(requestId || '')); } catch {}
    }
  });
  ipcMain.on('pair-request-deny', (_e, requestId) => {
    if (getRemoteServer() && typeof getRemoteServer().denyPairRequest === 'function') {
      try { getRemoteServer().denyPairRequest(String(requestId || '')); } catch {}
    }
  });
  ipcMain.on('pair-request-close-window', () => {
    if (pairRequestPopoutWin && !pairRequestPopoutWin.isDestroyed()) pairRequestPopoutWin.close();
  });
  // Live theme relay — main window's light/dark toggle propagates
  // immediately to an open pair popout.
  ipcMain.on('pair-popout-theme', (_e, theme) => {
    if (pairPopoutWin && !pairPopoutWin.isDestroyed()) {
      pairPopoutWin.webContents.send('pair-popout-theme', theme);
    }
  });
}

return { register };
};
