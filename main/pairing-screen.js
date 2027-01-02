// The "Pair my device" screen: one fresh single-use code at a time, the device that used it, and the list of paired devices.
// The server decides who may pair (lib/remote-server.js); the older QR window and the links are main/pairing-codes.js.
const PairingSessionLib = require('../lib/pairing-session'); // the code that renews itself
const PairingScreen = require('../lib/pairing-screen'); // the https link, best web address, state line
const RemoteAccess = require('../lib/remote-access');
const { RemoteServer } = require('../lib/remote-server');

module.exports = function startPairingScreen({
  ipcMain, onRemoteServer, getRemoteServer, settingsOwner, tunnelOwner, sendCatLog, _pairQrParamsFor, ensureTailscaleCertReady,
}) {
let settings = null;
let cloudTunnel = null;
settingsOwner.watch((s) => { settings = s; });
tunnelOwner.watch((t) => { cloudTunnel = t; });
let _pairScreen = null;      // the open screen, see pairing-screen-open
let _pairScreenAsked = 0;    // each open and each close counts: an open that is no longer the latest stops

// What the mDNS advert says for simpler pairing (lib/pairing-session.js advertTxtExtras).
function advertState() {
  return {
    pairingOpen: !!_pairScreen,
    cloudDeviceId: settings && settings.cloudAccessToken ? (settings.cloudDeviceId || '') : '',
  };
}

// ─── Simpler pairing: the "Pair my device" screen (2026-11-25) ─────────
// lib/pairing-session.js keeps one fresh single-use code on screen and
// revokes every code when the screen closes; lib/pairing-screen.js builds
// the https link and the state line. This file only wires them to the
// ECHOCAT server and the main window. The older potacat:// QR window
// (echocat-create-pairing-qr) is untouched.
function _pairScreenBestWeb() {
  const t = cloudTunnel ? cloudTunnel.getState() : null;
  const access = RemoteAccess.normalizeRemoteAccess(settings).access;
  const originOk = !(t && t.origin) || t.origin.state === 'ok';
  let lan = [];
  try { lan = RemoteServer.getLocalIPs().filter((ip) => !ip.tailscale).map((ip) => ip.address); } catch {}
  return PairingScreen.bestWeb({
    access,
    cloudUrl: (t && t.status === 'live' && t.cloudHost && originOk) ? 'https://' + t.cloudHost : '',
    addresses: access === 'cloud' ? [] : lan,
    port: (getRemoteServer() && getRemoteServer()._port) || 7300,
  });
}

function _pairScreenFingerprint() {
  try {
    if (getRemoteServer() && getRemoteServer()._tlsCertPem) {
      return new (require('crypto').X509Certificate)(getRemoteServer()._tlsCertPem).fingerprint256 || '';
    }
  } catch {}
  return '';
}

async function _pairScreenPush() {
  const ps = _pairScreen;
  if (!ps || !ps.sender || ps.sender.isDestroyed()) return;
  const seq = ++ps.seq;
  const web = _pairScreenBestWeb();
  const webUrl = web.url;
  const payload = { seq, state: ps.state, line: PairingScreen.stateLine(ps.state), webUrl, webKind: web.kind, webHint: PairingScreen.browserHint(web.kind) };
  const cur = ps.session.current();
  if (!cur && (ps.state.phase === 'waiting' || ps.state.phase === 'found')) payload.line = PairingScreen.NO_CODE_LINE;
  if (cur && getRemoteServer()) {
    const p = _pairQrParamsFor(cur.token, {});
    const link = PairingScreen.buildPairLink(p.qrParamsObj, { web: webUrl });
    const legacy = PairingScreen.buildLegacyPairUri(p.qrParamsObj);
    const qrcode = require('qrcode');
    let qrSvg = '';
    let legacyQrSvg = '';
    try { qrSvg = await qrcode.toString(link, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 }); } catch (err) { sendCatLog('[Pair screen] QR render failed: ' + err.message); }
    try { legacyQrSvg = await qrcode.toString(legacy, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 }); } catch {}
    Object.assign(payload, { link, legacy, qrSvg, legacyQrSvg, host: p.wsUrl, token: cur.token, fingerprint: p.fingerprint });
  }
  if (_pairScreen !== ps || ps.sender.isDestroyed()) return; // closed meanwhile
  ps.sender.send('pairing-screen-update', payload);
}

function _pairScreenSetState(ev) {
  const ps = _pairScreen;
  if (!ps) return;
  const next = PairingScreen.nextState(ps.state, ev);
  if (next === ps.state) return;
  ps.state = next;
  _pairScreenPush();
  if (next.phase === 'connected' && !ps.closeTimer) {
    sendCatLog('[Pair screen] connected: ' + next.name);
    ps.closeTimer = setTimeout(() => {
      if (_pairScreen === ps && !ps.sender.isDestroyed()) ps.sender.send('pairing-screen-done');
    }, PairingScreen.CLOSE_AFTER_CONNECT_MS);
  }
}

function _pairScreenClose(why) {
  _pairScreenAsked++;
  const ps = _pairScreen;
  if (!ps) return;
  _pairScreen = null;
  ps.session.stop(); // every code this screen showed is revoked here
  clearInterval(ps.watch);
  clearTimeout(ps.closeTimer);
  try { if (getRemoteServer()) getRemoteServer().setAdvertState(advertState()); } catch {}
  sendCatLog('[Pair screen] closed (' + why + '); its codes are revoked');
}

// Each is called by main.js at start, where its handlers have always been registered.
function register(refreshAltHosts) {
  ipcMain.handle('pairing-screen-open', async (e) => {
    _pairScreenClose('reopened');
    const asked = _pairScreenAsked, sender = e.sender;
    // The window going away or reloading closes the screen too, also while it is still opening: no code
    // (and no pair=1 advert) may outlive the dialog that showed it.
    const gone = (why) => () => { if (asked === _pairScreenAsked) _pairScreenClose(why); };
    sender.once('destroyed', gone('window gone'));
    sender.once('did-navigate', gone('window reloaded')); // main frame only; iframes do not fire it
    sender.once('render-process-gone', gone('window crashed'));
    if (!getRemoteServer() || !getRemoteServer().running) {
      return { error: 'ECHOCAT is not running. Choose who can reach this computer under Settings > ECHOCAT first.' };
    }
    // Same preparation as the older QR: a Tailscale certificate if one is
    // due, and the current Tailscale / Cloud hosts.
    try { await ensureTailscaleCertReady((msg) => sendCatLog('[Pair screen] ' + msg)); } catch {}
    try { await refreshAltHosts(); } catch {}
    if (asked !== _pairScreenAsked || sender.isDestroyed()) return { ok: false }; // closed meanwhile: nothing to say to a window opened since
    if (!getRemoteServer() || !getRemoteServer().running) return { error: 'ECHOCAT restarted. Close this window and open it again.' };
    const session = new PairingSessionLib.PairingSession({
      // Owner's own phone: a trusted device, as the 24-hour owned link was.
      // '' with ECHOCAT off: the screen shows no code and asks again within seconds.
      mint: (ttlMs) => (getRemoteServer() && getRemoteServer().running ? getRemoteServer().createPairingToken({ ttlMs, trusted: true }) : ''),
      revoke: (token) => { try { if (getRemoteServer()) getRemoteServer().revokePairingToken(token); } catch {} },
      onRotate: ({ reason }) => { if (reason !== 'renew') sendCatLog('[Pair screen] new code (' + reason + ')'); _pairScreenPush(); },
    });
    const ps = { session, sender, state: PairingScreen.initialState(), seq: 0, watch: null, closeTimer: null };
    _pairScreen = ps;
    session.start(_pairScreenFingerprint());
    // A certificate change or an ECHOCAT restart makes the code on screen
    // dead; replace it within seconds, never leave it up.
    ps.watch = setInterval(() => {
      if (_pairScreen !== ps) return;
      if (!getRemoteServer() || !getRemoteServer().running) { if (session.current()) { sendCatLog('[Pair screen] ECHOCAT is off: no code until it is back'); if (ps.state.phase === 'found') ps.state = PairingScreen.initialState(); session.rotate('renew'); } return; }
      if (session.noteFingerprint(_pairScreenFingerprint())) return;
      const cur = session.current();
      if (cur && !getRemoteServer().hasPairingToken(cur.token)) session.rotate('server');
    }, 5000);
    try { getRemoteServer().setAdvertState(advertState()); } catch {}
    sendCatLog('[Pair screen] open; code renews every ' + Math.round(session.rotateMs / 1000) + ' s');
    return { ok: true, allowTapToPair: settings.allowPairRequests !== false };
  });

  ipcMain.on('pairing-screen-close', () => _pairScreenClose('closed'));

  onRemoteServer((rs) => {
    // A request dies with the server it was made to; the watch shows the plain line with the new server's code.
    if (_pairScreen && _pairScreen.state.phase === 'found') _pairScreen.state = PairingScreen.initialState();
    rs.on('pairing-token-redeemed', ({ token, deviceId, name }) => {
      const ps = _pairScreen;
      if (!ps || !ps.session.owns(token)) return;
      ps.session.noteRedeemed(token, deviceId); // replaced at once
      _pairScreenSetState({ type: 'paired', deviceId, name });
    });
    rs.on('pair-request', (req) => {
      if (_pairScreen) _pairScreenSetState({ type: 'request', name: req.deviceName, code: req.code });
    });
    rs.on('pair-request-resolved', ({ approved, deviceId }) => {
      const ps = _pairScreen;
      if (!ps) return;
      if (approved && deviceId) ps.session.pairedDeviceIds.add(String(deviceId));
      _pairScreenSetState({ type: 'request-resolved', approved, deviceId });
    });
    rs.on('paired-device-connected', ({ deviceId, name }) => {
      const ps = _pairScreen;
      if (!ps || !ps.session.pairedDeviceIds.has(String(deviceId))) return;
      _pairScreenSetState({ type: 'connected', deviceId, name });
    });
  });
}

function registerDevices() {
  ipcMain.handle('echocat-list-paired-devices', () => {
    if (!getRemoteServer()) return [];
    return getRemoteServer().listPairedDevices();
  });

  ipcMain.handle('echocat-revoke-device', (_e, deviceId) => {
    if (!getRemoteServer()) return { ok: false, error: 'server not running' };
    const ok = getRemoteServer().revokeDevice(String(deviceId || ''));
    return { ok };
  });

  ipcMain.handle('echocat-rename-device', (_e, deviceId, newName) => {
    if (!getRemoteServer()) return { ok: false, error: 'server not running' };
    const ok = getRemoteServer().renameDevice(String(deviceId || ''), String(newName || ''));
    return { ok };
  });
}

return { register, registerDevices, advertState };
};
