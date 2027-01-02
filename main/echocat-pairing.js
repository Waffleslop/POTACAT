// What the ECHOCAT server tells main.js about pairing: the list of paired devices changed, or the list of pair links changed.
// Both are written to the settings (each operator profile keeps its own devices) and shown in the main window.
// Who may pair, the one-time codes and the time limits are decided in lib/remote-server.js, not here.
// Each handler is attached to every new server through onRemoteServer (main.js).
const fs = require('fs');
const path = require('path');
const { loadAll, groupByOperator, countByOperator, archiveNote } = require('../lib/paired-device-store');
const { createRevokedPairings, FILE_NAME } = require('../lib/revoked-pairings');
const { profileCallFromDirName } = require('../lib/profile-dirs');

/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatPairing({
  onRemoteServer, getSettings, saveSettings, getWin, profileDir, profileSettingsPath, _readJsonSafe, _writeJsonAtomic,
}) {
/** The server whose list last changed, for its log. @type {RemoteServer | null} */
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

/** @param {string} line */
function log(line) {
  if (server) server.emit('log', line); else console.log(line);
}

/** An operator whose settings file cannot be used, said once until it works again. */
const fileSaid = new Set();
/** @param {string} call @param {any} [err] */
function fileTrouble(call, err) {
  if (!err) { fileSaid.delete(call); return; }
  if (fileSaid.has(call)) return;
  fileSaid.add(call);
  log(`[Pair] The settings file of ${call} could not be used for the list of paired devices (${err.code || err.message}); trying again at the next change`);
}

/** An operator's settings file, to change and write back. Throws when it is there but cannot be read. @param {string} call */
function openFile(call) {
  const pPath = profileSettingsPath(call);
  const pSettings = _readJsonSafe(pPath, fs.existsSync(pPath) ? null : {});
  if (!pSettings) throw new Error('it could not be read; not replaced'); // #1413
  return { pPath, pSettings };
}

/** Every device revoked on this computer, kept apart from the settings files. */
const revoked = createRevokedPairings(path.join(path.dirname(profileDir('X')), FILE_NAME), log);

/** Take rows out of the files of operators they are no longer saved with: an old copy left behind would bring back
 *  its old expiry. Rows nobody knows are left alone. A file that cannot be used is tried again at the next change.
 *  @param {string[]} calls @param {Set<string>} ids */
function dropRows(calls, ids) {
  if (!ids.size) return;
  for (const call of calls) {
    try {
      const { pPath, pSettings } = openFile(call);
      const rows = Array.isArray(pSettings.pairedDevices) ? pSettings.pairedDevices : [];
      const left = rows.filter((/** @type {any} */ d) => !(d && ids.has(d.id)));
      if (left.length !== rows.length) {
        pSettings.pairedDevices = left;
        _writeJsonAtomic(pPath, pSettings);
      }
      fileTrouble(call);
    } catch (err) { fileTrouble(call, err); }
  }
}

const activeCallNow = () => { const s = getSettings() || {}; return String(s.activeProfile || s.myCallsign || '').toUpperCase(); };

/** The devices saved with one operator; none when the file cannot be read. @param {string} call @returns {any[]} */
function rowsIn(call) {
  try {
    const rows = openFile(call).pSettings.pairedDevices;
    return Array.isArray(rows) ? rows.filter((d) => d && d.id) : [];
  } catch { return []; }
}

/** The devices in the root settings.json, where a lost operator pointer once put them. The server loads them too. */
function rootRows() {
  const root = _readJsonSafe(path.join(path.dirname(path.dirname(profileDir('X'))), 'settings.json'), null);
  return root && root.pairedDevices;
}

/** Every paired device: the server's list, or the files' while ECHOCAT is off. @param {RemoteServer | null} rs */
const allDevicesNow = (rs) => (rs ? rs.exportPairedDevices() : loadAll(operatorsHere(), rowsIn, rootRows, revoked.ids()));

/** What the Archive question says about each operator's devices, by callsign. @param {RemoteServer | null} rs */
function archiveNotes(rs) {
  return Object.fromEntries(Object.entries(countByOperator(allDevicesNow(rs))).map(([call, n]) => [call, archiveNote(n)]));
}

/** An operator is about to be archived. What happens to their devices is decided here and nowhere else: each one is
 *  revoked, as with Revoke, and the Archive question says so (archiveNote). This only looks; call what it returns
 *  once the folder has moved, so that an archive that fails unpairs nothing.
 *  @param {string} callsign @param {RemoteServer | null} rs */
function unpairOnArchive(callsign, rs) {
  const call = String(callsign || '').toUpperCase();
  // No mark: theirs in their own file, otherwise nobody's in particular (the active operator's), and left alone.
  const isTheirs = (/** @type {any} */ d, unmarked = '') => String(d.profileCallsign || unmarked).toUpperCase() === call;
  const inFile = rowsIn(call);
  const ids = new Set([...inFile.filter((d) => isTheirs(d, call)), ...allDevicesNow(rs).filter((d) => isTheirs(d))].map((d) => d.id));
  // Another operator's device whose only saved copy goes away with this folder.
  const elsewhere = new Set(operatorsHere().filter((c) => c !== call).flatMap(rowsIn).map((d) => d.id));
  const strays = inFile.filter((d) => !ids.has(d.id) && !elsewhere.has(d.id) && !revoked.ids().has(d.id));
  return () => {
    try {
      for (const id of ids) revoked.add(id); // all of them first: this holds whatever happens next
      if (rs) {
        for (const id of ids) rs.revokeDevice(id); // drops a connected one, and saves the lists
        if (strays.length) rs.emit('paired-devices-changed', rs.listPairedDevices());
        return;
      }
      const settings = getSettings();
      const mine = Array.isArray(settings.pairedDevices) ? settings.pairedDevices : [];
      const next = mine.filter((/** @type {any} */ d) => d && !ids.has(d.id)).concat(strays);
      if (next.length !== mine.length || strays.length) {
        settings.pairedDevices = next;
        saveSettings(settings);
      }
      dropRows(operatorsHere().filter((c) => c !== activeCallNow()), ids);
    } catch (err) {
      log(`[Pair] The saved lists could not be changed after ${call} was archived (${err.code || 'error'}). Their devices are unpaired`);
    }
  };
}

onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  // When the server adds or revokes a device, persist the new list.
  remoteServer.on('paired-devices-changed', (_list, { revokedId = '' } = {}) => {
    const settings = getSettings();
    const win = getWin();
    server = remoteServer;
    if (revokedId) revoked.add(revokedId); else revoked.save();
    // The revoked list could not be read at start, and a file brought a device back: out again.
    const back = remoteServer.exportPairedDevices().find((d) => revoked.ids().has(d.id));
    if (back) { remoteServer.revokeDevice(back.id); return; }
    try {
      const allDevices = remoteServer.exportPairedDevices();
      // Fall back to myCallsign when the activeProfile pointer is empty/lost
      // (ad65f71 drift class) so new pairings land in a profile file the
      // loader reads, instead of being stranded under '' in root settings
      // (the W7RTA "revoked after updates" mechanism).
      const activeCall = String((settings && settings.activeProfile) || (settings && settings.myCallsign) || '').toUpperCase();

      // Group by profileCallsign; unstamped legacy devices fall back to active profile
      // and so do devices whose operator has no folder or no usable file here (lib/paired-device-store.js).
      const { active, others, kept } = groupByOperator(allDevices, activeCall, (call) => fs.existsSync(profileDir(call)));
      const news = kept.filter((d) => !keptSaid.has(d.id));
      if (news.length) {
        news.forEach((d) => keptSaid.add(d.id));
        remoteServer.emit('log', `[Pair] ${news.length} paired device${news.length === 1 ? '' : 's'} of an operator who is not on this computer: still paired, saved with the active operator`);
      }

      // Save other profiles' devices directly to their profile settings files. First, so that what
      // cannot be saved there is saved with the active operator below.
      for (const [call, devices] of Object.entries(others)) {
        try {
          const { pPath, pSettings } = openFile(call);
          pSettings.pairedDevices = devices;
          _writeJsonAtomic(pPath, pSettings);
          fileTrouble(call);
        } catch (err) {
          active.push(...devices);
          fileTrouble(call, err);
        }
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

      // An operator with no device left is not in that list: take out what was revoked or is saved elsewhere by now.
      const idle = operatorsHere().filter((call) => call !== activeCall && !others[call]);
      dropRows(idle, new Set([...allDevices.map((d) => d.id), ...revoked.ids()]));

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

return { unpairOnArchive, archiveNotes, revokedIds: () => revoked.ids() };
};
