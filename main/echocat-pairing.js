// What the ECHOCAT server tells main.js about pairing: the list of paired devices changed, or the list of pair links changed.
// Both are written to the settings (each operator profile keeps its own devices) and shown in the main window.
// Who may pair, the one-time codes and the time limits are decided in lib/remote-server.js, not here.
// Each handler is attached to every new server through onRemoteServer (main.js).
const fs = require('fs');
const path = require('path');
const { groupByOperator, rowsOfOperator } = require('../lib/paired-device-store');
const { profileCallFromDirName } = require('../lib/profile-dirs');

/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatPairing({
  onRemoteServer, getSettings, saveSettings, getWin, profileDir, profileSettingsPath, _readJsonSafe, _writeJsonAtomic,
}) {
/** @type {RemoteServer | null} */
let server = null;
/** Rows already reported as kept with the active operator, so the log says it once. */
const keptSaid = new Set();

/** Every operator with a folder on this computer. */
function operatorsHere() {
  try {
    const root = path.dirname(profileDir('X'));
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('_')).map((e) => profileCallFromDirName(e.name).toUpperCase());
  } catch { return []; }
}

/** Take rows out of the files of operators they are no longer saved with: an old copy left behind would bring a
 *  revoked device back at the next start, or its old expiry. Rows nobody knows are left alone.
 *  @param {string[]} calls @param {Set<string>} ids */
function dropRows(calls, ids) {
  if (!ids.size) return;
  for (const call of calls) {
    try {
      const pPath = profileSettingsPath(call);
      const pSettings = fs.existsSync(pPath) ? _readJsonSafe(pPath, null) : null;
      const rows = pSettings && Array.isArray(pSettings.pairedDevices) ? pSettings.pairedDevices : [];
      const left = rows.filter((/** @type {any} */ d) => !(d && ids.has(d.id)));
      if (left.length === rows.length) continue;
      pSettings.pairedDevices = left;
      _writeJsonAtomic(pPath, pSettings);
    } catch (err) {
      console.error('[multi-op] paired-devices clean-up failed for', call, err.message);
    }
  }
}

/** An operator is about to be archived: their phones stay paired, saved with the active operator. Nothing is left
 *  in the archived file, so a device revoked later does not come back with the folder. @param {string} callsign */
function keepDevicesOf(callsign) {
  const call = String(callsign || '').toUpperCase();
  try {
    const pSettings = _readJsonSafe(profileSettingsPath(call), {});
    const rows = rowsOfOperator(pSettings.pairedDevices, server ? server.exportPairedDevices() : [], call);
    if (!rows.length) return;
    const settings = getSettings();
    const mine = Array.isArray(settings.pairedDevices) ? settings.pairedDevices : [];
    const have = new Set(mine.map((/** @type {any} */ d) => d && d.id));
    settings.pairedDevices = mine.concat(rows.filter((d) => !have.has(d.id)));
    saveSettings(settings);
    dropRows([call], new Set(rows.map((d) => d.id)));
  } catch (err) {
    console.error('[multi-op] keeping the paired devices of', call, 'failed:', err.message);
  }
}

onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  server = remoteServer;
  // When the server adds or revokes a device, persist the new list.
  remoteServer.on('paired-devices-changed', (_list, { revokedId = '' } = {}) => {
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
      // and so do devices whose operator has no folder here (lib/paired-device-store.js).
      const { active, others, kept } = groupByOperator(allDevices, activeCall, (call) => fs.existsSync(profileDir(call)));
      const news = kept.filter((d) => !keptSaid.has(d.id));
      if (news.length) {
        news.forEach((d) => keptSaid.add(d.id));
        remoteServer.emit('log', `[Pair] ${news.length} paired device${news.length === 1 ? '' : 's'} of an operator who is not on this computer: still paired, saved with the active operator`);
      }

      // Save current profile's devices through the normal settings path
      settings.pairedDevices = active;
      saveSettings(settings);
      // Pointer-lost hardening: with activeProfile empty, `settings` IS the
      // root file — also mirror the fallback profile's rows into its own
      // profile file so the next healthy boot loads them from the normal path.
      if (!(settings && settings.activeProfile) && activeCall && fs.existsSync(profileDir(activeCall))) {
        try {
          const pPath = profileSettingsPath(activeCall);
          const pSettings = _readJsonSafe(pPath, fs.existsSync(pPath) ? null : {});
          if (!pSettings) throw new Error('its settings file could not be read; not replaced'); // #1413
          pSettings.pairedDevices = active;
          _writeJsonAtomic(pPath, pSettings);
        } catch (err) {
          console.error('[multi-op] pointer-lost paired-devices mirror failed:', err.message);
        }
      }

      // Save other profiles' devices directly to their profile settings files
      const unsaved = new Set();
      for (const [call, devices] of Object.entries(others)) {
        try {
          const pPath = profileSettingsPath(call);
          const pSettings = _readJsonSafe(pPath, fs.existsSync(pPath) ? null : {});
          if (!pSettings) throw new Error('its settings file could not be read; not replaced'); // #1413
          pSettings.pairedDevices = devices;
          _writeJsonAtomic(pPath, pSettings);
        } catch (err) {
          devices.forEach((d) => unsaved.add(d.id));
          console.error('[multi-op] paired-devices save failed for', call, err.message);
        }
      }
      // An operator with no device left is not in that list: take out what was revoked or is saved elsewhere now.
      const idle = operatorsHere().filter((call) => call !== activeCall && !others[call]);
      dropRows(idle, new Set([...allDevices.map((d) => d.id).filter((id) => !unsaved.has(id)), ...(revokedId ? [revokedId] : [])]));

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

return { keepDevicesOf };
};
