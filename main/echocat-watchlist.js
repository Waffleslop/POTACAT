// ECHOCAT message that edits the watchlist from a device.
// The handler is attached to every new server through onRemoteServer (main.js).
const WatchlistEdit = require('../lib/watchlist-edit'); // watchlist add/remove by operation (ECHOCAT sync)

/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatWatchlist({
  onRemoteServer, getSettings, saveSettings, getWin, markUserActive, sendCatLog, updateRemoteSettings,
}) {
onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  // Watchlist sync (capability 'watchlist-sync'): a device edits the general
  // watchlist by operations, applied to the list as it is NOW, so the desktop
  // and the device editing at once never overwrite each other
  // (lib/watchlist-edit.js). Owner only — remote-server refuses a Guest Pass.
  remoteServer.on('watchlist-edit', ({ add, remove, reqId } = {}) => {
    const settings = getSettings();
    const win = getWin();
    markUserActive();
    const r = WatchlistEdit.applyWatchlistEdit(settings.watchlist, { add, remove });
    if (r.changed) {
      settings.watchlist = r.next;
      saveSettings(settings);
      if (win && !win.isDestroyed()) win.webContents.send('watchlist-updated', settings.watchlist);
      sendCatLog(`[watchlist] from ECHOCAT: ${r.added.length ? 'added ' + r.added.join(', ') : ''}${r.added.length && r.removed.length ? '; ' : ''}${r.removed.length ? 'removed ' + r.removed.join(', ') : ''}`);
    }
    remoteServer.sendToClient({
      type: 'watchlist-result', ok: r.rejected.length === 0, reqId,
      error: r.rejected.length ? `Not a watchlist entry: ${r.rejected.join(', ')}` : undefined,
      added: r.added, removed: r.removed,
    });
    updateRemoteSettings(); // every client, the sender included, gets the list as it is now
  });
});

return {};
};
