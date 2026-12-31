// A picture of part of the main window, and saving a share picture to a file.
const fs = require('fs');
const path = require('path');

module.exports = function startSharePictures({ app, ipcMain, dialog, BrowserWindow, windows }) {
let win = null;
windows.watch('main', (w) => { win = w; });

// Called by main.js at start, where these handlers have always been registered.
function register() {
  // Capture a specific rect of the main window (for inline activation map)
  ipcMain.handle('capture-main-window-rect', async (_e, rect) => {
    if (!win || win.isDestroyed()) return { success: false, error: 'Main window not available' };
    try {
      const nativeImage = await win.webContents.capturePage(rect);
      const dataUrl = nativeImage.toDataURL();
      return { success: true, dataUrl, width: nativeImage.getSize().width, height: nativeImage.getSize().height };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Save share image JPG via save dialog
  ipcMain.handle('save-share-image', async (event, data) => {
    const { jpgBase64, parkRef, callsign } = data;
    if (!jpgBase64) return { success: false, error: 'No image data' };
    try {
      const parentWin = BrowserWindow.fromWebContents(event.sender) || win;
      const now = new Date();
      const dateStr = now.toISOString().slice(0, 10).replace(/-/g, '');
      const defaultName = `${callsign || 'POTACAT'}-${parkRef || 'activation'}-${dateStr}.jpg`;
      const result = await dialog.showSaveDialog(parentWin, {
        title: 'Save Share Image',
        defaultPath: path.join(app.getPath('pictures'), defaultName),
        filters: [
          { name: 'JPEG Image', extensions: ['jpg', 'jpeg'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      });
      if (result.canceled) return { success: false };
      const buf = Buffer.from(jpgBase64, 'base64');
      fs.writeFileSync(result.filePath, buf);
      return { success: true, path: result.filePath };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });
}

return { register };
};
