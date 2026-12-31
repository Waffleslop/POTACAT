// ECHOCAT messages about this PC's audio that do not reach the transmit side: the list of audio devices and the receive level.
// Choosing a device, the transmit equaliser and the transmit drive stay in connectRemote() in main.js.
// Each handler is attached to every new server through onRemoteServer (main.js).
/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatAudio({
  onRemoteServer, ipcMain, getSettings, getWin, sendCatLog, currentRxLevel,
}) {
onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  // Audio device enumeration and selection from ECHOCAT
  remoteServer.on('get-audio-devices', async () => {
    const win = getWin();
    try {
      const devices = await win.webContents.executeJavaScript(`
        navigator.mediaDevices.enumerateDevices().then(d =>
          d.filter(x => x.kind === 'audioinput' || x.kind === 'audiooutput')
           .map(x => ({ deviceId: x.deviceId, label: x.label || x.deviceId.slice(0, 20), kind: x.kind }))
        )
      `);
      const settings = getSettings(); // read here, after the wait
      const current = {
        input: settings.remoteAudioInput || '',
        output: settings.remoteAudioOutput || '',
      };
      remoteServer.sendToClient({ type: 'audio-devices', devices, current });
    } catch (err) {
      console.error('[Echo CAT] Failed to enumerate audio devices:', err.message);
    }
  });

  // The receive level, same shape: one choke point, guests snapped back.
  remoteServer.on('set-rx-level', ({ value }) => {
    ipcMain.emit('rx-level-set', null, value);
  });

  remoteServer.on('rx-level-refused', () => {
    sendCatLog('[Audio] Receive level change refused — a guest without a verified callsign cannot change it.');
    try { remoteServer.broadcastRxLevelState(currentRxLevel()); } catch { /* ignore */ }
  });
});

return {};
};
