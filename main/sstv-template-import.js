// Importing SSTV templates from a file another POTACAT exported (the export is in sstv-gallery.js).
const fs = require('fs');
const path = require('path');

module.exports = function startSstvTemplateImport({
  ipcMain, windows, settingsOwner, saveSettings, getSstvPopoutWin, stampSstvTemplatesPatch, afterSstvSettingsSaved, sendCatLog,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

// Called by main.js at start, where this handler has always been registered.
function register() {
  ipcMain.handle('sstv-templates-import', async () => {
    const { dialog } = require('electron');
    const res = await dialog.showOpenDialog(getSstvPopoutWin() || windows.get('main'), {
      title: 'Import SSTV templates', properties: ['openFile'],
      filters: [{ name: 'POTACAT SSTV templates', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) return { ok: false, canceled: true };
    try {
      const raw = await fs.promises.readFile(res.filePaths[0], 'utf-8');
      if (raw.length > 8 * 1024 * 1024) return { ok: false, error: 'That file is too large to be a template export.' };
      const data = JSON.parse(raw);
      if (!data || data.potacatSstvTemplates !== 1 || !Array.isArray(data.templates)) {
        return { ok: false, error: 'That file is not a POTACAT SSTV template export.' };
      }
      // Merge: imported templates after the ones already here, up to 24.
      const existing = settings.sstvTemplates || [];
      // An export from this account on another machine carries the same ids:
      // those are already here (or deliberately deleted here), not new ones.
      const have = new Set(existing.map((t) => t && t.id).filter(Boolean));
      const incoming = data.templates.filter((t) => t && typeof t === 'object' && Array.isArray(t.texts) && !(t.id && have.has(t.id)));
      const merged = existing.concat(incoming).slice(0, 24);
      const added = merged.length - existing.length;
      const patch = { sstvTemplates: merged };
      if (Number.isFinite(data.lookShuffle) && !settings.sstvLookShuffle) patch.sstvLookShuffle = data.lookShuffle | 0;
      if (Array.isArray(data.claimedPacks)) patch.sstvPacksClaimed = Array.from(new Set((settings.sstvPacksClaimed || []).concat(data.claimedPacks.filter((x) => typeof x === 'string'))));
      stampSstvTemplatesPatch(patch);
      Object.assign(settings, patch);
      saveSettings(settings);
      afterSstvSettingsSaved(patch);
      sendCatLog(`[SSTV] Imported ${added} template(s) from ${path.basename(res.filePaths[0])}`);
      return { ok: true, added, skipped: incoming.length - added };
    } catch (err) {
      return { ok: false, error: 'Could not read that file: ' + (err.message || err) };
    }
  });
}

return { register };
};
