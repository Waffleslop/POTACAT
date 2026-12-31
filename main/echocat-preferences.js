// ECHOCAT messages that change a preference from a device: the rotor switch, scan dwell, spot age, distance unit,
// filter widths, the split switch, tune click, and the tuning step.
// set-refresh-interval, set-mode, set-cw-xit and set-enable-atu stay in connectRemote() in main.js.
// Each handler is attached to every new server through onRemoteServer (main.js).
/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatPreferences({
  onRemoteServer, getSettings, saveSettings, updateRemoteSettings, getWin, applyTuneStep, applyTuneSnap, currentTuneStepHz,
}) {
onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  remoteServer.on('toggle-rotor', ({ enabled }) => {
    const settings = getSettings();
    settings.rotorActive = enabled;
    // ON means auto-rotate on QSY; Manual mode would silently ignore it.
    if (enabled) settings.rotorMode = 'auto';
    saveSettings(settings);
    updateRemoteSettings(); // push updated state back to phone
    console.log('[Echo CAT] Rotor ->', enabled ? 'ON' : 'OFF');
  });

  remoteServer.on('set-scan-dwell', ({ value }) => {
    const settings = getSettings();
    const val = Math.max(1, parseInt(value, 10) || 7);
    settings.scanDwell = val;
    saveSettings(settings);
    updateRemoteSettings();
    console.log('[Echo CAT] Scan dwell ->', val, 's');
  });

  remoteServer.on('set-max-age', ({ value }) => {
    const settings = getSettings();
    const win = getWin();
    const val = Math.max(1, parseInt(value, 10) || 5);
    settings.maxAgeMin = val;
    saveSettings(settings);
    updateRemoteSettings();
    // The desktop table reads settings.maxAgeMin too — tell it.
    if (win && !win.isDestroyed()) win.webContents.send('reload-prefs');
    console.log('[Echo CAT] Max spot age ->', val, 'm');
  });

  remoteServer.on('set-dist-unit', ({ value }) => {
    const settings = getSettings();
    if (value === 'mi' || value === 'km') {
      settings.distUnit = value;
      saveSettings(settings);
      updateRemoteSettings();
      console.log('[Echo CAT] Distance unit ->', value);
    }
  });

  remoteServer.on('set-cw-filter', ({ value }) => {
    const settings = getSettings();
    const val = Math.max(0, Math.min(3000, parseInt(value, 10) || 0));
    settings.cwFilterWidth = val;
    saveSettings(settings);
    updateRemoteSettings();
    console.log('[Echo CAT] CW Filter ->', val, 'Hz');
  });

  remoteServer.on('set-ssb-filter', ({ value }) => {
    const settings = getSettings();
    const val = Math.max(0, Math.min(4000, parseInt(value, 10) || 0));
    settings.ssbFilterWidth = val;
    saveSettings(settings);
    updateRemoteSettings();
    console.log('[Echo CAT] SSB Filter ->', val, 'Hz');
  });

  remoteServer.on('set-digital-filter', ({ value }) => {
    const settings = getSettings();
    const val = Math.max(0, Math.min(5000, parseInt(value, 10) || 0));
    settings.digitalFilterWidth = val;
    saveSettings(settings);
    updateRemoteSettings();
    console.log('[Echo CAT] Digital Filter ->', val, 'Hz');
  });

  remoteServer.on('set-enable-split', ({ value }) => {
    const settings = getSettings();
    settings.enableSplit = !!value;
    saveSettings(settings);
    updateRemoteSettings();
    console.log('[Echo CAT] Split ->', value ? 'ON' : 'OFF');
  });

  remoteServer.on('set-tune-click', ({ value }) => {
    const settings = getSettings();
    settings.tuneClick = !!value;
    saveSettings(settings);
    updateRemoteSettings();
    console.log('[Echo CAT] Tune Click ->', value ? 'ON' : 'OFF');
  });

  // A device moved the tuning step: the same writer as the desktop windows.
  remoteServer.on('set-tune-step', ({ hz }) => { applyTuneStep(hz, 'remote'); });
  remoteServer.on('set-tune-snap', ({ on }) => { applyTuneSnap(on); });

  // A guest's step is not the owner's: send the real one back.
  remoteServer.on('tune-step-refused', () => {
    const settings = getSettings();
    try { remoteServer.broadcastTuneStep(currentTuneStepHz()); } catch { /* ignore */ }
    try { remoteServer.broadcastTuneSnap(settings.tuneSnap === true); } catch { /* ignore */ }
  });
});

return {};
};
