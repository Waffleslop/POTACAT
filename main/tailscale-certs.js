// The certificate Tailscale issues for this computer, which a phone needs to reach ECHOCAT over the tailnet.
module.exports = function startTailscaleCerts({ app, ipcMain, sendCatLog, getRemoteServer, connectRemote }) {
// Ensure ECHOCAT is serving a Tailscale-issued LE cert before we
// hand a pair URL to the user. iOS rejects self-signed certs at
// the trust evaluation (NSAllowsLocalNetworking neuters
// NSAllowsArbitraryLoads in the current iOS app build), so any
// pair attempt against self-signed dies with "network request
// failed". This makes the cert step transparent: first pair
// click on a Tailscale-enabled machine issues the cert + restarts
// the server in-line; subsequent clicks are instant because the
// cached cert is reused.
//
// progressCb is invoked with short status strings so the popout
// can show what's happening during the (potentially 10-60s) cert
// issuance. Returns {error} on hard failure, {warn} on a soft
// problem (e.g. Tailscale missing — pair will likely fail but we
// still show the QR), or null on success.
// The last reason `tailscale cert` failed ('' once one is issued), so the
// Settings card can say why phones cannot connect over the tailnet.
let _tailscaleCertError = '';
async function ensureTailscaleCertReady(progressCb) {
  const { refreshTailscaleStatus, loadCachedTailscaleCert, issueTailscaleCert, describeTailscaleNotReady } = require('../lib/remote-server');
  const certDir = app.getPath('userData');
  const ts = await refreshTailscaleStatus();
  // Only "already set up" if the cached cert matches the machine's
  // CURRENT tailnet hostname — a tailnet/device rename leaves a
  // long-valid cert for a dead name that iOS rejects on every leg.
  const expectedHost = ts && ts.loggedIn && ts.hostname ? ts.hostname : null;
  if (loadCachedTailscaleCert(certDir, expectedHost)) return null; // already set up
  if (!ts) {
    return { warn: 'Tailscale not detected. iOS pair will likely fail. Install Tailscale to fix.' };
  }
  if (!ts.loggedIn || ts.state !== 'running') { // Starting is signed in, but certs need Running
    return { warn: describeTailscaleNotReady(ts) + ' Then try again.' };
  }
  if (!ts.magicDNS) {
    return { warn: 'Tailscale MagicDNS is disabled in your tailnet. Enable it at https://login.tailscale.com/admin/dns (DNS → MagicDNS) and try again.' };
  }
  progressCb(`Issuing TLS cert for ${ts.hostname} (first time can take ~30s)…`);
  try {
    await issueTailscaleCert(certDir, ts.hostname);
  } catch (err) {
    // Without a Tailscale cert the phone's tailnet leg meets the
    // self-signed cert and iOS refuses it, so this must reach the log.
    sendCatLog(`[Tailscale] Cert for ${ts.hostname} not issued — phones cannot connect over Tailscale until it is: ${err.message}`);
    _tailscaleCertError = err.message;
    return { error: err.message };
  }
  _tailscaleCertError = '';
  progressCb('Reloading ECHOCAT with new cert…');
  if (getRemoteServer() && getRemoteServer().running) {
    try { await getRemoteServer().stop(); } catch {}
    connectRemote();
    // connectRemote starts the server async via .listen() callback;
    // wait briefly for it to come up so the next createPairingToken
    // call hits the new instance.
    for (let i = 0; i < 50; i++) {
      if (getRemoteServer() && getRemoteServer().running) break;
      await new Promise(r => setTimeout(r, 100));
    }
  }
  return null;
}

// Called by main.js at start, where these handlers have always been registered.
function register() {
  // --- Tailscale TLS cert IPC ---
  // Status query and (legacy) explicit-issue handler. The pair-QR
  // flow now does the cert setup automatically, but the IPCs stay
  // for the Settings UI status display and as a manual "renew"
  // hook when a user wants to force a refresh.
  ipcMain.handle('echocat-tailscale-status', async () => {
    const { refreshTailscaleStatus, tailscaleProbeState, tailnetIpFromInterfaces, loadCachedTailscaleCert, describeTailscaleNotReady, summarizeTailscaleProbe, describeTailscaleFallback } = require('../lib/remote-server');
    const certDir = app.getPath('userData');
    const ts = await refreshTailscaleStatus();
    const probe = tailscaleProbeState();
    const ipFromInterfaces = tailnetIpFromInterfaces();
    // Pass the current hostname so a cert left over from a renamed
    // tailnet/device reads as "not set up" in the Settings UI.
    const cached = loadCachedTailscaleCert(certDir, ts && ts.loggedIn && ts.hostname ? ts.hostname : null);
    return {
      installed: !!ts,
      loggedIn: ts ? !!ts.loggedIn : false,
      magicDNS: ts ? !!ts.magicDNS : false,
      hostname: ts && ts.hostname ? ts.hostname : null,
      backendState: ts ? ts.backendState : null,
      state: ts ? ts.state : null,
      notReady: describeTailscaleNotReady(ts),
      certCached: !!cached,
      certExpiresAt: cached ? cached.validTo.toISOString() : null,
      daysLeft: cached ? Math.floor(cached.daysLeft) : null,
      // The tailnet address seen on this PC's interfaces (null = none), and
      // why the CLI gave nothing: the card tells the operator which it is.
      ipFromInterfaces: ipFromInterfaces || null,
      cliError: ts ? '' : (summarizeTailscaleProbe(probe) || probe.error || ''),
      // #313: the card's status line when the address is there but the
      // command gave no signed-in answer ('' otherwise).
      fallbackNote: describeTailscaleFallback(ts, probe, ipFromInterfaces),
      certError: cached ? '' : _tailscaleCertError,
      platform: process.platform,
    };
  });

  ipcMain.handle('echocat-issue-tailscale-cert', async () => {
    const { refreshTailscaleStatus, issueTailscaleCert, describeTailscaleNotReady } = require('../lib/remote-server');
    const certDir = app.getPath('userData');
    const ts = await refreshTailscaleStatus();
    if (!ts) {
      return { ok: false, error: 'Tailscale CLI not found. Install Tailscale and sign in, then try again.' };
    }
    if (!ts.loggedIn || ts.state !== 'running') {
      return { ok: false, error: describeTailscaleNotReady(ts) + ' Then try again.' };
    }
    if (!ts.magicDNS) {
      return { ok: false, error: 'MagicDNS is disabled in your tailnet. Enable it at admin/dns, then try again.' };
    }
    sendCatLog(`[Tailscale] Issuing cert for ${ts.hostname}…`);
    try {
      await issueTailscaleCert(certDir, ts.hostname);
    } catch (err) {
      sendCatLog(`[Tailscale] Cert issuance failed: ${err.message}`);
      _tailscaleCertError = err.message;
      return { ok: false, error: err.message };
    }
    _tailscaleCertError = '';
    sendCatLog(`[Tailscale] Cert issued for ${ts.hostname}.`);
    // Restart ECHOCAT so the new cert is loaded. If it wasn't
    // running, this is a no-op the next time the user enables it.
    if (getRemoteServer() && getRemoteServer().running) {
      sendCatLog('[Tailscale] Restarting ECHOCAT to load new cert…');
      try { await getRemoteServer().stop(); } catch {}
      connectRemote();
    }
    return { ok: true, hostname: ts.hostname };
  });
}

return { register, ensureTailscaleCertReady };
};
