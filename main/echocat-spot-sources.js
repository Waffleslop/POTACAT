// ECHOCAT messages that choose where spots come from: the spot sources and the cluster nodes.
// Each handler is attached to every new server through onRemoteServer (main.js).
/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatSpotSources({
  onRemoteServer, getSettings, saveSettings, getWin, connectCluster, disconnectCluster, refreshSpots, applyClusterNodeChoice,
}) {
onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  remoteServer.on('set-sources', (sources) => {
    const settings = getSettings();
    const win = getWin();
    if (!sources) return;
    const map = { pota: 'enablePota', sota: 'enableSota', wwff: 'enableWwff', llota: 'enableLlota', wwbota: 'enableWwbota', tiles: 'enableTiles', cluster: 'enableCluster' };
    const newSettings = {};
    for (const [key, settingKey] of Object.entries(map)) {
      if (key in sources) newSettings[settingKey] = !!sources[key];
    }
    // Save and apply — same as settings dialog save
    Object.assign(settings, newSettings);
    saveSettings(settings);
    // Sync desktop UI — reload prefs so spots dropdown matches
    if (win && !win.isDestroyed()) {
      win.webContents.send('reload-prefs');
    }
    // Reconnect cluster if toggled
    if ('enableCluster' in newSettings) {
      if (newSettings.enableCluster) connectCluster(); else disconnectCluster();
    }
    // Refresh spots with new sources
    refreshSpots();
    console.log('[Echo CAT] Sources updated:', newSettings);
  });

  // Cluster node on/off from the ECHOCAT Spots Source menu (owner only —
  // remote-server refuses a Guest Pass). Same writer as the desktop menu.
  remoteServer.on('set-cluster-node', ({ id, enabled, reqId } = {}) => {
    const r = applyClusterNodeChoice(id, enabled, 'ECHOCAT');
    // Answered every time, with the request's reqId, so two quick taps can
    // each be matched to their own result (the blob echoes the truth too).
    if (remoteServer.hasClient()) remoteServer.sendToClient({ type: 'cluster-node-result', ok: !!r.ok, error: r.ok ? undefined : r.error, reqId });
  });
});

return {};
};
