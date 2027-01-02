// ADIF files for the operator: the chosen contacts, an activation, one file per park, and the file for POTA's upload page.
// Contacts are only read here; the log itself is never written.
const fs = require('fs');
const path = require('path');
const { adifField, ADIF_HEADER, writeActivationAdifRaw, activationFileDate } = require('../lib/adif-writer');
const { adifExportRecord } = require('../lib/adif-mode');
const LogExportChoice = require('../lib/log-export-choice');

module.exports = function startAdifExports({
  ipcMain, app, BrowserWindow, dialog, windows, settingsOwner, saveSettings, fillActivationExport,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

// --- Sticky ADIF export directory --------------------------------------
// Remembers the folder the user picked last time they exported an ADIF so
// the next Save dialog defaults there instead of forcing them back to
// Documents. Falls back to Documents if we haven't seen a save yet or the
// saved path no longer exists. (SP5GB request, 2026-04-17.)
function adifExportDefaultDir() {
  const saved = settings.lastAdifExportDir;
  if (saved) {
    try { if (fs.existsSync(saved) && fs.statSync(saved).isDirectory()) return saved; } catch {}
  }
  return app.getPath('documents');
}
function rememberAdifExportDir(filePath) {
  if (!filePath) return;
  const dir = path.dirname(filePath);
  if (dir && dir !== settings.lastAdifExportDir) {
    settings.lastAdifExportDir = dir;
    saveSettings(settings);
  }
}

// Called by main.js at start, where these handlers have always been registered.
function register() {
  // opts.fileName: the Logbook's suggested name (a time range, the selected
  // rows: #698). Only a name lib/log-export-choice.js could have made is used.
  ipcMain.handle('export-adif', async (event, qsos, opts) => {
    try {
      const parentWin = BrowserWindow.fromWebContents(event.sender) || windows.get('main');
      const result = await dialog.showSaveDialog(parentWin, {
        title: 'Export ADIF',
        defaultPath: path.join(adifExportDefaultDir(), LogExportChoice.safeFileName(opts && opts.fileName)),
        filters: [
          { name: 'ADIF Files', extensions: ['adi', 'adif'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      });
      if (result.canceled) return null;
      let content = ADIF_HEADER;
      for (const q of qsos) {
        const parts = [];
        // The writer's MODE/SUBMODE: an old MODE=FT4 goes out as MFSK/FT4 (#381).
        for (const [key, value] of Object.entries(adifExportRecord(q))) {
          if (key === 'idx') continue;
          if (value != null && value !== '') parts.push(adifField(key, value));
        }
        content += '\n' + parts.join(' ') + ' <EOR>\n';
      }
      fs.writeFileSync(result.filePath, content, 'utf-8');
      rememberAdifExportDir(result.filePath);
      return { success: true, filePath: result.filePath, count: qsos.length };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('export-activation-adif', async (event, data) => {
    const { qsos, parkRef, myCallsign: activatorCall } = data;
    if (!qsos || !qsos.length) return { success: false, error: 'No contacts to export' };
    try {
      const parentWin = BrowserWindow.fromWebContents(event.sender) || windows.get('main');
      const dateStr = activationFileDate(qsos);
      const defaultName = `${activatorCall || 'POTACAT'}@${parkRef || 'PARK'}-${dateStr}.adi`;
      const result = await dialog.showSaveDialog(parentWin, {
        title: 'Export Activation ADIF',
        defaultPath: path.join(adifExportDefaultDir(), defaultName),
        filters: [
          { name: 'ADIF Files', extensions: ['adi', 'adif'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      });
      if (result.canceled) return { success: false };
      writeActivationAdifRaw(result.filePath, fillActivationExport(qsos));
      rememberAdifExportDir(result.filePath);
      return { success: true, path: result.filePath };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // One-click "Upload to POTA.app": writes the activation ADIF to a known
  // userData path, reveals the file in the OS file manager, and opens
  // pota.app's upload page in the user's browser. The user drags the file
  // from the file manager onto the upload page. We deliberately don't try
  // to POST the ADIF to pota.app's API — that endpoint is IAM-authorized
  // (SigV4) on a deliberately-private API (per WD4DAN, who's on the POTA
  // dev team), and v3 will ship real API keys "next year-ish". Until then
  // this manual-but-streamlined flow is the only sanctioned path.
  ipcMain.handle('upload-activation-to-pota', async (_e, data) => {
    const { qsos, parkRef, myCallsign: activatorCall } = data || {};
    if (!qsos || !qsos.length) return { success: false, error: 'No contacts to upload' };
    try {
      const dir = path.join(app.getPath('userData'), 'pota-uploads');
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const dateStr = activationFileDate(qsos);
      const safeCall = (activatorCall || 'POTACAT').replace(/[^A-Za-z0-9_-]/g, '_');
      const safeRef = (parkRef || 'PARK').replace(/[^A-Za-z0-9_-]/g, '_');
      const fileName = `${safeCall}@${safeRef}-${dateStr}.adi`;
      const filePath = path.join(dir, fileName);
      writeActivationAdifRaw(filePath, fillActivationExport(qsos));
      // Reveal the file in Explorer/Finder so the user can drag-drop it
      // onto the upload page. Then open the upload page itself.
      const { shell } = require('electron');
      try { shell.showItemInFolder(filePath); } catch {}
      try { shell.openExternal('https://pota.app/adifupload'); } catch {}
      return { success: true, path: filePath, fileName, qsoCount: qsos.length };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('export-activation-adif-perpark', async (event, data) => {
    const { qsosByPark, myCallsign: activatorCall } = data;
    if (!qsosByPark || !Object.keys(qsosByPark).length) return { success: false, error: 'No contacts to export' };
    try {
      const parentWin = BrowserWindow.fromWebContents(event.sender) || windows.get('main');
      const result = await dialog.showOpenDialog(parentWin, {
        title: 'Choose folder for per-park ADIF files',
        defaultPath: adifExportDefaultDir(),
        properties: ['openDirectory', 'createDirectory'],
      });
      if (result.canceled || !result.filePaths.length) return { success: false };
      const folder = result.filePaths[0];
      // The folder itself is what the user picked — remember it as-is.
      if (folder && folder !== settings.lastAdifExportDir) {
        settings.lastAdifExportDir = folder;
        saveSettings(settings);
      }
      let fileCount = 0;
      let totalQsos = 0;
      for (const [ref, qsos] of Object.entries(qsosByPark)) {
        const safeRef = ref.replace(/[^A-Za-z0-9_-]/g, '_');
        const dateStr = activationFileDate(qsos);
        const fileName = `${activatorCall || 'POTACAT'}@${safeRef}-${dateStr}.adi`;
        const filePath = path.join(folder, fileName);
        writeActivationAdifRaw(filePath, fillActivationExport(qsos));
        fileCount++;
        totalQsos += qsos.length;
      }
      return { success: true, folder, fileCount, totalQsos };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });
}

return { register };
};
