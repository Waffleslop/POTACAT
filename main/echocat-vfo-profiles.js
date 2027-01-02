// The VFO profile list as an ECHOCAT device edits it: cleaned, saved, and shown in the windows. Applying a profile
// tunes the radio and stays in connectRemote() in main.js.
/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatVfoProfiles({ onRemoteServer, windows, settingsOwner, saveSettings }) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

// Sanitize a VFO-profile list arriving from a remote client before it
// becomes the persisted source of truth. Nothing on the wire is trusted
// here: a buggy or hostile client could otherwise land malformed entries in
// settings.vfoProfiles and corrupt the popout render / disk state. Rules
// mirror the data model (docs/mobile-handoff-vfo-profiles-sync.md): drop
// non-objects and any entry without a usable frequency; coerce name (≤64) +
// mode to strings; keep filterWidth only when finite and > 0 (never 0).
// Unknown fields are PRESERVED (forward-compat: a future id/updatedAt must
// survive the round trip). Capped so a runaway push can't bloat settings.json.
function sanitizeVfoProfiles(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const p of list) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    const freqKhz = Number(p.freqKhz);
    if (!Number.isFinite(freqKhz) || freqKhz <= 0) continue;
    const clean = { ...p };                 // keep unknown fields (forward-compat)
    clean.freqKhz = freqKhz;
    clean.name = String(p.name == null ? '' : p.name).slice(0, 64);
    clean.mode = p.mode == null ? '' : String(p.mode);
    const fw = Number(p.filterWidth);
    if (Number.isFinite(fw) && fw > 0) clean.filterWidth = fw;
    else delete clean.filterWidth;
    // TX power (watts) — optional; validate/clamp so a bad value can't ride
    // the profile onto the rig. Absent on legacy profiles (apply skips it).
    const tp = Number(p.txPower);
    if (Number.isFinite(tp) && tp >= 0 && tp <= 2000) clean.txPower = tp;
    else delete clean.txPower;
    out.push(clean);
    if (out.length >= 500) break;
  }
  return out;
}

onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  // Phone updated the VFO profile list — single source of truth is
  // `settings.vfoProfiles`. Sanitize the untrusted list, save, then echo back
  // to BOTH the phone (so its local list is the canonical persisted version,
  // reconciled to the cleaned form) and the desktop VFO popout (live refresh of
  // its inline list + Profiles tab).
  remoteServer.on('vfo-profiles-update', ({ profiles }) => {
    settings.vfoProfiles = sanitizeVfoProfiles(profiles);
    saveSettings(settings);
    remoteServer.sendVfoProfiles(settings.vfoProfiles);
    const vfoPopoutWin = windows.get('vfo'), win = windows.get('main');
    if (vfoPopoutWin && !vfoPopoutWin.isDestroyed()) {
      vfoPopoutWin.webContents.send('vfo-profiles-changed', settings.vfoProfiles);
    }
    // Also nudge the main window's renderer in case it's holding a stale
    // copy in memory (Settings panel etc.).
    if (win && !win.isDestroyed()) {
      win.webContents.send('vfo-profiles-changed', settings.vfoProfiles);
    }
    console.log(`[VFO Profiles] Phone updated list — ${settings.vfoProfiles.length} profile(s)`);
  });
});

return {};
};
