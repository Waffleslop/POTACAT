// ECHOCAT messages that connect and tune the SDR receiver (KiwiSDR and the others) from a device.
// kiwi-disconnect is attached in connectRemote() in main.js and goes to sdr-connect.js, which holds the receiver.
// Each handler is attached to every new server through onRemoteServer (main.js).
const { stripSdrUserinfo, sdrUserinfo } = require('../lib/settings-secrets');

/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatKiwi({
  onRemoteServer, getSettings, sendCatLog, getKiwiClient, isKiwiActive, dialMode,
}) {
onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  remoteServer.on('kiwi-connect', (msg) => {
    const settings = getSettings();
    // Fallback chain ends at the full list's first entry — belt-and-braces
    // for any pre-reconcile settings.json where the phone-synced kiwiSdrList
    // exists but the legacy slot keys were never mirrored.
    const listFirst = (Array.isArray(settings.kiwiSdrList) && settings.kiwiSdrList[0]
      && settings.kiwiSdrList[0].host) || '';
    const raw = msg.host || settings.kiwiSdrHost1 || settings.kiwiSdrHost || listFirst;
    const clean = raw.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    // An inline station password ("pw@host" or "user:pw@host") is split off
    // before the host:port split, and never written to the log.
    const inlinePw = sdrUserinfo(clean);
    const hostPort = stripSdrUserinfo(clean);
    sendCatLog(`[WebSDR] ECHOCAT connect: "${hostPort}"`);
    const parts = hostPort.split(':');
    if (parts[0]) {
      require('electron').ipcMain.emit('kiwi-connect', { sender: { send: () => {} } }, { host: parts[0], port: parseInt(parts[1], 10) || 8073, password: msg.password || inlinePw || undefined });
    }
  });

  // QSY the SDR receiver mid-session. (Gap 20b.)
  remoteServer.on('kiwi-tune', ({ freqKhz, mode }) => {
    const kiwiClient = getKiwiClient();
    const kiwiActive = isKiwiActive();
    const _currentMode = dialMode();
    if (!kiwiClient || !kiwiActive) return;
    const fKhz = parseFloat(freqKhz);
    if (!isFinite(fKhz) || fKhz <= 0) return;
    const m = (mode || _currentMode || 'usb').toLowerCase()
      .replace('digu', 'usb').replace('digl', 'lsb')
      .replace('pktusb', 'usb').replace('pktlsb', 'lsb');
    kiwiClient.tune(fKhz, m);
    sendCatLog(`[WebSDR] ECHOCAT QSY: ${fKhz} kHz ${m.toUpperCase()}`);
  });
});

return {};
};
