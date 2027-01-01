// APRS over the internet: the one APRS-IS connection its users share, and the receive-only iGate. Nothing here goes on the air.
const AprsIgate = require('../lib/aprs-igate'); // APRS phase 4: the receive-only iGate's rules and the uplink login

module.exports = function startAprsInternet({
  windows, settingsOwner, app, aprsListen, sendCatLog, aprsWinSend, js8PushStatus, aprsMessagesRun, aprsMessagesPush, aprsGuestListening,
  currentPassEnforcement, currentAprsMessenger, currentAprsWindow,
}) {
let win = null;
let settings = null;
windows.watch('main', (w) => { win = w; });
settingsOwner.watch((s) => { settings = s; });

// ── The one APRS-IS uplink: JS8 gateway, APRS iGate (phase 4), APRS beacon (phase 5) ──
// One verified connection (lib/aprs-is.js AprsIsClient), logged in as the
// Settings callsign with SSID -10 (lib/aprs-igate.js uplinkLogin: the APRS SSID
// recommendation for internet stations and iGates). Each user asks for it with
// aprsUplinkWant(user, on); it closes when no user is left. Lines it receives
// are never read: nothing from APRS-IS reaches the radio. The passcode is
// computed for the Settings callsign inside the login line and nowhere else.
let aprsUplink = null;               // AprsIsClient while any user wants it
const _aprsUplinkUsers = new Set();  // 'js8' | 'igate' | 'beacon' | 'messages' (A1)
// Dev only (never in a packaged build): POTACAT_APRS_IS_SERVER=127.0.0.1:14580
// points the feed and the uplink at a local fake server
// (test/fixtures/fake-aprs-is-server.js). With recorded RF frames playing
// (POTACAT_APRS_DEV_FRAMES) and no fake server, the uplink never connects, so
// recorded packets can never reach the real APRS-IS.
const APRS_IS_DEV_SERVER = (() => {
  if (app.isPackaged || !process.env.POTACAT_APRS_IS_SERVER) return null;
  const m = /^([^:\s]+):(\d{1,5})$/.exec(String(process.env.POTACAT_APRS_IS_SERVER).trim());
  return m ? { host: m[1], port: Number(m[2]) } : null;
})();
function aprsIsServer() {
  if (APRS_IS_DEV_SERVER) return APRS_IS_DEV_SERVER;
  if (!app.isPackaged && process.env.POTACAT_APRS_DEV_FRAMES) return null;
  return { host: null, port: null }; // the client's own default (rotate.aprs2.net:14580)
}
function aprsUplinkWant(user, on) {
  if (user) { if (on) _aprsUplinkUsers.add(user); else _aprsUplinkUsers.delete(user); }
  const login = AprsIgate.uplinkLogin(settings.myCallsign);
  const server = aprsIsServer();
  const want = _aprsUplinkUsers.size > 0 && login.ok && !!server;
  if (aprsUplink && (!want || aprsUplink.call !== login.call)) {
    const u = aprsUplink;
    aprsUplink = null;
    try { u.removeAllListeners(); u.disconnect(); } catch { /* gone */ }
    sendCatLog('[APRS-IS] uplink closed');
    aprsUplinkChanged();
  }
  if (!want || aprsUplink) return;
  const { AprsIsClient } = require('../lib/aprs-is');
  const u = new AprsIsClient({ call: login.call, version: app.getVersion(), host: server.host, port: server.port });
  aprsUplink = u;
  u.on('connected', () => sendCatLog(`[APRS-IS] connected — logging in as ${u.call}`));
  u.on('logresp', (line) => sendCatLog('[APRS-IS] server answered: ' + AprsIgate.logrespForLog(line)));
  u.on('verified', () => { sendCatLog(`[APRS-IS] login verified (${u.call})`); aprsUplinkChanged(); });
  u.on('status', (st) => { if (st.state === 'unverified') sendCatLog(`[APRS-IS] login NOT verified (${u.call}) — nothing will be sent`); aprsUplinkChanged(); });
  u.on('disconnected', () => { sendCatLog('[APRS-IS] disconnected'); aprsUplinkChanged(); });
  u.on('error', (err) => sendCatLog('[APRS-IS] ' + (err.message || err)));
  u.connect();
  aprsUplinkChanged();
}
function aprsUplinkChanged() {
  try { js8PushStatus(); } catch { /* JS8 not up */ }
  try { aprsIgatePush(); } catch { /* not yet */ }
  // A1: a message waiting for the link goes as soon as the login is verified.
  if (currentAprsMessenger() && currentAprsMessenger().needsLink()) setImmediate(() => { try { aprsMessagesRun(); } catch { /* not yet */ } });
  if (currentAprsWindow() && !currentAprsWindow().isDestroyed()) setImmediate(() => { try { aprsMessagesPush(); } catch { /* not yet */ } });
}

// ── APRS phase 4: the receive-only iGate ──────────────────────────────────────
// "Report what I hear to APRS-IS (iGate)" (settings.aprsIgate, off by default):
// while the radio listens to APRS (the window's switch or the APRS idle mode),
// each packet Dire Wolf hears goes to APRS-IS through the one uplink under a
// verified login. Every rule is lib/aprs-igate.js (receive only, never
// internet to radio; no TCPIP/TCPXX/NOGATE/RFONLY; no generic queries; third
// party unwrapped; ,qAO,<call> added and nothing else; no duplicate in 30 s).
// Everything gated is in the log, the audit trail of what went out under the
// operator's callsign. Small marks in the APRS window and Settings; no pop-ups.
let aprsIgate = null;      // lib/aprs-igate.js createIgate, for this run (counts survive a stop)
let _aprsIgateCall = '';
/** A Guest Pass session is on this station: active, ending soon, or the owner holding the radio back. */
function aprsGuestPassOn() {
  const st = currentPassEnforcement() && currentPassEnforcement().getState ? currentPassEnforcement().getState() : 'idle';
  return st !== 'idle' && st !== 'ended';
}
/** Why the iGate gates nothing now (a Guest Pass, Casey 2026-11-19), or null (lib/aprs-igate.js igatePause). */
function aprsIgatePause() { return AprsIgate.igatePause({ guestPass: aprsGuestPassOn() }); }
function aprsIgateWanted() {
  return settings.aprsIgate === true && aprsListen.on &&
    (aprsListen.state === 'starting' || aprsListen.state === 'listening' || aprsListen.state === 'paused') &&
    !aprsIgatePause() && // a Guest Pass: nothing is gated, whoever started listening, and the uplink is let go
    !aprsGuestListening(); // phase 6: listening a Guest Pass started never gates under the owner's callsign
}
function aprsIgateSync() {
  const want = aprsIgateWanted();
  if (want !== _aprsUplinkUsers.has('igate')) aprsUplinkWant('igate', want);
}
/** One line Dire Wolf heard on the radio (TNC2). Gated only with the setting on and a verified login. */
function aprsIgateOfferRf(line) {
  if (!aprsIgateWanted() || !aprsUplink) return;
  if (!aprsIgate || _aprsIgateCall !== aprsUplink.call) {
    _aprsIgateCall = aprsUplink.call;
    aprsIgate = AprsIgate.createIgate({ call: _aprsIgateCall, send: (l) => !!(aprsUplink && aprsUplink.send(l)), paused: () => aprsIgatePause() });
  }
  const r = aprsIgate.offer(line);
  if (r.ok) sendCatLog('[APRS iGate] gated: ' + r.out);
  aprsIgatePush();
}
function aprsIgateStatus() {
  const login = AprsIgate.uplinkLogin(settings.myCallsign);
  const st = aprsIgate ? aprsIgate.stats() : { gated: 0, lastAt: 0, lastFrom: '' };
  const link = aprsUplink && _aprsUplinkUsers.has('igate') ? aprsUplink.status().state : 'stopped';
  const pause = settings.aprsIgate === true ? aprsIgatePause() : null;
  return {
    on: settings.aprsIgate === true,
    active: aprsIgateWanted(),
    call: login.ok ? login.call : '',
    sentence: settings.aprsIgate === true && !login.ok ? login.sentence : '',
    link,               // 'stopped'|'connecting'|'connected'|'verified'|'unverified'|'waiting'
    paused: pause ? pause.sentence : '', // "iGate paused: a guest has the radio" while a Guest Pass runs
    gated: st.gated, lastAt: st.lastAt, lastFrom: st.lastFrom,
  };
}
function aprsIgatePush() {
  const s = aprsIgateStatus();
  aprsWinSend('aprs-igate', s);
  if (win && !win.isDestroyed()) { try { win.webContents.send('aprs-igate-status', s); } catch {} }
}

// Opened and closed as its users come and go: main.js asks for it each time.
function currentAprsUplink() { return aprsUplink; }

return {
  _aprsUplinkUsers, currentAprsUplink, APRS_IS_DEV_SERVER, aprsIsServer, aprsUplinkWant, aprsGuestPassOn, aprsIgateSync,
  aprsIgateOfferRf, aprsIgateStatus, aprsIgatePush,
};
};
