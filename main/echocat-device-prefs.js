// ECHOCAT messages that keep what a device would otherwise lose: its CW macros and its small preferences.
// Each handler is attached to every new server through onRemoteServer (main.js).
/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatDevicePrefs({
  onRemoteServer, getSettings, saveSettings, getWin, updateRemoteSettings, sendCatLog,
}) {
onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  // CW macros pushed from ECHOCAT phone — phone localStorage gets wiped
  // periodically by Safari ITP and similar; the desktop is the durable home.
  // Write the CANONICAL set the desktop editor + macro bar read
  // (settings.cwMacros) so phone edits actually SHOW on the desktop — they used
  // to land in a separate settings.remoteCwMacros that the desktop never
  // displayed. Drop that legacy override so cwMacros is the single source of
  // truth and macros stay in sync both ways. Re-push to all clients and refresh
  // the desktop macro bar (same pattern as voice-macros-updated).
  remoteServer.on('save-cw-macros', ({ macros }) => {
    const settings = getSettings();
    const win = getWin();
    settings.cwMacros = macros;
    delete settings.remoteCwMacros;
    saveSettings(settings);
    updateRemoteSettings();
    if (win && !win.isDestroyed()) win.webContents.send('cw-macros-updated');
    sendCatLog(`[Echo CAT] Synced ${macros.length} CW macros from phone`);
  });

  // ECHOCAT prefs from phone (welcome-banner dismissed, etc.) — same
  // localStorage-survivability story as the CW macros.
  remoteServer.on('save-echo-pref', ({ key, value }) => {
    const settings = getSettings();
    if (!settings.echocatPrefs) settings.echocatPrefs = {};
    settings.echocatPrefs[key] = value;
    saveSettings(settings);
    updateRemoteSettings();
    sendCatLog(`[Echo CAT] Saved phone pref ${key}=${JSON.stringify(value)}`);
  });
});

return {};
};
