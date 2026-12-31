// The Activation Map window, and drawing its picture for sharing.
const path = require('path');

module.exports = function startActivationMapWindow({
  appRoot, ipcMain, BrowserWindow, nativeImage, windows, windowLook,
}) {
const { rememberWindowPlace, getIconPath, windowFrame, themeQuery, getThemeWindowBg } = windowLook;
let win = null;
windows.watch('main', (w) => { win = w; });
let actmapPopoutWin = null; // pop-out activation map window

// Capture activation map pop-out as PNG for social share image
// Save / Copy the activation as a social image (NO4D 2026-09-25: "is there
// a way to export the map of an activation?"; Casey: "an attractive image
// to be posted on IG/FB/TikTok ... mindful of safe zones"). Rendered
// off-screen at an exact size by renderer/actmap-share.html — post 4:5
// (1080x1350) or story 9:16 (1080x1920); the safe zones live in that page —
// so the result doesn't depend on how big the Activation window is.
const ACTMAP_SHARE_SIZES = { post: { width: 1080, height: 1350 }, story: { width: 1080, height: 1920 } };
async function renderActivationShareImage(share) {
  const format = share && share.format === 'story' ? 'story' : 'post';
  const size = ACTMAP_SHARE_SIZES[format];
  // The window itself stays small: Windows clamps a window to the screen
  // height even when hidden, so a 1920-tall window came out ~1000 tall and
  // stretched. The page's viewport is set through the DevTools protocol
  // instead, which is independent of the window, and captured from there.
  const w = new BrowserWindow({
    show: false, frame: false, width: 540, height: 540,
    webPreferences: {
      offscreen: true,
      preload: path.join(appRoot, 'preload-actmap-share.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const dbg = w.webContents.debugger;
  try {
    dbg.attach('1.3');
    const metrics = { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false };
    // Only AFTER a page has loaded: setDeviceMetricsOverride on the initial
    // blank page crashes Electron 39 outright (the whole app). And the
    // window must stay offscreen — a merely hidden one never paints, so the
    // capture hangs.
    await w.loadFile(path.join(appRoot, 'renderer', 'actmap-share.html'));
    await dbg.sendCommand('Emulation.setDeviceMetricsOverride', metrics);
    /** @type {Promise<void>} */
    const ready = new Promise((resolve) => {
      const onReady = (e) => { if (e.sender === w.webContents) { ipcMain.removeListener('actmap-share-ready', onReady); resolve(); } };
      ipcMain.on('actmap-share-ready', onReady);
      setTimeout(() => { ipcMain.removeListener('actmap-share-ready', onReady); resolve(); }, 15000);
    });
    w.webContents.send('actmap-share-data', { ...share, format });
    await ready;
    const shot = await dbg.sendCommand('Page.captureScreenshot', {
      format: 'png', clip: { x: 0, y: 0, width: size.width, height: size.height, scale: 1 },
    });
    return nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'));
  } finally {
    try { dbg.detach(); } catch {}
    if (!w.isDestroyed()) w.destroy();
  }
}

// Both are called by main.js at start, each where its handlers have always been registered.
function register() {
  // --- Activation Map Pop-out ---
  ipcMain.on('actmap-popout-open', () => {
    if (actmapPopoutWin && !actmapPopoutWin.isDestroyed()) {
      actmapPopoutWin.focus();
      return;
    }

    const isMac = process.platform === 'darwin';
    actmapPopoutWin = new BrowserWindow({
      minWidth: 420, minHeight: 360, // never smaller than its own controls (N0KAH 2026-10-24)
      width: 700,
      height: 500,
      title: 'Activation Map',
      backgroundColor: getThemeWindowBg(),
      show: false,
      ...windowFrame(),
      icon: getIconPath(),
      webPreferences: {
        preload: path.join(appRoot, 'preload-actmap-popout.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    windows.set('actmap', actmapPopoutWin);

    rememberWindowPlace(actmapPopoutWin, 'actmapPopoutBounds', { minWidth: 420, minHeight: 360 });
    actmapPopoutWin.show();

    actmapPopoutWin.setMenuBarVisibility(false);
    actmapPopoutWin.loadFile(path.join(appRoot, 'renderer', 'actmap-popout.html'), { query: themeQuery() });


    actmapPopoutWin.on('closed', () => {
      actmapPopoutWin = null;
      windows.set('actmap', actmapPopoutWin);
      if (win && !win.isDestroyed()) {
        win.webContents.send('actmap-popout-status', false);
      }
    });

    actmapPopoutWin.webContents.on('did-finish-load', () => {
      if (win && !win.isDestroyed()) {
        win.webContents.send('actmap-popout-status', true);
      }
    });

    actmapPopoutWin.webContents.on('before-input-event', (_e, input) => {
      if (input.key === 'F12' && input.type === 'keyDown') {
        actmapPopoutWin.webContents.toggleDevTools();
      }
    });
  });

  // Activation map pop-out window controls
  ipcMain.on('actmap-popout-minimize', () => { if (actmapPopoutWin) actmapPopoutWin.minimize(); });
  ipcMain.on('actmap-popout-maximize', () => {
    if (!actmapPopoutWin) return;
    if (actmapPopoutWin.isMaximized()) actmapPopoutWin.unmaximize();
    else actmapPopoutWin.maximize();
  });
  ipcMain.on('actmap-popout-close', () => { if (actmapPopoutWin) actmapPopoutWin.close(); });

  // Relay activation data to pop-out
  ipcMain.on('actmap-popout-data', (_e, data) => {
    if (actmapPopoutWin && !actmapPopoutWin.isDestroyed()) {
      actmapPopoutWin.webContents.send('actmap-data', data);
    }
  });

  ipcMain.on('actmap-popout-contact', (_e, data) => {
    if (actmapPopoutWin && !actmapPopoutWin.isDestroyed()) {
      actmapPopoutWin.webContents.send('actmap-contact-added', data);
    }
  });

  ipcMain.on('actmap-popout-theme', (_e, theme) => {
    if (actmapPopoutWin && !actmapPopoutWin.isDestroyed()) {
      actmapPopoutWin.webContents.send('actmap-theme', theme);
    }
  });
}

function registerCapture() {
  ipcMain.handle('capture-actmap-popout', async () => {
    if (!actmapPopoutWin || actmapPopoutWin.isDestroyed()) {
      return { success: false, error: 'Activation map is not open' };
    }
    try {
      // Hide UI overlays before capture
      await actmapPopoutWin.webContents.executeJavaScript(`
        document.querySelector('.titlebar').style.display = 'none';
        document.getElementById('qso-counter').style.display = 'none';
      `);
      // Wait a frame for Leaflet to reflow into the freed space
      await new Promise(r => setTimeout(r, 200));
      const nativeImage = await actmapPopoutWin.webContents.capturePage();
      // Restore UI overlays
      await actmapPopoutWin.webContents.executeJavaScript(`
        document.querySelector('.titlebar').style.display = '';
        document.getElementById('qso-counter').style.display = '';
      `);
      const dataUrl = nativeImage.toDataURL();
      return { success: true, dataUrl, width: nativeImage.getSize().width, height: nativeImage.getSize().height };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });
}

return { register, registerCapture, renderActivationShareImage };
};
