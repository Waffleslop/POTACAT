// Audio health for ECHOCAT: the hidden audio window says when the radio's audio has gone silent or come back,
// and this tells the phone and keeps the answer for the status push. It reads a report; it keys nothing and
// sets no level or device.

/** @param {{ ipcMain: import('electron').IpcMain } & Record<string, any>} parts */
module.exports = function startRemoteAudioHealth({
  ipcMain, getRemoteServer, sendCatLog, audioSilenceIsSquelch, broadcastRemoteRadioStatus,
}) {
// Audio-bridge silence tracker, fed by remote-audio-health IPC from
// the hidden audio bridge window. Used to populate audio-health
// pushes and the audioOk flag on the periodic status snapshot.
let _audioBridgeSilent = false;
let _audioBridgeSilentSince = 0;
let _audioSquelchNoted = false;

// Called by main.js at start, where this handler has always been registered.
function register() {
  // Audio-health state from the bridge. _audioBridgeSilent reflects what
  // the bridge's peak monitor is reporting; broadcastRemoteRadioStatus
  // also picks this up to populate audioOk on the periodic status push.
  ipcMain.on('remote-audio-health', (_e, state) => {
    const remoteServer = getRemoteServer();
    let newSilent = !!(state && state.silent);
    const reason = (state && state.reason) || '';
    // Exact digital silence is what an FM radio with its squelch closed sends
    // a sound card (a handheld on a Digirig: no hiss at all until a signal
    // opens it). Reported as a dead bridge, the phone rebuilt the audio every
    // 90 s, so a reset could land on the transmission it was waiting for
    // (KS9B, 2 m handheld on a Digirig Lite, 2026-10-24). Not a fault there.
    if (newSilent && audioSilenceIsSquelch()) {
      if (!_audioSquelchNoted) {
        _audioSquelchNoted = true;
        sendCatLog('[Echo CAT] Radio audio is silent between signals — normal for FM with the squelch closed (or a radio with no CAT control); the audio link is left running');
      }
      newSilent = false;
    }
    if (_audioBridgeSilent === newSilent) return;
    _audioBridgeSilent = newSilent;
    _audioBridgeSilentSince = newSilent ? Date.now() : 0;
    sendCatLog(`[Echo CAT] Audio-bridge health: ${newSilent ? 'SILENT (' + reason + ')' : 'OK (recovered)'}`);
    if (remoteServer && remoteServer.running) {
      const payload = newSilent
        ? { type: 'audio-health', ok: false, reason: reason || 'peak-zero', since: _audioBridgeSilentSince }
        : { type: 'audio-health', ok: true };
      remoteServer.sendToClient(payload);
    }
    // Refresh status so audioOk reflects the new state immediately.
    broadcastRemoteRadioStatus();
  });
}

// The audio window was closed: the next one starts with no old answer.
function reset() {
  _audioBridgeSilent = false;
  _audioBridgeSilentSince = 0;
}

return { register, reset, isSilent: () => _audioBridgeSilent };
};
