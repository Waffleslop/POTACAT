// The pairing QR code and the pairing links. lib/remote-server.js makes and checks the codes; how long each lasts is asked for here.
const { RemoteServer } = require('../lib/remote-server');

module.exports = function startPairingCodes({
  ipcMain, windows, sendCatLog, getRemoteServer, getCloudTunnel, ensureTailscaleCertReady,
}) {
let pairPopoutWin = null;    // pop-out ECHOCAT pairing QR window
windows.watch('pair', (w) => { pairPopoutWin = w; });
let _refreshAltHosts = null; // from main.js, with register()

// The potacat://pair parameters for one pairing token: host, fingerprint,
// name and the Tailscale / Cloud legs. Shared by the older QR window and
// the simpler-pairing screen (lib/pairing-screen.js builds the link).
function _pairQrParamsFor(pairingToken, opts = {}) {
  let fingerprint = '';
  try {
    if (getRemoteServer()._tlsCertPem) {
      const x509 = new (require('crypto').X509Certificate)(getRemoteServer()._tlsCertPem);
      fingerprint = x509.fingerprint256 || '';
    }
  } catch {}
  // Pick the host for the QR. Reuses RemoteServer.getLocalIPs() so the
  // pairing flow stays in sync with the network UI in Settings.
  // PRIMARY host = LAN address: the Tailscale MagicDNS name only
  // resolves for phones already ON the tailnet, and most phones
  // pairing for the first time aren't — leading with the ts.net name
  // dead-ended pairing entirely with "no server found with the
  // specified hostname" (HI3NLER 2026-06-11; the getLocalIPs sort
  // puts Tailscale first, so ips[0] was the MagicDNS name on every
  // Tailscale-equipped desktop). Tailnet reachability is preserved
  // via the separate tsHost param embedded below. Falls back to the
  // Tailscale name only when there is no LAN interface at all, and
  // to 127.0.0.1 only with no non-internal IPv4 interfaces.
  const os = require('os');
  const ips = RemoteServer.getLocalIPs();
  let host = '127.0.0.1';
  if (ips.length > 0) {
    // Shared with the cloud heartbeat via RemoteServer.lanAddress(). The
    // tailnet FALLBACK below is deliberate and QR-only: a pairing QR with
    // no host at all is useless, so a tailnet-only desktop still gets a
    // dialable name. The heartbeat has no such fallback (tsHost carries it).
    const lanAddr = RemoteServer.lanAddress(ips);
    host = lanAddr || (ips[0].tailscaleHostname || ips[0].address);
  }
  const port = getRemoteServer()._port || 7300;
  const wsUrl = `wss://${host}:${port}`;
  const hostname = (() => { try { return os.hostname(); } catch { return 'POTACAT'; } })();
  // POTACAT Cloud Tunnel — when the tunnel is provisioned + live,
  // default to a CLOUD-ONLY QR (no host, no fingerprint). The phone
  // connects directly via the cloud hostname — no Tailscale needed.
  // Phase 1 #40 LAN-first fallback only kicks in when both are
  // present, which we no longer want for entitled users (Tailscale
  // setup is the whole friction we built CF Tunnel to skip).
  // Free / signed-out users see only the LAN+Tailscale fields in
  // the QR — they don't have a cloud hostname.
  // Opt-in override: opts.mode = 'lan' forces the legacy LAN+cloud
  // combo even when the tunnel is up (useful for testing on home WiFi).
  const cloudHost = getCloudTunnel() ? getCloudTunnel().getCloudHost() : '';
  // Tailscale fallback host. If the desktop is on a tailnet, embed
  // it in the QR so a phone pairing today can connect over the
  // tailnet tomorrow — without having to re-pair from a new
  // network. Same cert pin (fingerprint) covers it.
  const altHosts = (getRemoteServer() && typeof getRemoteServer().getAltHosts === 'function')
    ? getRemoteServer().getAltHosts() : { tsHost: '', tsIp: '', cloudHost: '' };
  const tsHost = altHosts.tsHost || '';
  // Raw tailnet address, carried beside the MagicDNS name so the
  // Tailscale leg survives a phone that isn't resolving tailnet DNS.
  const tsIp = altHosts.tsIp || '';
  const effectiveMode = (opts.mode === 'lan') ? 'lan' : (cloudHost ? 'cloud' : 'lan');
  const qrParamsObj = { token: pairingToken, name: hostname };
  if (effectiveMode === 'cloud') {
    qrParamsObj.cloudHost = cloudHost;
    if (tsHost) qrParamsObj.tsHost = tsHost;
    if (tsIp) qrParamsObj.tsIp = tsIp;
    // Cloud-mode QRs used to omit the fingerprint entirely, which
    // permanently stripped the pinned-Tailscale option from that pairing
    // (LZ3AW 2026-08-03 — no fp means the ts leg can never validate a
    // self-signed cert). Embed it whenever a cert is being served; the
    // phone ignores it when tsCertPublic says no pin is needed.
    if (fingerprint) qrParamsObj.fp = fingerprint;
    // SPKI pin beside the cert fingerprint (cert-pin Phase 2a). Old
    // phones ignore unknown params; new ones store it on the pairing.
    try {
      const spki = getRemoteServer() && typeof getRemoteServer().certSpkiPin === 'function' ? getRemoteServer().certSpkiPin() : '';
      if (spki) qrParamsObj.spki = spki;
    } catch {}
  } else {
    qrParamsObj.host = wsUrl;
    qrParamsObj.fp = fingerprint;
    if (cloudHost) qrParamsObj.cloudHost = cloudHost;
    if (tsHost) qrParamsObj.tsHost = tsHost;
    if (tsIp) qrParamsObj.tsIp = tsIp;
  }
  // Cert trust mode for the ts leg: '1' = the served cert is a
  // Tailscale-issued LE cert that validates publicly (dial tsHost with
  // standard TLS, no pin). Absent = self-signed or unknown → pin `fp`.
  if (altHosts.tsCertPublic) qrParamsObj.tsCertPublic = '1';
  return { qrParamsObj, fingerprint, wsUrl, hostname, cloudHost, tsHost, tsIp, effectiveMode };
}

// Both are called by main.js at start, each where its handlers have always been registered.
function register(refreshAltHosts) {
  _refreshAltHosts = refreshAltHosts;
  // --- Mobile-app pairing IPC ---
  // The desktop UI calls these from the Settings → ECHOCAT → "Pair
  // Mobile App" section. The QR is generated server-side so the
  // renderer doesn't need to pull a QR lib.
  ipcMain.handle('echocat-create-pairing-qr', async (_e, opts = {}) => {
    sendCatLog('[Pair QR] Generating pairing token + QR…');
    if (!getRemoteServer() || !getRemoteServer().running) {
      sendCatLog('[Pair QR] FAILED — ECHOCAT server is not running. User needs to enable it in Settings → ECHOCAT.');
      return { error: 'ECHOCAT server is not running. Enable it in Settings first.' };
    }

    // Make sure we have a Tailscale-issued LE cert before showing
    // the QR. Sends progress to the popout so the user sees a
    // status line during cert issuance.
    const sendProgress = (msg) => {
      sendCatLog('[Pair QR] ' + msg);
      if (pairPopoutWin && !pairPopoutWin.isDestroyed()) {
        try { pairPopoutWin.webContents.send('pair-qr-progress', msg); } catch {}
      }
    };
    let softWarn = '';
    try {
      const certResult = await ensureTailscaleCertReady(sendProgress);
      // A cert failure only costs the tailnet leg; the QR still pairs on the
      // home network, so show the reason beside it instead of no QR at all.
      if (certResult && certResult.error) softWarn = 'Pairs on your home network only. Over Tailscale: ' + certResult.error;
      else if (certResult && certResult.warn) softWarn = certResult.warn;
    } catch (err) {
      sendCatLog('[Pair QR] Cert setup threw: ' + (err.message || err));
      // Continue with whatever cert we have — don't block pair-QR generation.
    }

    // Refresh alt-hosts NOW so the tsHost/cloudHost baked into this QR reflect
    // the CURRENT network, not the last periodic tick. getAltHosts() below
    // reads a cache that's otherwise only refreshed at startup / cloud-tunnel
    // change / every 10 min, which fails two common cases:
    //   1. The operator signed into Tailscale AFTER launch (or since the last
    //      tick) — the cached tsHost is still empty, so a Tailscale-only phone
    //      scanning this QR would have nothing to dial.
    //   2. ensureTailscaleCertReady() just restarted ECHOCAT for a first-time
    //      cert — a fresh RemoteServer starts with empty _altHosts.
    // (K3SBP 2026-07-15 — "turn on Tailscale, then scan" must embed tsHost.)
    try { await _refreshAltHosts(); } catch {}

    let qrcode;
    try { qrcode = require('qrcode'); }
    catch (err) {
      // Wording matters here — earlier copy ("Run npm install in the
      // POTACAT repo") led at least one user (Mallory 2026-05-05) to
      // type literal extra arguments ("npm install qrcode module"),
      // which on a too-old Node downgraded a bunch of dependencies and
      // bricked the install. Spell out the exact command and what it
      // does. If you hit this, you almost certainly downloaded the
      // packaged .dmg/.exe — which already bundles qrcode — so the
      // safer suggestion is to use the installer.
      sendCatLog('[Pair QR] FAILED — qrcode module missing: ' + (err.message || err));
      return { error: 'Pairing QR generator missing. If you\'re running POTACAT from source, run exactly: npm install (no other arguments) in the POTACAT directory. If you installed via .dmg / .exe / .AppImage, this should never happen — please file a bug report.' };
    }
    let pairingToken;
    // Friend-share callers ask for a longer TTL so the recipient
    // has time to act on the link from messaging without it
    // expiring while the message sits in their notifications.
    const tokenTtlMs = opts.share ? 60 * 60 * 1000 : undefined;
    try {
      pairingToken = getRemoteServer().createPairingToken({
        deviceLabel: opts.deviceLabel || '',
        ttlMs: tokenTtlMs,
      });
    } catch (err) {
      console.error('[Echo CAT] createPairingToken failed:', err.message);
      sendCatLog('[Pair QR] FAILED — createPairingToken threw: ' + (err.message || err));
      return { error: 'Could not mint a pairing token: ' + (err.message || 'unknown error') + '. Try restarting POTACAT.' };
    }
    if (!pairingToken) {
      sendCatLog('[Pair QR] FAILED — createPairingToken returned empty.');
      return { error: 'Pairing token came back empty. ECHOCAT may not be fully started yet — wait a moment and tap Regenerate.' };
    }
    const { qrParamsObj, fingerprint, wsUrl, hostname, cloudHost, tsHost, tsIp, effectiveMode } = _pairQrParamsFor(pairingToken, opts);
    const qrParams = new URLSearchParams(qrParamsObj);
    const qrText = `potacat://pair?${qrParams.toString()}`;
    // Generate BOTH formats best-effort. The QR is a convenience: the
    // pairing data (qrText / pairingToken / fingerprint / host) is the
    // source of truth and is ALWAYS returned, even if both QR rendering
    // paths fail on this platform. KD2TJU on Linux Mint 22.3 hit a case
    // where qrcode's PNG output was an unreadable payload AND the SVG
    // path also failed — the renderer was emptying the manual fields
    // on the resulting error and leaving the user with no path to pair.
    // Now we surface a non-fatal `qrError` instead so the UI can still
    // populate the fields.
    let svg = '';
    let dataUrl = '';
    let qrError = '';
    try {
      svg = await qrcode.toString(qrText, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 });
    } catch (err) {
      console.error('[Echo CAT] QR SVG generation failed:', err.message);
      sendCatLog('[Pair QR] SVG render failed: ' + err.message);
      qrError = err.message;
    }
    try {
      dataUrl = await qrcode.toDataURL(qrText, { errorCorrectionLevel: 'M', width: 320, margin: 2 });
    } catch (err) {
      console.error('[Echo CAT] QR PNG generation failed:', err.message);
      sendCatLog('[Pair QR] PNG render failed: ' + err.message);
      if (!qrError) qrError = err.message;
    }
    // Every leg the QR carries: a phone pairing away from the LAN can only
    // use what is listed here, so a bug report shows what it had.
    sendCatLog(`[Pair QR] OK — mode=${effectiveMode} lan=${effectiveMode === 'cloud' ? 'none' : wsUrl} tailscale=${tsHost || tsIp ? [tsHost, tsIp].filter(Boolean).join(' / ') : 'none'} cloud=${cloudHost || 'none'} fp=${fingerprint ? fingerprint.slice(0, 16) + '…' : 'none'} svg=${svg ? 'yes' : 'no'} png=${dataUrl ? 'yes' : 'no'}${qrError && !(svg || dataUrl) ? ' qrError=' + qrError : ''}`);
    return {
      qrText,
      dataUrl,
      svg,
      qrError: (svg || dataUrl) ? '' : qrError, // only surface when BOTH formats failed
      pairingToken,
      fingerprint,
      host: wsUrl,
      cloudHost,
      hostname,
      ttlSeconds: tokenTtlMs ? Math.floor(tokenTtlMs / 1000) : 5 * 60,
      shareMode: !!opts.share,
      warn: softWarn || '',
    };
  });
}

function registerLinks() {
  // ─── Persistent share-link IPC (v1.9 Share Access dialog) ─────────────
  //
  // The renderer side (Settings → Remote Access) calls these from the
  // Share Access dialog. Unlike echocat-create-pairing-qr which mints
  // an in-memory token for in-person QR scans, these mint persistent
  // tokens that survive a restart so the operator can email a link to
  // their own laptop and redeem it later. See
  // docs/remote-desktop-plan.md > "Share-link (QR + URL + email)".

  ipcMain.handle('pair-link-create', async (_e, opts = {}) => {
    if (!getRemoteServer() || !getRemoteServer().running) {
      return { error: 'ECHOCAT server is not running. Enable it in Settings first.' };
    }
    let certWarning = '';
    // Best-effort Tailscale cert nudge — same as the QR flow. If the
    // operator hasn't issued a cert yet and is sharing a Tailscale-
    // capable link, this gets them an LE cert before the recipient
    // tries to pin a self-signed fingerprint.
    try {
      const certResult = await ensureTailscaleCertReady((msg) => sendCatLog('[Pair-Link] ' + msg));
      if (certResult && certResult.error) certWarning = 'Pairs on your home network only. Over Tailscale: ' + certResult.error;
      if (certResult && certResult.warn) sendCatLog('[Pair-Link] ' + certResult.warn);
    } catch (err) {
      sendCatLog('[Pair-Link] Cert setup threw: ' + (err.message || err));
    }
    // Refresh alt-hosts so a link minted right after enabling Tailscale (or
    // after a first-time cert restart) actually carries the tailnet/cloud host.
    // Same staleness reasoning as echocat-create-pairing-qr above.
    try { await _refreshAltHosts(); } catch {}
    let row;
    try {
      row = getRemoteServer().createPairLink({
        ttlMs: Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : (24 * 60 * 60 * 1000),
        label: opts.label || '',
        // 'owned' (default) → the paired device gets trusted:true,
        // expiresAt:null (operator pairing their own laptop).
        // 'guest' → standard sliding 180d, revokable any time.
        trust: opts.trust === 'guest' ? 'guest' : 'owned',
      });
    } catch (err) {
      sendCatLog('[Pair-Link] createPairLink failed: ' + (err.message || err));
      return { error: 'Could not mint share link: ' + (err.message || 'unknown error') };
    }

    // Build the redemption URL. Same shape as the QR flow so the
    // mobile + desktop redemption handlers stay path-uniform.
    let fingerprint = '';
    try {
      if (getRemoteServer()._tlsCertPem) {
        const x509 = new (require('crypto').X509Certificate)(getRemoteServer()._tlsCertPem);
        fingerprint = x509.fingerprint256 || '';
      }
    } catch {}
    const ips = RemoteServer.getLocalIPs();
    let host = '127.0.0.1';
    if (ips.length > 0) {
      // LAN-first, same reasoning as the QR flow above — the ts.net
      // name is unresolvable for phones not on the tailnet (HI3NLER
      // 2026-06-11); tsHost below carries the tailnet dial.
      const lan = ips.find((ip) => !ip.tailscale);
      host = lan ? lan.address : (ips[0].tailscaleHostname || ips[0].address);
    }
    const port = getRemoteServer()._port || 7300;
    const wsUrl = `wss://${host}:${port}`;
    const hostname = (() => { try { return require('os').hostname(); } catch { return 'POTACAT'; } })();
    const altHosts = (typeof getRemoteServer().getAltHosts === 'function')
      ? getRemoteServer().getAltHosts() : { tsHost: '', cloudHost: '' };
    const tsHost = altHosts.tsHost || '';
    const cloudHost = getCloudTunnel() ? getCloudTunnel().getCloudHost() : '';
    const qrParamsObj = { token: row.token, name: hostname, exp: String(row.expiresAt) };
    qrParamsObj.host = wsUrl;
    qrParamsObj.fp = fingerprint;
    if (tsHost) qrParamsObj.tsHost = tsHost;
    if (cloudHost) qrParamsObj.cloudHost = cloudHost;
    if (altHosts.tsCertPublic) qrParamsObj.tsCertPublic = '1'; // ts leg: public cert, no pin needed
    const url = `potacat://pair?${new URLSearchParams(qrParamsObj).toString()}`;

    // Optional QR for the same link — same dual-format dance as
    // echocat-create-pairing-qr in case one renderer fails.
    let qrSvg = '';
    let qrDataUrl = '';
    try {
      const qrcode = require('qrcode');
      try { qrSvg = await qrcode.toString(url, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 }); } catch {}
      try { qrDataUrl = await qrcode.toDataURL(url, { errorCorrectionLevel: 'M', width: 320, margin: 2 }); } catch {}
    } catch {}

    sendCatLog(`[Pair-Link] OK ttl=${Math.floor((row.expiresAt - row.createdAt) / 1000)}s label="${row.label || ''}" reach=lan${tsHost ? '+ts' : ''}${cloudHost ? '+cloud' : ''}`);
    return {
      token: row.token,
      label: row.label,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      url,
      qrSvg,
      qrDataUrl,
      // Reachability disclosure for the Share Access dialog so the
      // operator knows whether a coffee-shop laptop can use the link.
      reachability: {
        lan: !!wsUrl,
        tailscale: !!tsHost,
        cloud: !!cloudHost,
      },
      hostname,
      certWarning,
    };
  });

  ipcMain.handle('pair-link-list', () => {
    if (!getRemoteServer()) return [];
    return getRemoteServer().listPendingPairLinks();
  });

  ipcMain.handle('pair-link-revoke', (_e, token) => {
    if (!getRemoteServer()) return { ok: false, reason: 'no server' };
    const ok = getRemoteServer().revokePairLink(String(token || ''));
    return { ok };
  });
}

return { register, registerLinks, _pairQrParamsFor };
};
