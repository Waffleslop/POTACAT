// The Winlink mail window: open and close, its buttons, and the two file dialogs (save an attachment, attach files).
const fs = require('fs');
const path = require('path');

// A radio session is never started or stopped here. onLoaded tells the open window its state; onClosed is what closing it ends.
module.exports = function startWinlinkWindow({
  appRoot, app, ipcMain, dialog, BrowserWindow, windows, windowLook, winlinkAttachment, onLoaded, onClosed,
}) {
const { rememberWindowPlace, getIconPath, windowFrame, themeQuery, getThemeWindowBg } = windowLook;
let winlinkPopoutWin = null;

function openWinlinkPopout() {
  if (winlinkPopoutWin && !winlinkPopoutWin.isDestroyed()) { winlinkPopoutWin.focus(); return; }
  const isMac = process.platform === 'darwin';
  winlinkPopoutWin = new BrowserWindow({
    minWidth: 600, minHeight: 420, // never smaller than its own controls (N0KAH 2026-10-24)
    width: 900, height: 640, title: 'POTACAT — Winlink Mail',
    backgroundColor: getThemeWindowBg(), show: false,
    ...windowFrame(),
    icon: getIconPath(),
    webPreferences: {
      preload: path.join(appRoot, 'preload-winlink-popout.js'),
      contextIsolation: true, nodeIntegration: false,
    },
  });
  windows.set('winlink', winlinkPopoutWin);
  rememberWindowPlace(winlinkPopoutWin, 'winlinkPopoutBounds', { minWidth: 600, minHeight: 420 });
  winlinkPopoutWin.show();
  winlinkPopoutWin.setMenuBarVisibility(false);
  winlinkPopoutWin.loadFile(path.join(appRoot, 'renderer', 'winlink-popout.html'), { query: themeQuery() });
  winlinkPopoutWin.on('closed', () => { winlinkPopoutWin = null; windows.set('winlink', winlinkPopoutWin); onClosed(); });
  winlinkPopoutWin.webContents.on('did-finish-load', onLoaded);
  winlinkPopoutWin.webContents.on('before-input-event', (_e, input) => {
    if (input.key === 'F12' && input.type === 'keyDown') winlinkPopoutWin.webContents.toggleDevTools();
  });
}

// Called by main.js at start, where these handlers have always been registered.
function register() {
  ipcMain.on('winlink-popout-minimize', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) w.minimize(); });
  ipcMain.on('winlink-popout-maximize', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) { if (w.isMaximized()) w.unmaximize(); else w.maximize(); } });
  ipcMain.on('winlink-popout-close', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) w.close(); });
  ipcMain.handle('winlink-cmd-save-attachment', async (_e, /** @type {any} */ { box, mid, name } = {}) => {
    const r = await winlinkAttachment(String(box), String(mid), String(name));
    if (!r.ok) return r;
    const safe = path.basename(String(name)).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'attachment';
    const pick = await dialog.showSaveDialog(winlinkPopoutWin || windows.get('main'), { title: 'Save attachment', defaultPath: path.join(app.getPath('downloads'), safe) });
    if (pick.canceled || !pick.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(pick.filePath, r.data);
    return { ok: true, path: pick.filePath };
  });
  ipcMain.handle('winlink-pick-attachments', async () => {
    const r = await dialog.showOpenDialog(winlinkPopoutWin || windows.get('main'), { properties: ['openFile', 'multiSelections'], title: 'Attach files (keep them small for radio)' });
    if (r.canceled || !r.filePaths) return { ok: false, canceled: true };
    const files = [];
    for (const f of r.filePaths) {
      const st = fs.statSync(f);
      if (st.size > 2 * 1024 * 1024) return { ok: false, error: `${path.basename(f)} is ${(st.size / 1048576).toFixed(1)} MB — too large for Winlink` };
      files.push({ name: path.basename(f), size: st.size, dataBase64: fs.readFileSync(f).toString('base64') });
    }
    return { ok: true, files };
  });
}

return { register, open: openWinlinkPopout };
};
