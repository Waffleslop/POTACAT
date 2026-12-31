// ECHOCAT messages that open the SSTV window, ask for the picture being composed, and read the gallery.
// Sending a picture, stopping one and the automatic replies stay in connectRemote() in main.js: they key the radio.
// Each handler is attached to every new server through onRemoteServer (main.js).
const path = require('path');
const SstvGallery = require('../lib/sstv-gallery');

/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatSstv({
  onRemoteServer, getOpenSstvPopout, getSstvPopoutWin, ensureSstvGalleryDirAsync, sstvGalleryDeps, getSstvGalleryDir, sendCatLog,
}) {
onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  // SSTV from ECHOCAT phone — open desktop SSTV popout
  remoteServer.on('sstv-open', () => {
    const openSstvPopout = getOpenSstvPopout();
    console.log('[SSTV] ECHOCAT sstv-open received, openSstvPopout=' + (typeof openSstvPopout));
    if (openSstvPopout) openSstvPopout({ openedBy: 'app' });
    else console.warn('[SSTV] openSstvPopout not yet assigned — second whenReady block not run?');
    const sstvPopoutWin = getSstvPopoutWin(); // read here: opening the window replaces it
    // Ask the popout to push its current compose to the phone. Popout may not
    // exist yet on first open; the ipc handler tolerates that.
    if (sstvPopoutWin && !sstvPopoutWin.isDestroyed()) {
      sstvPopoutWin.webContents.send('sstv-send-compose-state');
    }
  });

  // Phone asked for the current compose explicitly (on tab open etc.)
  remoteServer.on('sstv-get-compose', () => {
    const sstvPopoutWin = getSstvPopoutWin();
    if (sstvPopoutWin && !sstvPopoutWin.isDestroyed()) {
      sstvPopoutWin.webContents.send('sstv-send-compose-state');
    }
  });

  // Newest first, one page at a time. A client that says thumbs:true gets
  // 160 px JPEGs (thumb:true on each record) and fetches the full picture on
  // tap; an older client gets full PNGs, at most 10 per page (30 were ~9 MB).
  remoteServer.on('sstv-get-gallery', async ({ limit, offset, requestId, thumbs }) => {
    let dir = '';
    try {
      dir = await ensureSstvGalleryDirAsync();
      if (!dir) throw new Error('it did not answer');
      const page = await SstvGallery.galleryPage(dir, { limit: thumbs ? limit : Math.min(limit || 10, 10), offset, thumbs }, sstvGalleryDeps());
      for (const e of page.errors) sendCatLog('[SSTV] Gallery picture unreadable: ' + e);
      remoteServer.sendSstvGallery(page.images, requestId, page.total);
    } catch (err) {
      // Say so, in the log a bug report carries and to the client, instead of
      // pretending the folder is empty (the ReferenceError hid for six weeks).
      sendCatLog('[SSTV] Gallery for ECHOCAT failed' + (dir ? ' (' + dir + ')' : '') + ': ' + err.message);
      remoteServer.sendSstvGallery([], requestId, undefined, 'The pictures folder could not be read: ' + err.message);
    }
  });

  remoteServer.on('sstv-get-gallery-image', async ({ filename, requestId }) => {
    const name = SstvGallery.safeGalleryName(filename);
    if (!name) { remoteServer.sendSstvGalleryImage({ filename, requestId, error: 'Not a gallery picture.' }); return; }
    try {
      const rec = await SstvGallery.galleryRecord(path.join(getSstvGalleryDir(), name), sstvGalleryDeps());
      remoteServer.sendSstvGalleryImage({ filename: name, requestId, dataUrl: rec.dataUrl, width: rec.width, height: rec.height });
    } catch (err) {
      sendCatLog('[SSTV] Gallery picture ' + name + ' for ECHOCAT failed: ' + err.message);
      remoteServer.sendSstvGalleryImage({ filename: name, requestId, error: 'That picture could not be read.' });
    }
  });
});

return {};
};
