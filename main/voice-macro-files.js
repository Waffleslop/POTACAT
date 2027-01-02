// Voice macro recordings: the files, their labels, and keeping the VFO window and the ECHOCAT devices in step with them.
// Playing one, and everything else that keys the radio, stays in main.js. Who may send or delete one is decided in lib/remote-server.js.
const fs = require('fs');
const path = require('path');

/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startVoiceMacroFiles({
  app, ipcMain, windows, settingsOwner, saveSettings, onRemoteServer, currentRemoteServer, shackVoiceMacros,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

// Voice macro file storage (shared between desktop and ECHOCAT)
// Up to VOICE_MACRO_MAX slots (0..MAX-1); most users use the first ~8.
const VOICE_MACRO_MAX = 25;
const VOICE_MACRO_DIR = path.join(app.getPath('userData'), 'voice-macros');
function ensureVoiceMacroDir() { if (!fs.existsSync(VOICE_MACRO_DIR)) fs.mkdirSync(VOICE_MACRO_DIR, { recursive: true }); }
function voiceMacroPath(idx) { return path.join(VOICE_MACRO_DIR, `macro-${idx}.webm`); }
// The macro store the ECHOCAT server hydrates clients from: labels and a
// content hash per recorded slot, the audio read only when a client asks
// for a slot whose hash it does not hold. Hashes are cached by mtime/size.
const _voiceMacroHashCache = new Map();
function voiceMacroHash(idx) {
  try {
    const p = voiceMacroPath(idx);
    const st = fs.statSync(p);
    const c = _voiceMacroHashCache.get(idx);
    if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.hash;
    const hash = require('crypto').createHash('sha1').update(fs.readFileSync(p)).digest('hex').slice(0, 16);
    _voiceMacroHashCache.set(idx, { mtimeMs: st.mtimeMs, size: st.size, hash });
    return hash;
  } catch { return ''; }
}
function voiceMacroManifest() {
  const labels = settings.voiceMacroLabels || [];
  const out = [];
  for (let i = 0; i < VOICE_MACRO_MAX; i++) {
    const p = voiceMacroPath(i);
    let st = null;
    try { st = fs.statSync(p); } catch { st = null; }
    if (!st) continue;
    out.push({ idx: i, label: labels[i] || '', hash: voiceMacroHash(i), bytes: st.size });
  }
  return out;
}
function voiceMacroStoreSync() {
  const remoteServer = currentRemoteServer();
  if (!remoteServer || typeof remoteServer.setVoiceMacros !== 'function') return;
  try { ensureVoiceMacroDir(); } catch {}
  remoteServer.setVoiceMacros({
    manifest: voiceMacroManifest(),
    labels: settings.voiceMacroLabels || [],
    audioOf: (idx) => { try { return fs.readFileSync(voiceMacroPath(idx)).toString('base64'); } catch { return null; } },
  });
}
onRemoteServer(() => voiceMacroStoreSync());

// The VFO window draws the voice macro bar from the labels and recordings, so
// every change to either reaches it now, not at its next open (N0KAH
// 2026-10-28: a renamed macro kept its old name until the window was reopened).
function notifyVfoVoiceMacros() {
  const vfoPopoutWin = windows.get('vfo');
  if (vfoPopoutWin && !vfoPopoutWin.isDestroyed()) vfoPopoutWin.webContents.send('voice-macros-changed');
}

onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  // Voice macro sync from ECHOCAT phone
  remoteServer.on('voice-macro-sync', ({ idx, label, audio }) => {
    ensureVoiceMacroDir();
    if (audio) fs.writeFileSync(voiceMacroPath(idx), Buffer.from(audio, 'base64'));
    if (label != null) {
      if (!settings.voiceMacroLabels) settings.voiceMacroLabels = new Array(VOICE_MACRO_MAX).fill('');
      settings.voiceMacroLabels[idx] = label;
      saveSettings(settings);
    }
    // Notify desktop renderer to refresh
    const win = windows.get('main');
    if (win && !win.isDestroyed()) win.webContents.send('voice-macros-updated');
    notifyVfoVoiceMacros();
    console.log(`[Voice] Received macro ${idx} from phone`);
    voiceMacroStoreSync();
    // Echo the saved slot to every client, the uploader included: the phone
    // waits for this as its confirmation, and a second phone or the web
    // client learns of the recording now instead of at its next connect
    // (Casey 2026-10-25: "the desktop didn't confirm it"). Same shape the
    // desktop's own save pushes.
    if (remoteServer && remoteServer.hasClient() && fs.existsSync(voiceMacroPath(idx))) {
      const l = (settings.voiceMacroLabels || [])[idx] || '';
      remoteServer.sendToClient({ type: 'voice-macro-sync', idx, label: l, audio: fs.readFileSync(voiceMacroPath(idx)).toString('base64'), hash: voiceMacroHash(idx) });
    }
  });

  remoteServer.on('voice-macro-delete', ({ idx }) => {
    const p = voiceMacroPath(idx);
    if (fs.existsSync(p)) fs.unlinkSync(p);
    const win = windows.get('main');
    if (win && !win.isDestroyed()) win.webContents.send('voice-macros-updated');
    notifyVfoVoiceMacros();
    voiceMacroStoreSync();
    if (remoteServer && remoteServer.hasClient()) remoteServer.sendToClient({ type: 'voice-macro-delete', idx });
  });
});

// Called by main.js at start, where these handlers have always been registered.
function register() {
  ipcMain.handle('voice-macro-save', (_e, idx, base64) => {
    ensureVoiceMacroDir();
    fs.writeFileSync(voiceMacroPath(idx), Buffer.from(base64, 'base64'));
    const remoteServer = currentRemoteServer();
    // Sync to connected ECHOCAT phone
    if (remoteServer && remoteServer.hasClient()) {
      const label = (settings.voiceMacroLabels || [])[idx] || '';
      remoteServer.sendToClient({ type: 'voice-macro-sync', idx, label, audio: base64, hash: voiceMacroHash(idx) });
    }
    voiceMacroStoreSync();
    notifyVfoVoiceMacros();
    return true;
  });

  ipcMain.handle('voice-macro-load', (_e, idx) => {
    const p = voiceMacroPath(idx);
    if (!fs.existsSync(p)) return null;
    return fs.readFileSync(p).toString('base64');
  });

  ipcMain.handle('voice-macro-delete', (_e, idx) => {
    const p = voiceMacroPath(idx);
    if (fs.existsSync(p)) fs.unlinkSync(p);
    const remoteServer = currentRemoteServer();
    if (remoteServer && remoteServer.hasClient()) {
      remoteServer.sendToClient({ type: 'voice-macro-delete', idx });
    }
    voiceMacroStoreSync();
    notifyVfoVoiceMacros();
    return true;
  });

  ipcMain.handle('voice-macro-list', () => {
    // Remote shack: the macros on offer are the shack's (synced at connect).
    const remoteShackVoice = shackVoiceMacros();
    if (remoteShackVoice) return remoteShackVoice.filled.slice().sort((a, b) => a - b);
    ensureVoiceMacroDir();
    const filled = [];
    for (let i = 0; i < VOICE_MACRO_MAX; i++) { if (fs.existsSync(voiceMacroPath(i))) filled.push(i); }
    return filled;
  });

  ipcMain.handle('voice-macro-labels-save', (_e, labels) => {
    settings.voiceMacroLabels = labels;
    saveSettings(settings);
    const remoteServer = currentRemoteServer();
    if (remoteServer && remoteServer.hasClient()) {
      remoteServer.sendToClient({ type: 'voice-macro-labels', labels });
    }
    notifyVfoVoiceMacros();
    return true;
  });
}

return { register, voiceMacroStoreSync, VOICE_MACRO_MAX };
};
