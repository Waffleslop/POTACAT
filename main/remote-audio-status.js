// What the hidden ECHOCAT audio window reports: its state and its log lines, and the level of the phone's voice.
// It reads reports; it keys nothing and chooses no device. Whether that voice may transmit is kept in main.js.
const { voiceTapOverSummary } = require('../lib/voice-tap-stats');

module.exports = function startRemoteAudioStatus({
  ipcMain, windows, currentRemoteServer, getRemoteAudioWin, sendCatLog, noteTxOutput, notePeak,
}) {
// Called by main.js at start, where these handlers have always been registered.
function register() {
  ipcMain.on('remote-audio-status', (_e, status) => {
    const remoteServer = currentRemoteServer(), remoteAudioWin = getRemoteAudioWin();
    console.log('[Echo CAT Audio]', JSON.stringify(status));
    // Hide audio window once getUserMedia has captured (was shown briefly for Chromium 134+)
    if (status.status === 'started' && remoteAudioWin && !remoteAudioWin.isDestroyed()) {
      remoteAudioWin.hide();
    }
    // Forward audio connection state to phone
    if (status.connectionState && remoteServer) {
      remoteServer.broadcastRadioStatus({ audioState: status.connectionState });
    }
    // Relay diagnostics for the [CAT] log — the offerer (shack) side of the
    // double-CGNAT proof. Mirrors the answerer's rac-state logging.
    // Gather summary: proves whether the shack side actually has srflx/relay
    // candidates. Host-only WITH servers configured = the bridge window's
    // STUN/TURN path is broken (DNS -105 incident, 2026-08-02) — the session
    // will still connect on the LAN but an off-LAN client cannot.
    if (status.iceGathered) {
      const g = status.iceGathered;
      const starved = g.servers > 0 && g.srflx === 0 && g.relay === 0;
      sendCatLog(`[Echo CAT Audio] ICE gathered — host ${g.host}, srflx ${g.srflx}, relay ${g.relay}` +
        ` (${g.servers} servers configured)` +
        (starved ? ' — HOST-ONLY: STUN/TURN unreachable from the bridge (DNS or UDP blocked); off-LAN clients will NOT get audio' : ''));
    }
    if (status.iceCandidateError) {
      const e = status.iceCandidateError;
      sendCatLog(`[Echo CAT Audio] ICE gather error ${e.errorCode} for ${e.url}` +
        (e.errorText ? ` — ${e.errorText}` : ''));
    }
    if (status.selectedPair) {
      const p = status.selectedPair;
      const relayed = (p.local === 'relay' || p.remote === 'relay');
      sendCatLog(`[Echo CAT Audio] ICE connected via ${p.local}/${p.remote} (${p.protocol})` +
        (relayed ? ' — RELAY (CGNAT path working)' : ' — direct'));
    }
    if (status.iceConnectionState === 'failed') {
      sendCatLog('[Echo CAT Audio] ICE FAILED — no working path (CGNAT clients need TURN relay creds)');
    }
    // The capture device actually opened, and any refusal/warning about it.
    // These went to console.error only, so they never reached session.log or a
    // bug report — which is why N2FSM's log showed no trace of the app opening
    // his microphone (2026-08-28).
    if (status.captureLabel) {
      sendCatLog(`[Echo CAT Audio] capturing radio audio from: ${status.captureLabel}`);
    }
    noteTxOutput(status); // may the phone's voice transmit: main.js
    if (status.txOutputLabel) {
      sendCatLog(`[Echo CAT Audio] playing the device's microphone to: ${status.txOutputLabel}`);
    }
    if (status.warning) {
      sendCatLog(`[Echo CAT Audio] WARNING: ${status.warning}`);
    }
    if (status.error) {
      sendCatLog(`[Echo CAT Audio] ERROR: ${status.error}`);
      console.error('[Echo CAT Audio] Error:', status.error);
    }
    // #1177: one line per over on the direct routes, the bridge's own count
    // of what its TX tap rendered and forwarded (lib/voice-tap-stats.js).
    if (status.txTap && typeof status.txTap === 'object') {
      sendCatLog(`[Echo CAT Audio] ${voiceTapOverSummary(status.txTap).line}`);
    }
  });

  // PC-side TX peak from the ECHOCAT remote-audio bridge — forward to the VFO
  // popout so its TX meter shows whether phone audio is actually reaching the
  // radio's USB CODEC. Also pushed to the phone so users on small screens who
  // can't see the desktop VFO can monitor their own TX level from the phone
  // Settings panel.
  ipcMain.on('remote-audio-tx-meter', (_e, peak) => {
    notePeak(peak);
    const remoteServer = currentRemoteServer(), vfoPopoutWin = windows.get('vfo');
    if (vfoPopoutWin && !vfoPopoutWin.isDestroyed()) {
      vfoPopoutWin.webContents.send('vfo-popout-tx-meter', peak);
    }
    if (remoteServer && remoteServer.running) {
      remoteServer.sendToClient({ type: 'tx-meter', value: peak });
    }
  });
}

return { register };
};
