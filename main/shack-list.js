// The shacks this computer can dial: their list, finding one on this network and asking it to pair. Going over to a
// shack, taking the radio there, Guest Passes and pairing through the Cloud stay in main.js.

module.exports = function startShackList({
  ipcMain, windows, getSettings, saveSettings, sendCatLog, getRemoteServer,
}) {
let win = null;
windows.watch('main', (w) => { win = w; });

// Each is called by main.js at start, where its handlers have always been registered.
function registerList() {
  ipcMain.handle('connection-targets-list', () => {
    // Strip deviceToken before handing to the renderer — same hygiene
    // pattern getRemoteServer().listPairedDevices uses for the shack side.
    const list = Array.isArray(getSettings().connectionTargets) ? getSettings().connectionTargets : [];
    return list.map(t => ({
      id: t.id,
      kind: t.kind || 'paired',
      name: t.name,
      serviceName: t.serviceName || t.name,
      rigModel: t.rigModel || '',
      fingerprint: t.fingerprint || '',
      lanHost: t.lanHost || '',
      tsHost: t.tsHost || '',
      cloudHost: t.cloudHost || '',
      pairedAt: t.pairedAt || null,
      expiresAt: t.expiresAt || null,
      trust: t.trust || 'guest',
      trusted: !!t.trusted,
      accountLinked: !!t.accountLinked,
      ownerCallsign: t.ownerCallsign || '',
      maxPowerW: t.maxPowerW || null,
      privilegeClass: t.privilegeClass || null,
      lastConnectedAt: t.lastConnectedAt || null,
      lastReachableLeg: t.lastReachableLeg || null,
    }));
  });
}

function registerFinding() {
  // mDNS discovery of nearby POTACAT shacks. Powers the welcome
  // screen's "we found a shack on your network" path and the Remote
  // Radios → "+ Add new" same-network add. Returns an array of
  // {name, host, port, fingerprint, version, rigModel} parsed from
  // the _potacat._tcp service's TXT record (published by every
  // POTACAT instance with ECHOCAT enabled — see lib/remote-server.js
  // _publishMdns). Uses a 3-second browse window: long enough to
  // catch the typical announce on iOS NSNetServiceBrowser pacing,
  // short enough to feel responsive in the welcome flow.
  ipcMain.handle('discover-shacks', async () => {
    let Bonjour;
    try { Bonjour = require('bonjour-service').default; }
    catch { return []; }
    // Error callback is mandatory: bonjour-service's default is
    // `(err) => { throw err; }`, so an async 5353 bind error (macOS
    // mDNSResponder, another scanner) would crash the whole app. Browsing
    // is best-effort — log and return whatever was found.
    const onMdnsError = (err) => sendCatLog('[discover-shacks] mDNS error: ' + (err && err.message || err));
    const bonjour = new Bonjour(undefined, onMdnsError);
    try { if (bonjour.server && bonjour.server.mdns) bonjour.server.mdns.on('error', onMdnsError); } catch {}
    const found = new Map(); // host:port → record
    const browser = bonjour.find({ type: 'potacat' });
    browser.on('up', (svc) => {
      try {
        const txt = svc.txt || {};
        const host = (svc.addresses && svc.addresses.find(a => /^\d+\.\d+\.\d+\.\d+$/.test(a))) || svc.referer?.address || '';
        if (!host) return;
        const key = host + ':' + svc.port;
        // Self-skip: if our own ECHOCAT server is running and this
        // record's fingerprint matches our cert, don't surface our
        // own shack to ourselves. (Two POTACATs on one box is a
        // valid testing setup but on first-launch the operator is
        // pairing to a SEPARATE machine.)
        if (getRemoteServer() && getRemoteServer().running && getRemoteServer()._tlsCertPem) {
          try {
            const ours = (new (require('crypto').X509Certificate)(getRemoteServer()._tlsCertPem)).fingerprint256;
            if (ours && txt.fingerprint && String(txt.fingerprint).toUpperCase().replace(/:/g, '') === String(ours).toUpperCase().replace(/:/g, '')) {
              return;
            }
          } catch {}
        }
        found.set(key, {
          name: txt.name || svc.name || 'POTACAT',
          serviceName: svc.name || '',
          host,
          port: svc.port,
          wssUrl: `wss://${host}:${svc.port}`,
          fingerprint: txt.fingerprint || '',
          version: txt.version || '',
          rigModel: txt.rigModel || txt.rig || '',
        });
      } catch {}
    });
    await new Promise(r => setTimeout(r, 3000));
    try { browser.stop && browser.stop(); } catch {}
    try { bonjour.destroy(); } catch {}
    return Array.from(found.values());
  });
}

function registerAsking() {
  // Tap-to-pair against a discovered shack — the welcome screen and
  // Remote Radios "+ Add new" both call this after the user picks
  // a row from the mDNS list. Mirrors what the mobile app's pair-
  // request flow does: POST /api/pair-request, then the shack pops
  // an Approve modal on its own screen, then we receive the device
  // token in the response (or a 403 if denied / timed out).
  ipcMain.handle('pair-request-discovered', async (_e, target) => {
    if (!target || !target.host || !target.port) return { error: 'invalid target' };
    let res;
    try {
      res = await new Promise((resolve, reject) => {
        const https = require('https');
        const os = require('os');
        const payload = JSON.stringify({
          deviceName: os.hostname() + ' (POTACAT Desktop)',
          devicePlatform: 'desktop-' + process.platform,
          requestId: 'rq_' + Date.now().toString(36),
        });
        const req = https.request({
          hostname: target.host,
          port: target.port,
          path: '/api/pair-request',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
          rejectUnauthorized: false, // pin-verified below
          timeout: 75000, // shack has 60s to approve + a buffer
        }, (/** @type {any} */ response) => {
          // Fingerprint pin against the TXT-record fingerprint from
          // mDNS. Same trust model the mobile app uses.
          if (target.fingerprint) {
            const cert = response.socket && response.socket.getPeerCertificate ? response.socket.getPeerCertificate() : null;
            const got = ((cert && cert.fingerprint256) || '').toUpperCase().replace(/:/g, '');
            const want = String(target.fingerprint).toUpperCase().replace(/:/g, '');
            if (!got || got !== want) {
              req.destroy();
              return reject(new Error('fingerprint mismatch'));
            }
          }
          let body = '';
          response.on('data', d => { body += d; if (body.length > 16 * 1024) req.destroy(); });
          response.on('end', () => {
            try {
              const parsed = JSON.parse(body);
              resolve({ status: response.statusCode, body: parsed });
            } catch (err) {
              reject(new Error('invalid response body'));
            }
          });
        });
        req.on('timeout', () => { req.destroy(); reject(new Error('shack did not respond in time')); });
        req.on('error', reject);
        req.write(payload);
        req.end();
      });
    } catch (err) {
      return { error: err.message || String(err) };
    }
    if (res.status !== 200) {
      return { error: res.body.message || res.body.error || ('HTTP ' + res.status) };
    }
    // Success — body has the same PairResponse shape /api/pair returns.
    // Persist the connection target so the user lands in the Remote
    // Radios panel with the shack already paired.
    const dev = res.body;
    if (!Array.isArray(getSettings().connectionTargets)) getSettings().connectionTargets = [];
    const row = {
      id: dev.deviceId || ('ct_' + Date.now().toString(36)),
      name: target.name || 'Remote shack',
      serviceName: target.serviceName || target.name || '',
      rigModel: target.rigModel || '',
      fingerprint: dev.fingerprint || target.fingerprint || '',
      deviceToken: dev.deviceToken,
      lanHost: target.wssUrl || '',
      tsHost: dev.tsHost || '',
      cloudHost: dev.cloudHost || '',
      pairedAt: Date.now(),
      expiresAt: null, // tap-to-pair via in-person Approve — server sets sliding 180d on its side
      trust: 'guest',
      lastConnectedAt: null,
      lastReachableLeg: 'lan',
    };
    getSettings().connectionTargets = getSettings().connectionTargets.filter(t => t.id !== row.id);
    getSettings().connectionTargets.push(row);
    saveSettings(getSettings());
    if (win && !win.isDestroyed()) {
      win.webContents.send('connection-targets-updated', getSettings().connectionTargets);
    }
    sendCatLog(`[Pair-Request] OK — ${row.name} stored as ${row.id}`);
    return { ok: true, targetId: row.id, name: row.name };
  });

  // Operator-managed trust toggle on a paired device (v1.9). Flips the
  // "no expiry" flag at the shack without involving the cloud — used
  // by Tailscale-only operators who don't want to sign in.
  ipcMain.handle('echocat-set-device-trusted', (_e, deviceId, trusted) => {
    if (!getRemoteServer()) return { ok: false };
    const ok = getRemoteServer().setDeviceTrusted(String(deviceId || ''), !!trusted);
    return { ok };
  });
}

return { registerList, registerFinding, registerAsking };
};
