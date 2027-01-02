// SSTV style packs: the store, the SSTV window's messages about them, and the claims shared with an ECHOCAT device.
const path = require('path');
const { SstvPackStore } = require('../lib/sstv-packs');

module.exports = function startSstvStylePacks({
  appRoot, app, ipcMain, settingsOwner, saveSettings, sendCatLog, getSstvPopoutWin, onRemoteServer, currentRemoteServer,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

// Called by main.js at start, where the store has always been made and its handlers registered.
function register() {
  // --- SSTV style packs (lib/sstv-packs.js, data/sstv-packs/, worker/sstv-packs) ---
  // Seasonal and event scenery for SSTV templates. Bundled packs ship in the
  // app; more arrive from packs.potacat.com (a signed index, like the
  // DXpedition list) and are downloaded when the operator claims one. Claims
  // sync with a paired ECHOCAT app as a union. The SSTV window reads packs
  // only through these handlers.
  const sstvPackStore = new SstvPackStore({
    bundledDir: path.join(appRoot, 'data', 'sstv-packs'),
    userDir: path.join(app.getPath('userData'), 'sstv-packs'),
    getSettings: () => settings,
    saveSettings: (s) => saveSettings(s),
    appVersion: app.getVersion(),
    log: (m) => { try { sendCatLog(m); } catch { console.log(m); } },
  });
  sstvPackStore.on('changed', () => {
    try {
      const sstvPopoutWin = getSstvPopoutWin();
      if (sstvPopoutWin && !sstvPopoutWin.isDestroyed()) sstvPopoutWin.webContents.send('sstv-packs-changed', sstvPackStore.list());
    } catch { /* window closing */ }
    const remoteServer = currentRemoteServer();
    try { if (remoteServer && remoteServer.running) remoteServer.sendSstvPackClaims(sstvPackStore.claimsPayload()); } catch { /* */ }
  });
  sstvPackStore.start();
  ipcMain.handle('sstv-packs-list', () => sstvPackStore.list());
  ipcMain.handle('sstv-pack-get', (_e, id) => sstvPackStore.get(String(id || '')));
  ipcMain.handle('sstv-pack-claim', (_e, id) => sstvPackStore.claim(String(id || '')));
  ipcMain.handle('sstv-pack-unclaim', (_e, id) => sstvPackStore.unclaim(String(id || '')));
  ipcMain.handle('sstv-pack-set-active', (_e, id) => sstvPackStore.setActive(id ? String(id) : null));
  onRemoteServer((rs) => {
    // The app learns the desktop's claims at connect and sends its own.
    rs.on('client-connected', () => {
      try { rs.sendSstvPackClaims(sstvPackStore.claimsPayload()); } catch { /* */ }
    });
    rs.on('sstv-pack-claims', async (/** @type {any} */ { claimed, active, lookShuffle } = {}) => {
      try {
        await sstvPackStore.mergeClaims(claimed);
        if (Number.isFinite(lookShuffle) && lookShuffle !== settings.sstvLookShuffle) {
          settings.sstvLookShuffle = lookShuffle;
          saveSettings(settings);
        }
        if (typeof active === 'string' && active !== (settings.sstvActivePack || '')) {
          sstvPackStore.setActive(active || null);
        }
        // Answer with the merged state, so both sides end up identical.
        rs.sendSstvPackClaims(sstvPackStore.claimsPayload());
      } catch (e) { sendCatLog('[SSTV packs] claim sync failed: ' + (e.message || e)); }
    });
  });
}

return { register };
};
