// @ts-check
// Who you hear: the radio, or the SDR where the radio cannot go. Nothing here moves the radio or keys it: main.js tunes the
// radio, and asks listenSdrArbitrate() first. The receiver's own connection is sdr-connect.js.
// (Casey 2026-10-30, lib/listen-source.js.) `listenSdr.live` = the SDR is what
// every surface plays (kiwi-status connected:true on the wire, the signal the
// VFO window, ECHOCAT Web and the phone already follow to mute the radio and
// play the SDR). `auto` = POTACAT chose it because the tuned frequency is
// outside the radio's receive range; `kiwiManual` = the operator picked the
// SDR to listen through (local QRM on HF), which stays wherever the dial goes.
// While live, the radio's own dial is tracked in _currentFreqHz but not
// shown; the displayed frequency is the SDR's, and a tune back inside the
// radio's range hands the displays and the audio straight back.
// `withoutRig` = the SDR took a tune because the radio could not be tuned
// (switched off, CAT link down: #1100); it ends when the radio answers again.
const ListenSource = require('../lib/listen-source');
const SdrConnectProto = require('../lib/sdrconnect-protocol');
const SsbSideband = require('../lib/ssb-sideband');
const { createSdrConnectGuard } = require('../lib/sdr-connect-guard');

/**
 * sdrClientOwner: the connected receiver (sdr-connect.js). dial: the radio's own { hz, mode } now.
 * rig: what the radio in use can do: reachNow(), unlistedBand(hz), name(), sdrOnly().
 * toRemoteAudio(channel, payload): the hidden audio window, when it is open.
 * @param {Record<string, any>} app
 */
module.exports = function startSdrListen({
  settingsOwner, serverOwner, sdrClientOwner, windows, sendCatLog, sendCatFrequency, dial, rig, toRemoteAudio,
}) {
/** @type {any} */
let settings = null;
settingsOwner.watch((/** @type {any} */ v) => { settings = v; });
/** @type {any} */
let kiwiClient = null;
sdrClientOwner.watch((/** @type {any} */ c) => { kiwiClient = c; });
/** @param {any} msg */
const toPhone = (msg) => {
  const remoteServer = serverOwner.get();
  if (remoteServer && remoteServer.hasClient && remoteServer.hasClient()) remoteServer.sendToClient(msg);
};

const listenSdr = { live: false, auto: false, hz: 0, mode: '', withoutRig: false };
let kiwiManual = false;
let kiwiLiveHost = '';
let kiwiKind = '';
/** @type {{ hz: number, mode: string } | null} */
let kiwiAutoPending = null;   // { hz, mode } waiting for an auto-connect to come up
// Automatic connects back off, stop after repeated failures, and stop on a
// refusal, per receiver (#1339: a Kiwi locked an operator out for 24 h).
const sdrConnectGuard = createSdrConnectGuard();
const _sdrGuardNoticeAt = new Map(); // receiver -> when the operator was last told it is held back

// The SDR holds the readouts only when it took over a frequency the radio
// cannot reach (auto): the radio's dial is elsewhere. An SDR the operator
// CHOSE follows the radio's dial, so the dial is what every readout shows.
// Keyed on live alone, a chosen SDR (live, listenSdr.hz never set) froze the
// VFO window on the frequency before the next spot click (df1vb IC-7100 +
// WebSDR, GitHub #117).
function sdrHoldsDial() { return !!(listenSdr.live && listenSdr.auto); }
function displayFreqHz() { return sdrHoldsDial() ? listenSdr.hz : dial().hz; }
function displayMode() { return sdrHoldsDial() ? (listenSdr.mode || dial().mode) : dial().mode; }

function listenSdrState() {
  if (!kiwiClient || !kiwiClient.connected) return null;
  return { connected: true, reach: kiwiClient.reach === undefined ? null : kiwiClient.reach, manual: kiwiManual };
}

/** The first SDR in Settings > Station > WebSDR that could hear hz, or null. */
function sdrCandidateFor(hz) {
  const list = Array.isArray(settings.kiwiSdrList) ? settings.kiwiSdrList : [];
  for (const e of list) {
    const clean = String((e && e.host) || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
    if (!clean) continue;
    const parts = clean.split(':');
    const port = parseInt(parts[1], 10) || 8073;
    const reach = port === 8073 ? ListenSource.KIWI_REACH : port === SdrConnectProto.DEFAULT_PORT ? ListenSource.SDRPLAY_REACH : ListenSource.RTL_TCP_ASSUMED;   // a WebSDR.org port is tried as rtl_tcp first
    if (ListenSource.covers(reach, hz)) return { host: parts[0], port, label: (e && e.label) || clean };
  }
  return null;
}

/** kiwi-status to every surface. connected = you hear the SDR; reach rides along for the Landmarks tab. */
function broadcastKiwiStatus(connected, extra) {
  const reach = kiwiClient && kiwiClient.connected && kiwiClient.reach !== undefined ? kiwiClient.reach : null;
  const msg = { connected: !!connected, host: kiwiLiveHost || undefined, kind: kiwiKind || undefined, reach: reach || undefined, rigReach: rig.reachNow() || undefined, sdrOnly: rig.sdrOnly(), ...(extra || {}) };
  for (const wc of require('electron').webContents.getAllWebContents()) wc.send('kiwi-status', msg);
  toPhone({ type: 'kiwi-status', ...msg });
}

/** The SDR becomes what you hear. */
function kiwiGoLive(auto) {
  listenSdr.live = true;
  listenSdr.auto = !!auto;
  broadcastKiwiStatus(true);
  toRemoteAudio('kiwi-active', true);
}

/** Back to the radio: the SDR stays connected, idle, following the dial. */
function kiwiGoIdle(why) {
  if (!listenSdr.live) return;
  listenSdr.live = false;
  listenSdr.auto = false;
  listenSdr.withoutRig = false;
  sendCatLog(`[WebSDR] Back to the radio${why ? ' — ' + why : ''}`);
  broadcastKiwiStatus(false, { available: !!(kiwiClient && kiwiClient.connected) });
  toRemoteAudio('kiwi-active', false);
  if (dial().hz > 0) sendCatFrequency(dial().hz);   // every readout snaps back to the radio
}

function sdrListenMode(mode, hz) {
  const m = String(mode || listenSdr.mode || (hz > 30e6 ? 'FM' : (dial().mode || 'USB'))).toUpperCase();
  return m === 'DIGU' || m === 'PKTUSB' || m === 'FT8' || m === 'FT4' || m === 'FT2' || m === 'MSK144' || m === 'WSPR' ? 'USB' : m === 'DIGL' || m === 'PKTLSB' ? 'LSB' : m === 'SSB' ? SsbSideband.ssbSideband(hz) : m;
}

/** The connected SDR becomes what you hear at hz; the radio (if any) stays where it is. */
function listenSdrTake(hz, mode, why) {
  const m = sdrListenMode(mode, hz);
  listenSdr.hz = hz; listenSdr.mode = m;
  kiwiClient.tune(hz / 1000, m.toLowerCase());
  if (!listenSdr.live) {
    sendCatLog(`[WebSDR] ${ListenSource.fmtMhz(hz)} ${m} ${why}: listening through ${kiwiLiveHost || 'the SDR'}` + (dial().hz > 0 ? `; the radio stays on ${ListenSource.fmtMhz(dial().hz)}` : ''));
    kiwiGoLive(true);
  }
  sendCatFrequency(hz);   // the displays show what you hear (the radio's dial is kept, not shown)
}

/**
 * A tune POTACAT cannot give the radio (switched off, CAT link down, no CAT
 * control) goes to the connected SDR (#329 phone, #1100 desktop). Nothing is
 * sent to the radio. The SDR holds every readout meanwhile, a chosen SDR too:
 * with the radio away there is no radio dial to show.
 */
function listenSdrTakeWithoutRig(hz, mode, why) {
  listenSdr.withoutRig = true;
  if (listenSdr.live) listenSdr.auto = true;
  listenSdrTake(hz, mode, why);
  broadcastKiwiStatus(true);   // the windows learn "Radio off: SDR only" with the first SDR-only tune
}

/**
 * The radio answers again (#1100). The radio is NOT tuned to the SDR's last
 * frequency: a reconnect has never tuned the radio, and the radio keeps the
 * dial it has. The SDR-only spell ends: an SDR the operator chose follows the
 * radio's dial again (and is retuned to it, so what you hear matches the
 * readout); one that took over only because the radio was off goes idle.
 * The next tune moves the radio as it always has.
 */
function listenSdrRadioBack() {
  if (!listenSdr.withoutRig) return;
  listenSdr.withoutRig = false;
  if (!listenSdr.live) return;
  if (kiwiManual && kiwiClient && kiwiClient.connected) {
    listenSdr.auto = false;
    sendCatLog('[WebSDR] The radio is back: the SDR follows its dial again');
    if (dial().hz > 0) kiwiClient.tune(dial().hz / 1000, sdrListenMode(dial().mode, dial().hz).toLowerCase());
    broadcastKiwiStatus(true);
    if (dial().hz > 0) sendCatFrequency(dial().hz);   // every readout returns to the radio
    return;
  }
  kiwiGoIdle('the radio is back');
}

/** Bring up the first listed SDR that covers hz and finish the tune when it answers (listenSdrResume). False when none covers it. */
function listenSdrConnectFor(hz, mode, why, held = []) {
  const cand = sdrCandidateFor(hz);
  if (!cand) return false;
  const gate = sdrConnectGuard.allowAuto(cand.host + ':' + cand.port, cand.label);
  if (!gate.ok) {
    sendCatLog(`[WebSDR] Not connecting by itself: ${gate.why}`); held.push(gate.why); // for the refusal that follows it (#1591)
    const win = windows.get('main');
    const key = cand.host + ':' + cand.port;
    const last = _sdrGuardNoticeAt.get(key) || 0;
    if (Date.now() - last > 60000 && win && !win.isDestroyed()) {   // once a minute, not on every spot click
      _sdrGuardNoticeAt.set(key, Date.now());
      win.webContents.send('app-notice', { text: gate.why, kind: 'warn', duration: 12000 });
    }
    return false;
  }
  kiwiAutoPending = { hz, mode: sdrListenMode(mode, hz) };
  sendCatLog(`[WebSDR] ${ListenSource.fmtMhz(hz)} ${why}: connecting ${cand.label} to listen through`);
  require('electron').ipcMain.emit('kiwi-connect', { sender: { send: () => {} } }, { host: cand.host, port: cand.port, auto: true });
  return true;
}

/**
 * Called by tuneRadio before anything moves. Returns 'rig' (carry on), 'sdr'
 * (the SDR took it, the radio stays) or 'none' (nothing can hear it, refused).
 */
function listenSdrArbitrate(hz, mode, origin) {
  const rigReach = rig.reachNow();
  const sdr = listenSdrState();
  const d = ListenSource.decide(hz, rigReach, sdr);
  if (d.source === 'rig') {
    if (listenSdr.live && listenSdr.auto) kiwiGoIdle(`${ListenSource.fmtMhz(hz)} is within the radio's range`);
    return 'rig';
  }
  if (d.source === 'sdr') {
    // The operator's own choice: the SDR follows the dial as it always has,
    // and the radio tunes too (tuneRadio's own auto-tune moves the SDR).
    if (d.reason === 'chosen') return 'rig';
    listenSdrTake(hz, mode, 'is outside the radio\'s range');
    return 'sdr';
  }
  // Nothing connected can hear it. An SDR in the list that could: bring it up and come back here.
  const held = [], rigName = rig.name() || 'the radio';
  if (!(kiwiClient && kiwiClient.connected) && listenSdrConnectFor(hz, mode, 'is outside the radio\'s range', held)) return 'sdr';
  const why = ListenSource.refusal(hz, d, rigName, kiwiLiveHost, { unlistedBand: rig.unlistedBand(hz), held: held[0] });
  sendCatLog(`[tune] refused: ${why}`);
  const win = windows.get('main'), vfoPopoutWin = windows.get('vfo');
  if (vfoPopoutWin && !vfoPopoutWin.isDestroyed()) vfoPopoutWin.webContents.send('tune-blocked', why);
  if (win && !win.isDestroyed()) win.webContents.send('app-notice', { text: why, kind: 'warn', duration: 12000 });
  toPhone({ type: 'tune-blocked', reason: why });
  return 'none';
}

/** An auto-connected SDR came up: finish the tune that asked for it. */
function listenSdrResume() {
  const p = kiwiAutoPending;
  kiwiAutoPending = null;
  if (p && p.hz > 0) listenSdrArbitrate(p.hz, p.mode);
}

/** What the main window needs to know about the SDR at load: present, and its reach. */
function kiwiStatusHint() {
  const win = windows.get('main');
  if (!win || win.isDestroyed()) return;
  const connected = !!(kiwiClient && kiwiClient.connected);
  let reach = connected && kiwiClient.reach !== undefined ? kiwiClient.reach : null;
  if (!reach) { const c = sdrCandidateFor(144e6) || sdrCandidateFor(14e6); if (c) reach = c.port === 8073 ? ListenSource.KIWI_REACH : c.port === SdrConnectProto.DEFAULT_PORT ? ListenSource.SDRPLAY_REACH : ListenSource.RTL_TCP_ASSUMED; }
  win.webContents.send('kiwi-status', { connected: listenSdr.live, host: kiwiLiveHost || undefined, kind: kiwiKind || undefined, available: !!reach, reach: reach || undefined, rigReach: rig.reachNow() || undefined });
}

// ── What sdr-connect.js tells: the receiver came up, plays, fell silent or was closed ──

/** @param {string} host @param {string} kind @param {boolean} manual */
function arrived(host, kind, manual) {
  kiwiManual = manual;
  kiwiLiveHost = host;
  kiwiKind = kind;
}

/** Tuned and ready. */
function startHearing() {
  // `kind` tells a phone not to open a station web page for rtl_tcp
  // (there is none): its audio comes over the WebRTC voice path. The
  // bridge swaps the peer's track to the SDR while it is live (Gap 20a).
  // Chosen by the operator: live now. Brought up by a tune the radio
  // cannot reach: the arbiter decides (listenSdrResume).
  if (kiwiManual) kiwiGoLive(false);
  else { broadcastKiwiStatus(false, { available: true }); listenSdrResume(); }
}

/** One packet while the SDR is what you hear. @param {Float32Array} pcmFloat @param {number} sampleRate @param {number} count packets so far */
function hear(pcmFloat, sampleRate, count) {
  // Send the Float32Array directly to each recipient — Electron's
  // structured clone preserves TypedArrays. The previous
  // Array.from(pcmFloat) boxed every sample as a 24-byte HeapNumber
  // (vs 4 raw bytes), creating ~6x more garbage per frame and
  // contributing to the main-process OOM that crashed K3SBP
  // twice at the 1.7 GB heap ceiling.
  // Forward audio to VFO popout and main window
  const win = windows.get('main'), vfoPopoutWin = windows.get('vfo');
  if (vfoPopoutWin && !vfoPopoutWin.isDestroyed()) {
    vfoPopoutWin.webContents.send('kiwi-audio', { pcm: pcmFloat, sampleRate });
  }
  if (win && !win.isDestroyed()) {
    win.webContents.send('kiwi-audio', { pcm: pcmFloat, sampleRate });
  }
  // Forward to the WebRTC bridge so mobile clients hear SDR audio over
  // the WebRTC peer (no Web Audio on RN). The browser ECHOCAT mutes
  // remoteAudio while Kiwi is active and decodes raw PCM directly, so
  // double-playback isn't an issue. (Gap 20a.)
  toRemoteAudio('kiwi-audio-frame', { pcm: pcmFloat, sampleRate });
  // Forward to ECHOCAT phone via WebSocket — kept for the browser ECHOCAT
  // path (Web Audio decoder); mobile ignores this and uses the WebRTC
  // track that the bridge above feeds.
  //
  // The WS path JSON.stringify's the message, which silently mangles
  // a Float32Array into {"0":x,"1":y,…}. The Electron IPC paths above
  // preserve TypedArrays via structured clone — only this branch needs
  // an explicit Array.from. The HeapNumber pressure noted in the
  // comment above only applies when ECHOCAT WS is connected AND a
  // Kiwi/WebSDR is streaming, which is rare enough to accept the cost.
  const remoteServer = serverOwner.get();
  if (remoteServer && remoteServer.hasClient && remoteServer.hasClient()) {
    const pcmArr = Array.from(pcmFloat);
    if (count === 10) sendCatLog(`[WebSDR] Streaming audio to ECHOCAT (${pcmArr.length} samples/packet)`);
    remoteServer.sendToClient({ type: 'kiwi-audio', pcm: pcmArr, sampleRate });
  }
}

/** @param {number} dbm */
function smeter(dbm) {
  const vfoPopoutWin = windows.get('vfo');
  if (vfoPopoutWin && !vfoPopoutWin.isDestroyed()) {
    vfoPopoutWin.webContents.send('kiwi-smeter', dbm);
  }
}

/** The SDR is no longer what you hear. @returns {boolean} it was */
function stopHearing() {
  const wasLive = listenSdr.live;
  listenSdr.live = false; listenSdr.auto = false; listenSdr.withoutRig = false;
  return wasLive;
}

/** Its connection closed. */
function lost() {
  const wasLive = stopHearing(); kiwiLiveHost = '';
  if (wasLive && dial().hz > 0) sendCatFrequency(dial().hz);   // the readouts return to the radio
  sendCatLog('[WebSDR] Disconnected');
  for (const wc of require('electron').webContents.getAllWebContents()) {
    wc.send('kiwi-status', { connected: false });
  }
  // Restore rig audio on the WebRTC peer.
  toRemoteAudio('kiwi-active', false);
  toPhone({ type: 'kiwi-status', connected: false });
}

/** @param {string} msg @param {string} host */
function failed(msg, host) {
  sendCatLog(`[WebSDR] Error: ${msg}`);
  stopHearing();
  for (const wc of require('electron').webContents.getAllWebContents()) {
    wc.send('kiwi-status', { connected: false, error: msg, host }); // host: the VFO window names it (#390)
  }
  toPhone({ type: 'kiwi-status', connected: false, error: msg });
}

/** The operator closed it in a window here. */
function closed() {
  kiwiManual = false;
  const wasLive = stopHearing(); kiwiLiveHost = '';
  if (wasLive && dial().hz > 0) sendCatFrequency(dial().hz);
}

return {
  listenSdr, sdrConnectGuard, sdrHoldsDial, displayFreqHz, displayMode, listenSdrState, sdrCandidateFor, broadcastKiwiStatus, sdrListenMode,
  listenSdrTakeWithoutRig, listenSdrRadioBack, listenSdrConnectFor, listenSdrArbitrate, kiwiStatusHint,
  arrived, startHearing, hear, smeter, lost, failed, closed,
};
};
