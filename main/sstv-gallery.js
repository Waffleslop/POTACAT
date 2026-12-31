// The SSTV picture folder: where received pictures are kept, the gallery read from it, and the files the SSTV
// window opens and saves (a picture to send, the template export). Files only: nothing here sends a picture.
const fs = require('fs');
const path = require('path');
const SstvGallery = require('../lib/sstv-gallery');

/** @param {{ ipcMain: import('electron').IpcMain } & Record<string, any>} parts */
module.exports = function startSstvGallery({
  app, ipcMain, nativeImage, windows, getSettings, getSstvPopoutWin, sendCatLog, openFolderLogged,
}) {
function defaultSstvGalleryDir() {
  return path.join(app.getPath('pictures'), 'POTACAT', 'SSTV-RX');
}
function legacySstvGalleryDir() {
  return path.join(app.getPath('userData'), 'sstv-gallery');
}
function getSstvGalleryDir() {
  const settings = getSettings();
  return (settings && settings.sstvDecodedImagesPath) || defaultSstvGalleryDir();
}
// #123: opening the SSTV window ran existsSync + mkdirSync (and a sync legacy
// copy) on the Pictures folder on the MAIN process; a slow or unreachable
// Pictures folder froze every window. The window-open, ECHOCAT and decode-save
// paths now prepare it asynchronously with a time limit (null = skipped,
// logged); the sync helper skips the disk for a folder already prepared.
let _sstvGalleryDirReady = null;
let _sstvLegacyGalleryMigrated = false;
async function ensureSstvGalleryDirAsync() {
  const settings = getSettings();
  const dir = getSstvGalleryDir();
  if (_sstvGalleryDirReady === dir) return dir;
  const legacyDir = (!_sstvLegacyGalleryMigrated && !(settings && settings.sstvDecodedImagesPath)) ? legacySstvGalleryDir() : null;
  const r = await SstvGallery.prepareGalleryDir(dir, { fsp: fs.promises, legacyDir, timeoutMs: 3000, log: sendCatLog });
  if (!r.ok) return null;
  _sstvGalleryDirReady = dir;
  if (legacyDir) _sstvLegacyGalleryMigrated = true;
  return dir;
}
// The gallery's order, pages and records live in lib/sstv-gallery.js, and
// every caller reaches them from HERE, at module scope. The record builder
// used to be declared inside app.whenReady(), where the ECHOCAT handler in
// connectRemote() could not see it: every app gallery request threw a
// ReferenceError that was swallowed into an empty list, from ed309212
// (2026-08-16) until 2026-09-30.
const sstvGalleryDeps = () => ({ fsp: fs.promises, nativeImage });
// ASYNC on purpose (#75): the folder is usually under OneDrive, where a
// synchronous read can block on hydration and freeze the whole app.
async function sstvGalleryRecordFromFile(filePath, opts) {
  try {
    return await SstvGallery.galleryRecord(filePath, sstvGalleryDeps(), opts);
  } catch (err) {
    sendCatLog('[SSTV] Gallery picture ' + path.basename(filePath) + ' unreadable: ' + err.message);
    return null;
  }
}

// Each of these is called by main.js at start, where its handlers have always been registered.
function registerSetCall() {
  // Remember whose picture a gallery image is, so a later reply to it is
  // already filled in.
  ipcMain.handle('sstv-gallery-set-call', async (_e, { filename, call } = {}) => {
    try {
      if (!filename) return false;
      // The folder the gallery was read from; no synchronous filesystem call here (#123).
      const metaPath = path.join(getSstvGalleryDir(), path.basename(String(filename))).replace(/\.png$/i, '.json');
      /** @type {Record<string, any>} */
      let meta = {};
      try { meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf-8')); } catch { meta = {}; }
      meta.theirCall = String(call || '').toUpperCase().replace(/[^A-Z0-9/]/g, '').slice(0, 12);
      await fs.promises.writeFile(metaPath, JSON.stringify(meta, null, 2));
      return true;
    } catch { return false; }
  });
}

function registerExport() {
  ipcMain.handle('sstv-templates-export', async () => {
    const { dialog } = require('electron');
    const win = windows.get('main'), sstvPopoutWin = getSstvPopoutWin();
    const res = await dialog.showSaveDialog(sstvPopoutWin || win, {
      title: 'Export SSTV templates', defaultPath: 'potacat-sstv-templates.json',
      filters: [{ name: 'POTACAT SSTV templates', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    const settings = getSettings();
    const data = {
      potacatSstvTemplates: 1, exportedAt: new Date().toISOString(),
      templates: settings.sstvTemplates || [],
      lookShuffle: settings.sstvLookShuffle | 0,
      claimedPacks: settings.sstvPacksClaimed || [],
      activePack: settings.sstvActivePack || null,
      defaultReply: settings.sstvDefaultReply || null,
    };
    await fs.promises.writeFile(res.filePath, JSON.stringify(data, null, 1));
    sendCatLog(`[SSTV] Exported ${data.templates.length} template(s) to ${path.basename(res.filePath)}`);
    return { ok: true, count: data.templates.length };
  });
}

function registerGallery() {
  ipcMain.handle('sstv-get-gallery', async () => {
    try {
      // The 50 most recently RECEIVED (not the alphabetically last).
      const dir = await ensureSstvGalleryDirAsync();
      if (!dir) return []; // logged: the folder did not answer; the window opens without it (#123)
      const page = await SstvGallery.galleryPage(dir, { limit: 50, offset: 0 }, sstvGalleryDeps());
      for (const e of page.errors) sendCatLog('[SSTV] Gallery picture unreadable: ' + e);
      return page.images;
    } catch (err) {
      sendCatLog('[SSTV] Gallery read failed: ' + err.message);
      return [];
    }
  });

  ipcMain.handle('sstv-delete-image', async (_e, filename) => {
    try {
      const galleryDir = getSstvGalleryDir();   // no synchronous filesystem call (#123)
      const filePath = path.join(galleryDir, path.basename(filename));
      await fs.promises.unlink(filePath).catch(() => {});
      await fs.promises.unlink(filePath.replace(/\.png$/i, '.json')).catch(() => {});
      return true;
    } catch { return false; }
  });

  ipcMain.handle('sstv-load-file', async () => {
    const { dialog } = require('electron');
    const win = windows.get('main'), sstvPopoutWin = getSstvPopoutWin();
    const result = await dialog.showOpenDialog(sstvPopoutWin || win, {
      title: 'Select Image for SSTV',
      filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'bmp', 'gif', 'webp'] }],
      properties: ['openFile'],
    });
    if (result.canceled || !result.filePaths.length) return null;
    const filePath = result.filePaths[0];
    const data = await fs.promises.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase().replace('.', '');
    const mime = ext === 'jpg' ? 'jpeg' : ext;
    const dataUrl = `data:image/${mime};base64,${data.toString('base64')}`;
    return { dataUrl, filePath };
  });
}

function registerOpenFolder() {
  ipcMain.handle('sstv-open-gallery-folder', async () => {
    // Made off the main process with a time limit, like the gallery itself: a
    // Pictures folder that does not answer is logged, never a frozen app (#123).
    // Made every time, not only once: a folder deleted after the window opened
    // made the button do nothing (#546). The window shows a failure.
    return openFolderLogged(getSstvGalleryDir(), 'SSTV pictures folder', 'SSTV');
  });
}

return {
  defaultSstvGalleryDir, getSstvGalleryDir, ensureSstvGalleryDirAsync, sstvGalleryDeps, sstvGalleryRecordFromFile,
  registerSetCall, registerExport, registerGallery, registerOpenFolder,
};
};
