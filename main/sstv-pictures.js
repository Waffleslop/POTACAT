// Saving a received SSTV picture: the PNG, and beside it where, when and in which mode it was heard.
const fs = require('fs');
const path = require('path');

module.exports = function startSstvPictures({
  ipcMain, settingsOwner, dialView, onAirCall, ensureSstvGalleryDirAsync, sstvGalleryRecordFromFile, onSaved, sendCatLog,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

function sanitizeSstvFilenamePart(value, fallback) {
  const s = String(value || fallback || '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return s || fallback || 'sstv';
}

async function saveSstvImage(data) {
  try {
    const galleryDir = await ensureSstvGalleryDirAsync();
    if (!galleryDir) return null; // logged: the folder did not answer (#123)
    const ts = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
    const modePart = sanitizeSstvFilenamePart(data.mode, 'unknown');
    const heardHz = data.freqHz !== undefined ? data.freqHz : (dialView.hz() || null);
    const freqPart = heardHz ? `${Math.round(heardHz / 1000)}kHz` : '';
    const callPart = sanitizeSstvFilenamePart(onAirCall(), '');
    const pieces = ['sstv', modePart, freqPart, callPart, ts, data.weak ? 'partial' : ''].filter(Boolean);
    const filename = `${pieces.join('_')}.png`;
    const { nativeImage } = require('electron');
    // ImageData is RGBA, nativeImage expects BGRA — convert
    const rgba = new Uint8ClampedArray(data.imageData);
    const bgra = Buffer.alloc(rgba.length);
    for (let i = 0; i < rgba.length; i += 4) {
      bgra[i]     = rgba[i + 2]; // B
      bgra[i + 1] = rgba[i + 1]; // G
      bgra[i + 2] = rgba[i];     // R
      bgra[i + 3] = rgba[i + 3]; // A
    }
    const img = nativeImage.createFromBitmap(bgra, { width: data.width, height: data.height });
    const filePath = path.join(galleryDir, filename);
    await fs.promises.writeFile(filePath, img.toPNG());
    const meta = {
      filename,
      filePath,
      mode: data.mode,
      width: data.width,
      height: data.height,
      timestamp: Date.now(),
      isoTime: new Date().toISOString(),
      // Where it was HEARD (the dial when the picture began); rigMode is
      // the radio's mode then (USB/LSB/…), so a reply can go back there.
      freqHz: heardHz || null,
      freqKhz: heardHz ? Math.round(heardHz / 1000) : null,
      rigMode: data.rigMode !== undefined ? (data.rigMode || '') : (dialView.mode() || ''),
      callsign: onAirCall(),
      postProcessed: settings.sstvPostProcess !== false,
      // A weak-tier decode kept by "Save every picture" — the sidecar says
      // so, and the filename carries "partial" so a folder sort shows it.
      partial: !!data.weak,
    };
    await fs.promises.writeFile(filePath.replace(/\.png$/i, '.json'), JSON.stringify(meta, null, 2), 'utf-8');
    onSaved(filePath.replace(/\.png$/i, '.json'));
    console.log('[SSTV] Saved decoded image:', filePath);
    return await sstvGalleryRecordFromFile(filePath);
  } catch (err) {
    console.error('[SSTV] Save image error:', err.message);
    return null;
  }
}

// Called by main.js at start, where this handler has always been registered.
function register() {
  // Keep: the operator saves a weak decode that looks right to them. It is
  // their judgement, so it is saved as a normal picture, not "partial".
  ipcMain.handle('sstv-keep-image', async (_e, d = {}) => {
    if (!d || !Array.isArray(d.imageData) || !(d.width > 0) || !(d.height > 0) || d.imageData.length !== d.width * d.height * 4) return null;
    const saved = await saveSstvImage({ imageData: d.imageData, width: d.width, height: d.height, mode: String(d.mode || 'unknown'), freqHz: d.freqHz || undefined, rigMode: d.rigMode, weak: false });
    if (saved) sendCatLog(`[SSTV] Kept a weak decode at the operator's request: ${saved.filename || ''}`);
    return saved;
  });
}

return { register, saveSstvImage };
};
