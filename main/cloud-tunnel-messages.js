// The Cloud card's buttons for this shack's address: on, off, remove, and the account's other shacks. The tunnel
// itself, its sign-in and its key are lib/cloud-tunnel.js.
const TunnelClaim = require('../lib/tunnel-claim');
const CloudShacks = require('../lib/cloud-shacks');

module.exports = function startCloudTunnelMessages({
  ipcMain, dialog, windows, getSettings, saveSettings, sendCatLog, getCloudTunnel,
}) {
let win = null;
windows.watch('main', (w) => { win = w; });

// Called by main.js at start, where these handlers have always been registered.
function register() {
  ipcMain.handle('cloud-tunnel-enable', async (_e, opts) => {
    if (!getCloudTunnel()) return { error: 'cloud-tunnel module not initialized' };
    try {
      // A name typed on the Cloud card for this shack's own address is kept
      // (machine-scoped) so a later Enable or launch asks for the same one.
      const typed = opts && typeof opts.shackName === 'string' ? CloudShacks.sanitizeShackName(opts.shackName) : '';
      if (typed && typed !== getSettings().cloudShackName) { getSettings().cloudShackName = typed; saveSettings(getSettings()); }
      const state = await getCloudTunnel().enable(typed ? { shackName: typed } : {});
      if (state.enabled && getSettings().cloudTunnelUserOff) { delete getSettings().cloudTunnelUserOff; saveSettings(getSettings()); } // turned on again by hand (not turned off meanwhile, #1386)
      return { ok: true, state };
    } catch (err) {
      const msg = err.message || String(err);
      // The 403 body's billing object says WHY (lapsed grant, failed card)
      // and carries the fix; the renderer shows that sentence, not ours.
      if (msg === 'entitlement-required') return { error: 'entitlement-required', billing: (err.cause && err.cause.body && err.cause.body.billing) || null, message: (err.cause && err.cause.message) || '' };
      if (msg === 'cloudflared-missing') return { error: 'cloudflared-missing' };
      if (msg === 'auth-required') return { error: 'auth-required' };
      sendCatLog('[cloud-tunnel] enable failed: ' + msg);
      // code = the cloud's machine code (e.g. 'no_callsign') so the
      // renderer can route to the fix instead of only printing msg.
      return { error: msg, code: err.code || null };
    }
  });

  // "Remove my Cloud address" (Casey 2026-11-03): the one action that deletes
  // the account's address while other shacks are on it. Confirmed here,
  // naming the shacks that lose it; Off (cloud-tunnel-disable) never does.
  ipcMain.handle('cloud-tunnel-remove-address', async () => {
    if (!getCloudTunnel()) return { error: 'cloud-tunnel module not initialized' };
    const o = await getCloudTunnel().otherShacks();
    const who = (o.connectors.length || o.unclaimed) ? TunnelClaim.describeOthers(o.connectors, o.unclaimed) : '';
    const host = getCloudTunnel().getState().cloudHost || 'your Cloud address';
    const r = await dialog.showMessageBox(win && !win.isDestroyed() ? win : undefined, {
      type: 'warning', title: 'Remove my Cloud address', noLink: true,
      message: `Remove ${host}?`,
      detail: (who ? `${who} ${o.connectors.length + (o.unclaimed ? 1 : 0) > 1 ? 'are' : 'is'} using this address right now and will lose it too. ` : '')
        + 'Your phone and browser will not reach any shack through POTACAT Cloud until a shack turns its Cloud Tunnel on again, which creates the address anew.',
      buttons: ['Remove the address', 'Cancel'], defaultId: 1, cancelId: 1,
    });
    if (r.response !== 0) return { ok: false, cancelled: true };
    try {
      const state = await getCloudTunnel().removeAddress();
      return { ok: true, state };
    } catch (err) {
      return { error: err.message || String(err) };
    }
  });

  // A Cloud address per shack (lib/cloud-shacks.js): the account's shacks
  // and their addresses, and removing one to free a slot (confirmed here,
  // naming the shack and its address).
  ipcMain.handle('cloud-tunnel-shacks', async () => {
    if (!getCloudTunnel()) return { supported: false, shacks: [] };
    return getCloudTunnel().listShacks();
  });
  ipcMain.handle('cloud-tunnel-remove-shack', async (_e, deviceId) => {
    if (!getCloudTunnel()) return { error: 'cloud-tunnel module not initialized' };
    const list = await getCloudTunnel().listShacks();
    const shack = (list.shacks || []).find((x) => x.deviceId === deviceId);
    if (!shack) return { error: 'That shack is not on your account any more.' };
    const r = await dialog.showMessageBox(win && !win.isDestroyed() ? win : undefined, {
      type: 'warning', title: 'Remove a shack address', noLink: true,
      message: `Remove ${shack.cloudHost || 'the Cloud address'} from ${shack.name}?`,
      detail: (shack.self ? 'This is this computer. ' : '')
        + `Your phone and browser will not reach ${shack.name} through POTACAT Cloud until it turns its Cloud Tunnel on again. Its LAN and Tailscale connections keep working.`,
      buttons: ['Remove the address', 'Cancel'], defaultId: 1, cancelId: 1,
    });
    if (r.response !== 0) return { ok: false, cancelled: true };
    try {
      return await getCloudTunnel().removeShack(deviceId);
    } catch (err) {
      return { error: err.message || String(err) };
    }
  });

  ipcMain.handle('cloud-tunnel-disable', async () => {
    if (!getCloudTunnel()) return { error: 'cloud-tunnel module not initialized' };
    try {
      // The operator's own choice: a later trial or payment never turns it back on (cloudTunnelOnWithAccess).
      if (getSettings().cloudTunnelUserOff !== true) { getSettings().cloudTunnelUserOff = true; saveSettings(getSettings()); }
      const state = await getCloudTunnel().disable();
      return { ok: true, state };
    } catch (err) {
      sendCatLog('[cloud-tunnel] disable failed: ' + (err.message || err));
      return { error: err.message || String(err) };
    }
  });
}

return { register };
};
