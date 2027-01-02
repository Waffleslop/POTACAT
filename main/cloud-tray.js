// The POTACAT Cloud mark in the system tray, opening the Cloud panel from it, and the question when two shacks want
// one Cloud address. The tunnel itself is lib/cloud-tunnel.js.
const path = require('path');
const TunnelClaim = require('../lib/tunnel-claim');

module.exports = function startCloudTray({
  appRoot, app, dialog, windows, sendCatLog, getRemoteServer, getCloudTunnel,
}) {
let win = null;
windows.watch('main', (w) => { win = w; });
let cloudTray = null;

// --- POTACAT Cloud tray indicator (#36) ---
// Renders a small system-tray icon with a single Cloud status row.
// Click on the row (or the icon) opens the main window + asks the
// renderer to show the POTACAT Cloud settings panel (#35).
function createCloudTray(initialState) {
  if (cloudTray) return; // idempotent
  try {
    const { Tray, Menu, nativeImage } = require('electron');
    let trayIcon;
    if (process.platform === 'win32') {
      trayIcon = path.join(appRoot, 'assets', 'icon.ico');
    } else {
      const img = nativeImage.createFromPath(path.join(appRoot, 'assets', 'icon-256.png'));
      trayIcon = img.resize({ width: 16, height: 16 });
    }
    cloudTray = new Tray(trayIcon);
    cloudTray._Menu = Menu; // stash for refresh
    cloudTray.on('click', () => focusMainWindowAndOpenCloudPanel());
    refreshCloudTray(initialState);
  } catch (err) {
    sendCatLog('[cloud-tray] create failed: ' + (err.message || err));
  }
}

function refreshCloudTray(state) {
  if (!cloudTray || cloudTray.isDestroyed?.()) return;
  const Menu = cloudTray._Menu;
  let label;
  if (!state || !state.enabled) {
    label = '🌐 LAN only';
  } else if (state.status === 'live' && state.origin && state.origin.state !== 'ok' && state.origin.state !== 'pending') {
    label = '🌐 Cloud up · POTACAT not answering';
  } else if (state.status === 'held') {
    label = '🌐 Cloud · another shack has the address';
  } else if (state.status === 'live') {
    label = `🌐 Cloud · ${state.cloudHost || '(unknown host)'}${state.others ? ' (another shack too)' : ''}`;
  } else {
    label = '🌐 Cloud · reconnecting…';
  }
  cloudTray.setToolTip(`POTACAT — ${label}`);
  // ECHOCAT Web over the tunnel: a live cloudHost is a URL any browser
  // can open (sign-in at login.potacat.com).
  const originOk = !(state && state.origin) || state.origin.state === 'ok';
  const openInBrowser = (state && state.enabled && state.status === 'live' && state.cloudHost && originOk)
    ? [{ label: 'Open in browser', click: () => { try { require('electron').shell.openExternal('https://' + state.cloudHost); } catch {} } }]
    : [];
  try {
    cloudTray.setContextMenu(Menu.buildFromTemplate([
      { label, click: () => focusMainWindowAndOpenCloudPanel() },
      ...openInBrowser,
      { type: 'separator' },
      { label: 'Open POTACAT', click: () => focusMainWindowAndOpenCloudPanel(false) },
      { label: 'Quit', click: () => app.quit() },
    ]));
  } catch (err) {
    sendCatLog('[cloud-tray] refresh failed: ' + (err.message || err));
  }
}

function focusMainWindowAndOpenCloudPanel(openPanel = true) {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (openPanel) {
    try { win.webContents.send('open-settings-panel', { panel: 'cloud-tunnel' }); } catch {}
  }
}

// One shack per Cloud address: the question, and the notices on every surface.
let _cloudConflictAsking = false;
async function cloudTunnelAskConflict(c) {
  if (!getCloudTunnel() || _cloudConflictAsking) return;
  const d = TunnelClaim.conflictDialog(c.connectors, c.unclaimed, getCloudTunnel().getState().cloudHost, c.ownAddress);
  // Headless (a Pi shack) has nobody to ask: hold, and say how to choose.
  if (!win || win.isDestroyed()) {
    sendCatLog(`[cloud-tunnel] ${d.message} This shack's Cloud Tunnel is held; open POTACAT on this computer, or turn the tunnel off on the other one, to choose.`);
    await getCloudTunnel().resolveConflict('cancel');
    return;
  }
  _cloudConflictAsking = true;
  try {
    const r = await dialog.showMessageBox(win, { type: 'question', title: d.title, message: d.message, detail: d.detail, buttons: d.buttons, defaultId: d.defaultId, cancelId: d.cancelId, noLink: true });
    const after = await getCloudTunnel().resolveConflict(d.choices[r.response] || 'cancel');
    // "Give this shack its own address" with no name chosen yet: the Cloud
    // card asks for it (lib/cloud-shacks.js).
    if (after && after.ownAddress) focusMainWindowAndOpenCloudPanel();
  } finally {
    _cloudConflictAsking = false;
  }
}
function cloudShackNotice(text, kind) {
  const remoteServer = getRemoteServer();
  sendCatLog('[cloud-tunnel] ' + text);
  if (win && !win.isDestroyed()) win.webContents.send('app-notice', { text, kind: 'warn', duration: 12000 });
  if (remoteServer && remoteServer.hasClient && remoteServer.hasClient()) remoteServer.sendToClient({ type: 'cloud-shack-notice', kind, text });
}

return { createCloudTray, refreshCloudTray, cloudTunnelAskConflict, cloudShackNotice };
};
