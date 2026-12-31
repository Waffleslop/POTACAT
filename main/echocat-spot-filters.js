// ECHOCAT messages about which spots a device sees: its band and mode filters, hidden and skipped spots, mute rules.
// Each handler is attached to every new server through onRemoteServer (main.js).
const SpotBandFilter = require('../lib/spot-band-filter');
const SpotHides = require('../lib/spot-hides'); // hidden spots, one list for every surface (K8IKO)
const { normalizeMuteRules } = require('../lib/spot-mute-rules'); // per-band region mutes (N7BBQ)

/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatSpotFilters({
  onRemoteServer, getSettings, saveSettings, getWin, activeRigBands, changeSpotHides, changeSpotSkips,
}) {
onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  remoteServer.on('set-echo-filters', (filters) => {
    const settings = getSettings();
    if (!filters) return;
    // The client's ticked bands become the operator's off list, read against
    // this rig, so a rig switch can re-tick them (#291, lib/spot-band-filter.js).
    settings.echoFilters = SpotBandFilter.fromClient(filters, settings.echoFilters, activeRigBands());
    saveSettings(settings);
  });

  // Per-band region mutes edited from a client (mobile parity for the
  // desktop right-click flow). Sanitized, persisted, and echoed back inside
  // echo-filters so every surface converges on the accepted set.
  remoteServer.on('hide-spot', ({ call, key, expiresAt }) => {
    changeSpotHides((h) => SpotHides.applyHide(h, call, key, expiresAt === undefined ? null : expiresAt));
  });
  remoteServer.on('unhide-spot', ({ call, key }) => {
    changeSpotHides((h) => SpotHides.applyUnhide(h, call, key));
  });
  remoteServer.on('skip-spot', ({ call, frequency, skipped }) => changeSpotSkips(call, frequency, skipped));

  remoteServer.on('set-spot-mute-rules', (rules) => {
    const settings = getSettings();
    const win = getWin();
    settings.spotMuteRules = normalizeMuteRules(rules);
    saveSettings(settings);
    // Desktop table/map/scan pick up a client-originated change live.
    if (win && !win.isDestroyed()) win.webContents.send('spot-mute-rules', settings.spotMuteRules);
    remoteServer.sendFiltersToClient({
      ...(settings.echoFilters || {}),
      muteRules: settings.spotMuteRules,
    });
  });
});

return {};
};
