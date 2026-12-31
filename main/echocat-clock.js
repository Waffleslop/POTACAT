// ECHOCAT message that sets the station clock from a device that measured it.
// The handler is attached to every new server through onRemoteServer (main.js).
const StationClock = require('../lib/station-clock'); // FT8/FT4/FT2/WSPR/JTTY slot clock, correctable from an ECHOCAT device

/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatClock({
  onRemoteServer, stationClockNtpRawLevel, stationClockApply, sendCatLog,
}) {
onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  // A device's measurement of the shack clock. The reply goes to the asker,
  // synchronously, while its message is being handled.
  remoteServer.on('clock-apply', (m) => {
    /** @type {{ ok: boolean, aheadMs?: number, error?: string }} */
    const d = StationClock.decideClockApply(m, { guest: m.guest, ntpLevel: stationClockNtpRawLevel() });
    if (!d.ok) {
      const message = StationClock.describeApplyError(d.error);
      sendCatLog(`[Clock] Time from ${m.device || 'an ECHOCAT device'} not used: ${message}`);
      remoteServer.sendToAsker({ type: 'clock-apply-result', ok: false, error: d.error, message, correctionMs: StationClock.aheadMs() });
      return;
    }
    stationClockApply(d.aheadMs, { source: 'device', device: m.device || 'an ECHOCAT device', rttMs: Math.round(Number(m.rttMs)), samples: Number(m.samples) || 0 });
    remoteServer.sendToAsker({ type: 'clock-apply-result', ok: true, correctionMs: StationClock.aheadMs() });
  });
});

return {};
};
