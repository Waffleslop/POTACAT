// ECHOCAT messages about parks: search by name, parks near a place, and the county a device chose for a park.
// set-activator-park and activation-tune-answer stay in connectRemote() in main.js.
// Each handler is attached to every new server through onRemoteServer (main.js).
const { searchParks: searchParksDb, nearbyParks: nearbyParksDb } = require('../lib/pota-parks-db');

/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatParks({
  onRemoteServer, getParksArray, setParkCounty, sendCatLog,
}) {
onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  remoteServer.on('set-park-county', ({ ref, state, county }) => {
    const r = setParkCounty(ref, state, county, 'ECHOCAT device');
    if (!r.ok) sendCatLog(`[county] from the device: ${r.error}`);
  });

  remoteServer.on('search-parks', ({ query }) => {
    const parksArray = getParksArray();
    try {
      const results = searchParksDb(parksArray, query);
      remoteServer.sendParkResults(results || []);
    } catch (err) {
      console.error('[Echo CAT] Park search error:', err.message);
      remoteServer.sendParkResults([]);
    }
  });

  // "Parks near me" for the mobile activation-start screen — distance-sorted
  // from the phone's GPS fix (docs/mobile-handoff-activation-start.md)
  remoteServer.on('nearby-parks', ({ lat, lon, limit }) => {
    const parksArray = getParksArray();
    try {
      const results = nearbyParksDb(parksArray, lat, lon, limit || 15);
      remoteServer.sendNearbyParkResults(results || []);
    } catch (err) {
      console.error('[Echo CAT] Nearby parks error:', err.message);
      remoteServer.sendNearbyParkResults([]);
    }
  });
});

return {};
};
