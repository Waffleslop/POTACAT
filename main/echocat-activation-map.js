// ECHOCAT message that asks where the contacts of an activation are, for the recap map on a device.
// It reads the log and never writes it.
// The handler is attached to every new server through onRemoteServer (main.js).
const path = require('path');
const { gridToLatLon } = require('../lib/grid');
const ActivationMapData = require('../lib/activation-map-data');
const { parseAllRawQsos } = require('../lib/adif');
const { getPark: getParkDb } = require('../lib/pota-parks-db');

/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatActivationMap({
  onRemoteServer, app, getSettings, getParksMap, getCtyDb, resolveCallsign, getCallAreaCoords, sendCatLog,
}) {
onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  remoteServer.on('get-activation-map-data', ({ parkRef, date, contacts }) => {
    const settings = getSettings();
    const parksMap = getParksMap();
    const ctyDb = getCtyDb();
    try {
      // Look up park coordinates
      let park = null;
      let parkLocationDesc = '';
      if (parkRef) {
        const p = getParkDb(parksMap, parkRef);
        if (p) park = { ref: parkRef, name: p.name || '', lat: parseFloat(p.latitude) || null, lon: parseFloat(p.longitude) || null };
        if (p) parkLocationDesc = p.locationDesc || '';
      }
      // What the LOG holds for each contact (state, grid, band — NA4DQ
      // 2026-10-24: a recap read off the phone's thin copies said "0 States").
      // Taken only from saved records, never from the call area.
      let fromLog = new Map();
      try {
        const logPath = settings.adifLogPath || path.join(app.getPath('userData'), 'potacat_qso_log.adi');
        fromLog = ActivationMapData.logDetailsFor(parseAllRawQsos(logPath), (contacts || []).map((c) => c && c.callsign), parkRef);
      } catch (err) { sendCatLog('[Echo CAT] Activation recap: log not read (' + err.message + ') — call-area placement only'); }
      const resolvedContacts = [];
      for (const c of (contacts || [])) {
        let loc = null;
        const logged = fromLog.get(String((c && c.callsign) || '').toUpperCase()) || {};
        // A logged grid square places the contact precisely; else the call area.
        const grid = logged.gridsquare || c.gridsquare || '';
        if (grid) {
          const ll = gridToLatLon(grid);
          if (ll && Number.isFinite(ll.lat) && Number.isFinite(ll.lon)) loc = { lat: ll.lat, lon: ll.lon, name: logged.country || '', source: 'grid' };
        }
        // Resolve via cty.dat
        if (!loc && ctyDb && c.callsign) {
          const entity = resolveCallsign(c.callsign, ctyDb);
          if (entity && entity.lat != null && entity.lon != null) {
            const area = getCallAreaCoords(c.callsign, entity.name);
            if (area) {
              loc = { lat: area.lat, lon: area.lon, name: entity.name };
            } else {
              loc = { lat: entity.lat, lon: entity.lon, name: entity.name };
            }
          }
        }
        resolvedContacts.push({
          callsign: c.callsign || '',
          freq: c.freq || logged.freq || '',
          mode: c.mode || '',
          lat: loc ? loc.lat : null,
          lon: loc ? loc.lon : null,
          entityName: loc ? loc.name : '',
          // From the saved record only (absent when the log has none):
          ...(logged.state ? { state: logged.state } : {}),
          ...(logged.gridsquare ? { gridsquare: logged.gridsquare } : {}),
          ...(logged.band ? { band: logged.band } : {}),
          ...(logged.county ? { county: logged.county } : {}),
          // 'grid' = placed from a logged/sent grid square, 'call-area' = cty.dat guess
          placedBy: loc ? (loc.source === 'grid' ? 'grid' : 'call-area') : '',
        });
      }
      // The recap's States / Countries tile, by the share image's rule (#1220).
      const places = ActivationMapData.placesTile({
        locationDesc: parkLocationDesc, parkRefs: parkRef ? [parkRef] : [],
        contacts: resolvedContacts.map((c) => {
          const e = ctyDb && c.callsign ? resolveCallsign(c.callsign, ctyDb) : null;
          return { state: c.state, country: (e && e.name) || c.entityName };
        }),
      });
      remoteServer.sendActivationMapData({ parkRef, park, resolvedContacts, places });
    } catch (err) {
      console.error('[Echo CAT] Activation map data error:', err.message);
      remoteServer.sendActivationMapData({ parkRef, park: null, resolvedContacts: [] });
    }
  });
});

return {};
};
