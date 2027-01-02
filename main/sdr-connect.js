// @ts-check
// The receiver POTACAT listens through: KiwiSDR, WebSDR.org, an rtl_tcp server or SDRconnect. Receive only. Connects it, tunes
// it and hands its audio on; who hears it is decided in sdr-listen.js, and FT8 takes it through jtcat-websdr.js.
const { KiwiSdrClient } = require('../lib/kiwisdr');
const { WebSdrClient } = require('../lib/websdr');
const RtlTcpAudio = require('../lib/rtltcp-audio');
const SdrConnectAudio = require('../lib/sdrconnect-audio');
const SdrConnect = require('../lib/sdrconnect-client');
const SdrConnectProto = require('../lib/sdrconnect-protocol');

/**
 * sdrClientOwner: the receiver connected or connecting; this file alone replaces it. dial: the radio's own { hz, mode } now.
 * sdr: sdr-listen.js. jtcat: jtcat-websdr.js. scope: what the band scope reads, by address:
 * shareFor(host, port), sdrConnectFor(host, port), rtlTcpFor(host, port).
 * @param {Record<string, any>} app
 */
module.exports = function startSdrConnect({
  ipcMain, settingsOwner, sdrClientOwner, sendCatLog, dial, sdr, jtcat, scope,
}) {
/** @type {any} */
let settings = null;
settingsOwner.watch((/** @type {any} */ v) => { settings = v; });
/** @type {any} */
let kiwiClient = null;
sdrClientOwner.watch((/** @type {any} */ c) => { kiwiClient = c; });
/** @type {any} */
let kiwiAttempt = null; // the connect the SDR connect guard is watching (#1339); null = closed by choice
let kiwiActive = false;
let kiwiConnectSeq = 0; // a newer kiwi-connect during the rtl_tcp probe wins

/** @param {any} asked */
function sdrAddress({ host: rawHost, port: rawPort, password, tls: tlsAsked }) {
  // Inline station password: "password@host:port" in the SDR field.
  // KiwiSDR sysops hand out passwords for full-length sessions on
  // preview-limited receivers (work item kiwi-preview-bump-too-busy);
  // parsed HERE because every surface funnels through this one intake —
  // desktop field, web client, and phone — so no UI needed a new field.
  // The password lives in the plain station string; lib/settings-secrets.js
  // declares it, so Settings > Export leaves it out and a Guest Pass never
  // receives it.
  let hostIn = rawHost || '';
  let stationPassword = password;
  const atIdx = hostIn.lastIndexOf('@');
  if (atIdx > 0) {
    stationPassword = hostIn.slice(0, atIdx);
    hostIn = hostIn.slice(atIdx + 1);
    sendCatLog('[WebSDR] Using inline station password for ' + hostIn);
  }
  // Sanitize host — strip http://, https://, trailing slashes. An https://
  // entry is a KiwiSDR whose owner turned on HTTPS: its audio is wss://
  // (the VFO window strips the scheme and says so in `tls`). Every other
  // caller is covered by the client's own wss:// retry (lib/kiwisdr.js).
  const tls = tlsAsked === true || /^https:\/\//i.test(hostIn.trim());
  const host = hostIn.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const port = rawPort || 8073;
  return { host, port, tls, stationPassword };
}

// Protocol selection: 8073 = KiwiSDR. Any other port is asked first
// whether it is an rtl_tcp server (an RTL-SDR, or rsp_tcp for an SDRplay):
// rtl_tcp greets with "RTL0" the instant the socket opens, a WebSDR.org
// (an HTTP server) says nothing until asked, so a second of silence =
// WebSDR.org as before. A server that is already the band scope is not
// probed (rtl_tcp takes one client): the listener shares the scope's IQ.
// WebSDR.org has its own byte-tagged binary protocol over a WebSocket at
// /~~stream — see lib/websdr.js. All three clients share the same
// EventEmitter shape so the wiring below works for any of them.
/** @param {string} host @param {any} port @returns {{ kind: string, scopeShare: any, ask: boolean }} ask: only an rtl_tcp probe can tell */
function sdrKindOf(host, port) {
  const isKiwi = port === 8073;
  // SDRconnect (an SDRplay nRSP-ST, or any SDRplay): its WebSocket API port
  // 5454, or the address the rig's band scope reads through SDRconnect.
  // Known before the rtl_tcp probe, which would only cost it a second.
  const isSdrConnect = !isKiwi && (Number(port) === SdrConnectProto.DEFAULT_PORT || scope.sdrConnectFor(host, port) !== null);
  const scopeShare = isKiwi || isSdrConnect ? null : scope.shareFor(host, port);
  const sdrKind = isSdrConnect ? 'sdrconnect' : scopeShare ? 'rtl_tcp' : isKiwi ? 'kiwisdr' : 'websdr';
  return { kind: sdrKind, scopeShare, ask: sdrKind === 'websdr' };
}

/** The client for that kind becomes the receiver. @param {string} kind @param {string} host @param {any} port @param {any} rtlHeader */
function makeClient(kind, host, port, rtlHeader) {
  if (kind === 'sdrconnect') {
    sdrClientOwner.set(new SdrConnectAudio.SdrConnectAudioClient({ sdr: scope.sdrConnectFor(host, port) || {} }));
    sendCatLog(`[WebSDR] ${host}:${port} is SDRconnect: it does the receiving, POTACAT tunes it and plays its audio`);
  } else if (kind === 'rtl_tcp') {
    sdrClientOwner.set(new RtlTcpAudio.RtlTcpAudioClient({ sdr: scope.rtlTcpFor(host, port) }));
    sendCatLog(`[WebSDR] ${host}:${port} is an rtl_tcp server (${rtlHeader ? rtlHeader.tunerName : 'shared with the band scope'}): POTACAT demodulates its IQ`);
  } else if (kind === 'websdr') {
    sdrClientOwner.set(new WebSdrClient());
    sendCatLog(`[WebSDR] Using WebSDR.org protocol for ${host}:${port}`);
  } else {
    sdrClientOwner.set(new KiwiSdrClient());
  }
}

/** @param {string} kiwiFullHost @param {string} sdrKind @param {boolean} [auto] a tune the radio cannot reach asked for it */
function wireClient(kiwiFullHost, sdrKind, auto) {
  // One attempt, for the connect guard (#1339): audio = it works; an error
  // or a close before any audio = a failure; a refusal is one even after
  // audio (a Kiwi plays a short preview, then says no). Counted once.
  if (!auto) sdr.sdrConnectGuard.noteManual(kiwiFullHost);
  const attempt = { key: kiwiFullHost, gotAudio: false, counted: false };
  kiwiAttempt = attempt;
  /** @param {any} [refusal] */
  const attemptFailed = (refusal) => {
    if (kiwiAttempt !== attempt || attempt.counted) return;
    if (refusal == null && attempt.gotAudio) return;
    attempt.counted = true;
    if (refusal != null) sdr.sdrConnectGuard.noteRefusal(attempt.key, refusal);
    else sdr.sdrConnectGuard.noteFailure(attempt.key);
  };
  kiwiClient.on('refused', (/** @type {any} */ why) => attemptFailed(why));
  kiwiClient.on('log', (/** @type {string} */ msg) => sendCatLog(`[WebSDR] ${msg}`));
  kiwiClient.on('connected', () => {
    kiwiActive = true;
    sdr.arrived(kiwiFullHost, sdrKind, !auto);
    sendCatLog(`[WebSDR] Connected to ${kiwiFullHost}${auto ? ' (for a frequency the radio cannot reach)' : ''}`);
    // Auto-tune to current rig frequency on connect, or to JTCAT's dial
    // when JTCAT is receiving from this SDR (#243).
    if (jtcat.sdrConnected()) {
      // tuned to JTCAT's dial
    } else if (dial().hz > 0 && dial().mode) {
      const mode = dial().mode.toLowerCase().replace('digu', 'usb').replace('digl', 'lsb').replace('pktusb', 'usb').replace('pktlsb', 'lsb');
      kiwiClient.tune(dial().hz / 1000, mode);
    }
    if (kiwiClient.setAgc) kiwiClient.setAgc(true);
    sdr.startHearing();
  });
  let _kiwiAudioCount = 0;
  kiwiClient.once('audio', () => { attempt.gotAudio = true; sdr.sdrConnectGuard.noteSuccess(attempt.key); }); // it works (#1339)
  kiwiClient.on('audio', (/** @type {Float32Array} */ pcmFloat, /** @type {number} */ sampleRate) => {
    jtcat.sdrAudio(pcmFloat, sampleRate);
    if (!sdr.listenSdr.live) return;   // idle: connected and following the dial, but not what you hear
    if (++_kiwiAudioCount === 1) sendCatLog(`[WebSDR] First audio packet: ${pcmFloat.length} samples @ ${sampleRate}Hz`);
    sdr.hear(pcmFloat, sampleRate, _kiwiAudioCount);
  });
  kiwiClient.on('smeter', (/** @type {number} */ dbm) => sdr.smeter(dbm));
  kiwiClient.on('disconnected', () => {
    attemptFailed();
    kiwiActive = false;
    sdr.lost();
  });
  kiwiClient.on('error', (/** @type {string} */ msg) => {
    attemptFailed();
    sdr.failed(msg, kiwiFullHost);
  });
}

/** @param {string} kind @param {any} address @param {any} scopeShare */
function startClient(kind, { host, port, tls, stationPassword }, scopeShare) {
  if (kind === 'sdrconnect') {
    // SDRconnect: the target first, so the receiver goes straight to the dial.
    if (dial().hz > 0) kiwiClient.tune(dial().hz / 1000, sdr.sdrListenMode(dial().mode || 'USB', dial().hz));
    kiwiClient.connect(host, port);
  } else if (kind === 'rtl_tcp') {
    // rtl_tcp: the target first, so the SDR goes straight to the dial.
    if (dial().hz > 0) kiwiClient.tune(dial().hz / 1000, dial().mode || 'USB'); // normalizeMode reads DIGU/PKTLSB/…
    if (scopeShare) {
      kiwiClient.host = host;
      kiwiClient.port = port;
      kiwiClient.attach(scopeShare.client, scopeShare);
    } else {
      kiwiClient.connect(host, port);
    }
  } else if (kind === 'websdr') {
    // WebSDR.org: connect signature is (host, port, freqKhz, mode, options).
    // We send an initial tune at connect time so the receiver has a valid
    // frequency before any audio flows. Subsequent QSYs use kiwiClient.tune().
    const freqKhz = dial().hz > 0 ? dial().hz / 1000 : 7200;
    const mode = (dial().mode || 'USB').toLowerCase()
      .replace('digu', 'usb').replace('digl', 'lsb')
      .replace('pktusb', 'usb').replace('pktlsb', 'lsb');
    kiwiClient.connect(host, port, freqKhz, mode, { callsign: settings.myCallsign || '' });
  } else {
    // KiwiSDR connect: pass myCallsign through so the client can both
    // identify (SET ident_user) and authenticate as a real ham (SET auth p=)
    // for extended listener time on tlimit-restricted kiwis.
    kiwiClient.connect(host, port, stationPassword, settings.myCallsign || '', { tls });
  }
}

/** @param {any} _e @param {any} asked */
async function connect(_e, asked) {
  const address = sdrAddress(asked), { host, port } = address, { auto } = asked;
  if (!host) { sendCatLog('[WebSDR] No host specified'); return; }
  kiwiAttempt = null; // the receiver being left is not a failed attempt
  if (kiwiClient) kiwiClient.disconnect();
  const seq = ++kiwiConnectSeq;
  const found = sdrKindOf(host, port);
  // Only a receiver that has to be asked is waited for. Any other is there before the next message is read,
  // so that a second connect, or a disconnect, finds it.
  const rtlHeader = found.ask ? await RtlTcpAudio.probeRtlTcp(host, port, 1000) : null;
  if (seq !== kiwiConnectSeq) return; // the operator picked another receiver meanwhile
  const kind = rtlHeader ? 'rtl_tcp' : found.kind;
  makeClient(kind, host, port, rtlHeader);
  wireClient(host + ':' + port, kind, auto);
  startClient(kind, address, found.scopeShare);
}

/** Closed by choice, in a window here or on a device. */
function close() {
  kiwiAttempt = null; // closed by choice, not a failure
  if (kiwiClient) { kiwiClient.disconnect(); sdrClientOwner.set(null); }
  kiwiActive = false;
}

// (Earlier this block wrapped sendCatFrequency to also retune the kiwi on
// every cat 'frequency' poll response. That race-conditioned with the
// spot-click path: the rig takes ~500 ms to process FA<new>, so the next
// poll responds with the OLD frequency, and the wrapper would yank the
// kiwi back to the previous tuning every second. tuneRadio() and the
// 'tune' / 'apply-vfo-profile' IPC handlers already retune the kiwi
// directly with the authoritative spot data, so the wrapper was strictly
// harmful and is removed. External rig tunes (knob, SmartSDR app) no
// longer auto-follow the kiwi — acceptable; that path needs a real
// race-protection design before re-introducing.)
function register() {
  ipcMain.on('kiwi-connect', connect);
  ipcMain.on('kiwi-disconnect', () => { close(); sdr.closed(); });
  ipcMain.on('kiwi-tune', (/** @type {any} */ _e, /** @type {any} */ { freqKhz, mode }) => {
    if (kiwiClient && kiwiClient.connected) {
      const m = (mode || 'usb').toLowerCase().replace('digu', 'usb').replace('digl', 'lsb').replace('pktusb', 'usb').replace('pktlsb', 'lsb');
      kiwiClient.tune(freqKhz, m);
    }
  });
  // Settings > Radio, Band scope from an SDR, SDRconnect: is it there, which receivers. Read-only.
  ipcMain.handle('sdrconnect-probe', async (/** @type {any} */ _e, /** @type {any} */ { host, port } = {}) => {
    const h = String(host || '127.0.0.1').trim() || '127.0.0.1';
    const p = parseInt(port, 10) || SdrConnectProto.DEFAULT_PORT;
    try { return await SdrConnect.probeSdrConnect(h, p); } catch (/** @type {any} */ e) { return { ok: false, problem: SdrConnectProto.describeSdrConnectError('unreachable', { host: h, port: p, detail: e && e.message }) }; }
  });
}

/** The receiver, when it can be tuned along with the radio; else null. */
const tunable = () => (kiwiActive && kiwiClient && kiwiClient.connected ? kiwiClient : null);

return { register, close, tunable, isActive: () => kiwiActive };
};
