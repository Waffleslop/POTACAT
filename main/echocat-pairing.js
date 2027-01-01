// What the ECHOCAT server tells main.js about pairing: the list of paired devices changed, or the list of pair links changed.
// Both are written to the settings (each operator profile keeps its own devices) and shown in the main window.
// Who may pair, the one-time codes and the time limits are decided in lib/remote-server.js, not here.
// Each handler is attached to every new server through onRemoteServer (main.js).
const fs = require('fs');

/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatPairing({
  onRemoteServer, getSettings, saveSettings, getWin, profileDir, profileSettingsPath, _readJsonSafe, _writeJsonAtomic,
}) {
onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  // When the server adds or revokes a device, persist the new list.
  remoteServer.on('paired-devices-changed', () => {
    const settings = getSettings();
    const win = getWin();
    try {
      const allDevices = remoteServer.exportPairedDevices();
      // Fall back to myCallsign when the activeProfile pointer is empty/lost
      // (ad65f71 drift class) so new pairings land in a profile file the
      // loader reads, instead of being stranded under '' in root settings
      // (the W7RTA "revoked after updates" mechanism).
      const activeCall = String((settings && settings.activeProfile) || (settings && settings.myCallsign) || '').toUpperCase();

      // Group by profileCallsign; unstamped legacy devices fall back to active profile
      const byProfile = {};
      for (const dev of allDevices) {
        const p = String(dev.profileCallsign || activeCall || '').toUpperCase();
        if (!byProfile[p]) byProfile[p] = [];
        byProfile[p].push(dev);
      }

      // Save current profile's devices through the normal settings path
      settings.pairedDevices = byProfile[activeCall] || [];
      saveSettings(settings);
      // Pointer-lost hardening: with activeProfile empty, `settings` IS the
      // root file — also mirror the fallback profile's rows into its own
      // profile file so the next healthy boot loads them from the normal path.
      if (!(settings && settings.activeProfile) && activeCall && fs.existsSync(profileDir(activeCall))) {
        try {
          const pPath = profileSettingsPath(activeCall);
          const pSettings = _readJsonSafe(pPath, fs.existsSync(pPath) ? null : {});
          if (!pSettings) throw new Error('its settings file could not be read; not replaced'); // #1413
          pSettings.pairedDevices = byProfile[activeCall] || [];
          _writeJsonAtomic(pPath, pSettings);
        } catch (err) {
          console.error('[multi-op] pointer-lost paired-devices mirror failed:', err.message);
        }
      }

      // Save other profiles' devices directly to their profile settings files
      for (const [call, devices] of Object.entries(byProfile)) {
        if (call && call !== activeCall && fs.existsSync(profileDir(call))) {
          try {
            const pPath = profileSettingsPath(call);
            const pSettings = _readJsonSafe(pPath, fs.existsSync(pPath) ? null : {});
            if (!pSettings) throw new Error('its settings file could not be read; not replaced'); // #1413
            pSettings.pairedDevices = devices;
            _writeJsonAtomic(pPath, pSettings);
          } catch (err) {
            console.error('[multi-op] paired-devices save failed for', call, err.message);
          }
        }
      }

      if (win && !win.isDestroyed()) {
        win.webContents.send('echocat-paired-devices', remoteServer.listPairedDevices());
      }
    } catch (err) {
      console.error('[Echo CAT] paired-devices persist failed:', err.message);
    }
  });

  // Mirror the same pattern for share-link state. Persisting on every
  // change keeps the Share Access UI honest (revokes stick across crash;
  // a redeemed link's "used" state survives a restart so the operator
  // can audit who consumed which link).
  remoteServer.on('pending-pair-links-changed', () => {
    const settings = getSettings();
    const win = getWin();
    try {
      settings.pendingPairLinks = remoteServer.exportPendingPairLinks();
      saveSettings(settings);
      if (win && !win.isDestroyed()) {
        win.webContents.send('pair-links-updated', remoteServer.listPendingPairLinks());
      }
    } catch (err) {
      console.error('[Echo CAT] pending-pair-links persist failed:', err.message);
    }
  });
});

return {};
};
