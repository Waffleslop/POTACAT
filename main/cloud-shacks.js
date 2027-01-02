// Pairing this computer with a shack of the same Cloud account: finding the shacks, pairing, and pairing again.
// The account itself, the dial to a shack and the remote session stay in main.js.
const CloudShacks = require('../lib/cloud-shacks');
const { tsWssUrl } = require('../lib/remote-client');

module.exports = function startCloudShacks({
  ipcMain, settingsOwner, saveSettings, sendCatLog, sendShackList, getCloudIpc, ensureCloudDeviceRegistered, doPairAccountRedeem,
  tearDownRemoteClient, ensureRemoteClient,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

// Called by main.js at start, where these handlers have always been registered.
function register() {
  // ─── Cloud-attested pair flow (Path 1, v1.9) ───────────────────────
  //
  // The magic "sign in, see your shacks, one-click pair" path. Used by
  // the welcome screen and the Remote Radios "+ Add new" flow.
  //
  // 1. cloud-find-shacks — ensures this desktop is registered as a
  //    client in cloud_devices, then lists every shack on the same
  //    account. Returns [{deviceId, name, rigModel, lastSeenAt, …}].
  // 2. cloud-pair-shack — authorizePair to mint a pairToken, then
  //    dial the shack and POST /api/pair-account with the token. The
  //    shack verifies the token against cloud, mints a long-lived
  //    deviceToken flagged accountLinked:true (no expiry), returns it.
  //    Persisted into settings.connectionTargets[] as `trust: 'account'`.

  ipcMain.handle('cloud-find-shacks', async () => {
    const cloudIpc = getCloudIpc();
    if (!cloudIpc) return { error: 'Cloud not initialized' };
    if (!settings.cloudAccessToken) return { error: 'Not signed in to POTACAT Cloud' };
    const sync = cloudIpc.getCloudSync();
    if (!sync) return { error: 'Cloud sync unavailable' };
    // Ensure THIS desktop is registered first — without that, the
    // /authorize step later would reject because the client_device_id
    // isn't known to the cloud yet.
    try { await ensureCloudDeviceRegistered(); }
    catch (err) { return { error: 'Could not register this device: ' + (err.message || err) }; }
    try {
      const r = await sync.listDevices('shack');
      // A shack whose Cloud address another shack of the account answers
      // (holds_cloud_host: false) is left out, as login.potacat.com does.
      const shacks = CloudShacks.listableShacks(r && r.devices);
      // Don't surface our own row if this desktop happens to be a shack.
      const filtered = shacks.filter(s => s.device_id !== settings.cloudDeviceId);
      return { ok: true, shacks: filtered };
    } catch (err) {
      return { error: err.message || String(err) };
    }
  });

  ipcMain.handle('cloud-pair-shack', (_e, shackDeviceId) => cloudPairShackById(shackDeviceId));

  // Re-pair a shack whose pairing the shack refused (expired / removed there).
  // Account-linked: find it again in the Cloud account (same fingerprint or
  // tunnel host) and pair in one click, replacing the dead row. Others need a
  // fresh link from the shack, which the caller is told.
  ipcMain.handle('connection-targets-repair', async (_e, id) => {
    const old = (settings.connectionTargets || []).find(t => t && t.id === id);
    if (!old) return { ok: false, error: 'That shack is no longer in the list.' };
    if (old.kind === 'pass') return { ok: false, error: 'A Guest Pass cannot be re-paired. Ask the owner for a fresh pass.' };
    if (!(old.trust === 'account' || old.accountLinked)) {
      return { ok: false, needsLink: true, error: 'On the shack, click Pair my device... on the ECHOCAT card, copy the link, and paste it in the box at the top.' };
    }
    if (!settings.cloudAccessToken) return { ok: false, error: 'Sign in to POTACAT Cloud first (Settings > Cloud), then Re-pair.' };
    const cloudIpc = getCloudIpc();
    if (!cloudIpc || !cloudIpc.getCloudSync()) return { ok: false, error: 'Cloud sync unavailable' };
    let shacks = [];
    try {
      await ensureCloudDeviceRegistered();
      const r = await cloudIpc.getCloudSync().listDevices('shack');
      shacks = Array.isArray(r && r.devices) ? r.devices : [];
    } catch (err) { return { ok: false, error: 'Could not list your shacks: ' + (err.message || err) }; }
    const norm = (x) => String(x || '').toUpperCase().replace(/:/g, '');
    const match = shacks.find(s => s && old.fingerprint && norm(s.fingerprint) === norm(old.fingerprint))
      || shacks.find(s => s && old.cloudHost && (s.cloud_host || s.cloudHost) === old.cloudHost)
      || shacks.find(s => s && (s.name || '') === (old.name || ''));
    if (!match) return { ok: false, error: 'That shack is not in your Cloud account any more. Turn on Cloud on the shack, then try again.' };
    const r = await cloudPairShackById(match.device_id || match.deviceId);
    if (!r || !r.ok) return { ok: false, error: (r && r.error) || 'Re-pair failed' };
    if (r.targetId !== id) {
      settings.connectionTargets = (settings.connectionTargets || []).filter(t => t.id !== id);
    }
    if (settings.activeTargetId === id || settings.activeTargetId === r.targetId) {
      tearDownRemoteClient();
      settings.activeTargetId = r.targetId;
    }
    saveSettings(settings);
    ensureRemoteClient();
    sendShackList();
    sendCatLog(`[RemoteClient] Re-paired with ${old.name || 'the shack'} through the Cloud account`);
    return { ok: true, targetId: r.targetId };
  });
}

async function cloudPairShackById(shackDeviceId) {
  const cloudIpc = getCloudIpc();
  if (!cloudIpc) return { error: 'Cloud not initialized' };
  if (!settings.cloudAccessToken) return { error: 'Not signed in to POTACAT Cloud' };
  const sync = cloudIpc.getCloudSync();
  if (!sync) return { error: 'Cloud sync unavailable' };
  if (!shackDeviceId) return { error: 'shackDeviceId required' };
  const pairErrors = require('../lib/cloud-pair-errors');

  // Register (or refresh) this computer first, as cloud-find-shacks does:
  // a pair never runs on a stale or missing directory row.
  const reg = await ensureCloudDeviceRegistered('pair').catch((err) => ({ error: err }));
  if (reg && reg.error) return { error: pairErrors.cloudRegisterErrorText(reg.error) };

  // Mint a pairToken from the cloud. The cloud verifies same-account
  // and binds the token to our clientDeviceId.
  let authz;
  try {
    authz = await sync.authorizePair(shackDeviceId, {
      clientDeviceId: settings.cloudDeviceId,
      clientFingerprint: '', // laptops don't have a server cert; left blank
    });
  } catch (err) {
    sendCatLog(`[cloud-pair] authorize failed: ${err.code || ''} ${err.message || err}`);
    return { error: pairErrors.cloudPairErrorText(err) };
  }
  if (!authz || !authz.pairToken || !authz.shack) {
    return { error: 'cloud authorize returned no token' };
  }

  // Build a connection target from the shack metadata the cloud
  // gave us, then dial it with the pairToken. Three legs as usual:
  // LAN → Tailscale → Cloud Tunnel.
  const shack = authz.shack;
  const candidates = [];
  if (shack.lanHost) candidates.push({ leg: 'lan', wssUrl: shack.lanHost, pin: shack.fingerprint });
  if (shack.tsHost) candidates.push({ leg: 'tailscale', wssUrl: tsWssUrl(shack.tsHost), pin: shack.fingerprint });
  if (shack.cloudHost) candidates.push({ leg: 'cloud', wssUrl: `wss://${shack.cloudHost}`, pin: '' });
  if (candidates.length === 0) {
    return { error: 'Shack has no reachable hosts on file. Ask it to come online once so it can update its hosts.' };
  }

  let lastErr = null;
  for (const cand of candidates) {
    try {
      const result = await doPairAccountRedeem(cand.wssUrl, cand.pin, authz.pairToken, shack.deviceId);
      if (!Array.isArray(settings.connectionTargets)) settings.connectionTargets = [];
      const row = {
        id: result.deviceId || ('ct_' + Date.now().toString(36)),
        name: shack.name || 'Remote shack',
        serviceName: shack.name || '',
        rigModel: shack.rigModel || '',
        fingerprint: result.fingerprint || shack.fingerprint || '',
        deviceToken: result.deviceToken,
        lanHost: shack.lanHost || '',
        tsHost: shack.tsHost || '',
        cloudHost: shack.cloudHost || '',
        pairedAt: Date.now(),
        expiresAt: null,
        trust: 'account',
        accountLinked: true,
        lastConnectedAt: Date.now(),
        lastReachableLeg: cand.leg,
      };
      settings.connectionTargets = settings.connectionTargets.filter(t => t.id !== row.id);
      settings.connectionTargets.push(row);
      saveSettings(settings);
      sendShackList();
      sendCatLog(`[cloud-pair] OK via ${cand.leg}: ${shack.name} → ${row.id}`);
      return { ok: true, targetId: row.id, leg: cand.leg, name: shack.name };
    } catch (err) {
      lastErr = err;
      sendCatLog(`[cloud-pair] ${cand.leg} leg failed: ${err.message || err}`);
    }
  }
  return { error: lastErr ? (lastErr.message || String(lastErr)) : 'all legs failed' };
}

return { register };
};
