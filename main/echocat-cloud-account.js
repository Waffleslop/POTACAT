// The POTACAT Cloud account as an ECHOCAT device uses it: sign in and out, status, sync, upload, and paying.
// lib/remote-server.js decides which devices may ask; the account itself and the sync are lib/cloud-ipc.js.
const CloudBillingUi = require('../lib/cloud-billing-ui');

/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatCloudAccount({
  onRemoteServer, settingsOwner, tunnelOwner, saveSettings, sendCatLog, getCloudIpc, teardownCloudDeviceHeartbeat, localQsoCount,
}) {
let settings = null;
let cloudTunnel = null;
settingsOwner.watch((s) => { settings = s; });
tunnelOwner.watch((t) => { cloudTunnel = t; });

onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  // ── Cloud Sync via ECHOCAT ──────────────────────────────────────
  // Bridge ECHOCAT cloud messages to the existing IPC handlers
  const cloudBridge = (event, handler) => {
    remoteServer.on(event, async (...args) => {
      const reply = args[args.length - 1]; // last arg is always the reply callback
      try {
        const result = await handler(...args.slice(0, -1));
        reply(result);
      } catch (err) {
        reply({ error: err.message });
      }
    });
  };

  // ECHOCAT ask 2026-11-21 item 3 (Casey: yes; this one case changes "the door
  // is set at the desktop only"): an owner device turns the Cloud Tunnel ON,
  // only while the account has Cloud access. A Guest Pass never reaches here
  // (remote-server refuses it). Off stays a desktop choice.
  cloudBridge('cloud-tunnel-enable', async () => {
    if (!cloudTunnel) return { ok: false, error: 'not_ready', message: 'The Cloud Tunnel is not ready on the desktop yet.' };
    if (!settings.cloudAccessToken) return { ok: false, error: 'signed_out', message: 'Sign in to POTACAT Cloud first.' };
    if (!CloudBillingUi.hasAccess(settings.cloudSubscriptionCache)) return { ok: false, error: 'no_access', message: 'This account has no Cloud access. Start a trial or subscribe first.' };
    if (cloudTunnel.getState().enabled && !cloudTunnel.getState().addressGone) return { ok: true };
    const st = await cloudTunnel.enable({});
    if (st.enabled && settings.cloudTunnelUserOff) { delete settings.cloudTunnelUserOff; saveSettings(settings); }
    sendCatLog('[cloud-tunnel] turned on from an ECHOCAT device (the account has Cloud access)');
    return { ok: true };
  });

  cloudBridge('cloud-login', async (msg) => {
    if (!getCloudIpc()) return { error: 'Cloud not initialized' };
    const sync = getCloudIpc().getCloudSync();
    const deviceId = (() => { if (!settings.cloudDeviceId) { settings.cloudDeviceId = require('crypto').randomUUID(); saveSettings(settings); } return settings.cloudDeviceId; })();
    const result = await sync._post('/v1/auth/login', { email: msg.email, password: msg.password, deviceId }, true);
    settings.cloudAccessToken = result.accessToken;
    settings.cloudRefreshToken = result.refreshToken;
    settings.cloudUser = result.user;
    saveSettings(settings);
    // Same funnel as the Settings-tab login: fresh client for the NEW
    // tokens (the old one kept the previous session's until restart) and
    // a device re-registration so the heartbeat isn't on the old client.
    getCloudIpc().cloudSessionChanged('signin');
    return { success: true, user: result.user };
  });

  cloudBridge('cloud-register', async (msg) => {
    if (!getCloudIpc()) return { error: 'Cloud not initialized' };
    const sync = getCloudIpc().getCloudSync();
    const deviceId = (() => { if (!settings.cloudDeviceId) { settings.cloudDeviceId = require('crypto').randomUUID(); saveSettings(settings); } return settings.cloudDeviceId; })();
    const result = await sync._post('/v1/auth/register', { email: msg.email, password: msg.password, callsign: msg.callsign, displayName: msg.callsign, deviceId, signup: { client: 'echocat-device', entry: 'settings' } }, true);
    settings.cloudAccessToken = result.accessToken;
    settings.cloudRefreshToken = result.refreshToken;
    settings.cloudUser = result.user;
    // Same as the desktop's own sign-up (lib/cloud-ipc.js): a new account syncs from the first contact.
    settings.cloudSyncEnabled = true;
    saveSettings(settings);
    // Fresh client + device registration (see cloud-login above) so the
    // welcome screen's "find your shacks" flow has this desktop at once.
    getCloudIpc().cloudSessionChanged('register');
    return { success: true, user: result.user };
  });

  cloudBridge('cloud-logout', async () => {
    teardownCloudDeviceHeartbeat();
    if (settings.cloudRefreshToken) {
      try {
        const sync = getCloudIpc().getCloudSync();
        await sync._post('/v1/auth/logout', { refreshToken: settings.cloudRefreshToken }, true);
      } catch {}
    }
    settings.cloudAccessToken = null;
    settings.cloudRefreshToken = null;
    settings.cloudUser = null;
    settings.cloudLastSyncTimestamp = null;
    settings.cloudLastSyncAt = null;
    saveSettings(settings);
    // Drop the cached client (and its sync timer) and the device heartbeat
    // so nothing keeps talking to the cloud with the signed-out tokens.
    if (getCloudIpc()) getCloudIpc().cloudSessionChanged('signout');
    return { success: true };
  });

  cloudBridge('cloud-get-status', async () => {
    if (!settings.cloudAccessToken) return { loggedIn: false };
    // The web client's Cloud section draws the trial countdown, the billing
    // strip and the subscribe/manage buttons from `subscription` (live, with
    // the cached copy when the cloud is unreachable) — the same object the
    // desktop card renders from.
    const subscription = getCloudIpc() ? ((await getCloudIpc().refreshSubscription('web-status')) || getCloudIpc().cachedSubscription()) : null;
    return {
      loggedIn: true,
      user: settings.cloudUser,
      subscription,
      localQsos: localQsoCount(),
      checkout: getCloudIpc() ? getCloudIpc().checkoutState() : null,
      lastSyncAt: settings.cloudLastSyncAt,
      ...(getCloudIpc() ? getCloudIpc().pendingStatus() : { pendingChanges: 0 }),
      sync: {
        totalQsos: settings.cloudTotalQsos ?? null,
        deviceCount: settings.cloudDeviceCount ?? null,
      },
    };
  });

  // Stripe from an ECHOCAT client (web + app): main mints the URL and hands
  // it back; the CLIENT opens it in its own browser/tab, because the system
  // browser on the shack PC is no use to a phone. The checkout watch still
  // runs here, so the activation reaches every surface.
  cloudBridge('cloud-stripe-checkout', async (msg) => {
    if (!getCloudIpc()) return { error: 'Cloud not initialized' };
    return getCloudIpc().startCheckout(msg && msg.plan, 'echocat', { noOpen: true });
  });
  cloudBridge('cloud-stripe-portal', async () => {
    if (!getCloudIpc()) return { error: 'Cloud not initialized' };
    return getCloudIpc().portalUrl();
  });

  cloudBridge('cloud-sync-now', async () => {
    if (!getCloudIpc()) return { error: 'Cloud not initialized' };
    // The same cycle as the desktop button. This used to pass no-op
    // callbacks, so a sync started from a mobile device advanced the pull
    // cursor past QSOs it then threw away.
    return getCloudIpc().syncNow();
  });

  cloudBridge('cloud-bulk-upload', async () => {
    if (!getCloudIpc()) return { error: 'Cloud not initialized' };
    return getCloudIpc().uploadFullLog();
  });

  cloudBridge('cloud-verify-subscription', async () => {
    if (!getCloudIpc()) return { error: 'Cloud not initialized' };
    const sync = getCloudIpc().getCloudSync();
    return await sync.verifySubscription();
  });

  cloudBridge('cloud-save-bmac-email', async (bmacEmail) => {
    if (!getCloudIpc()) return { error: 'Cloud not initialized' };
    settings.cloudBmacEmail = bmacEmail;
    saveSettings(settings);
    const sync = getCloudIpc().getCloudSync();
    return await sync._authedRequest('POST', '/v1/subscription/set-bmac-email', { bmacEmail });
  });
});

return {};
};
