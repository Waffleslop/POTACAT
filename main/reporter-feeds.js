// PSK Reporter (FreeDV spots and the Propagation map) and the FreeDV Reporter feed.
const { PskrClient } = require('../lib/pskreporter');
const { FreedvReporterClient } = require('../lib/freedv-reporter');
const FreedvSpotMerge = require('../lib/freedv-spot-merge');
const { freqToBand } = require('../lib/bands');
const { gridToLatLon, haversineDistanceMiles, bearing } = require('../lib/grid');
const { parseWatchlist, watchlistMatch } = require('../lib/watchlist-rules');

module.exports = function startReporterFeeds({
  windows, ctyOwner, serverOwner, settingsOwner, resolveCallsign, notifyWatchlistSpot, panadapterWantsSource, onAirCall, sendMergedSpots,
  sendPropStatus, sendCatLog,
}) {
let win = null;
let settings = null;
let ctyDb = null;
let remoteServer = null;
let propPopoutWin = null;
ctyOwner.watch((db) => { ctyDb = db; });
windows.watch('main', (w) => { win = w; });
windows.watch('prop', (w) => { propPopoutWin = w; });
serverOwner.watch((rs) => { remoteServer = rs; });
settingsOwner.watch((s) => { settings = s; });

let freedvReporter = null; // FreeDV Reporter (qso.freedv.org) client
let freedvReporterSpots = []; // accumulates FreeDV spots
let freedvReporterFlushTimer = null;
let pskr = null;
let pskrSpots = [];       // streaming PSKReporter FreeDV spots (FIFO, max 500)
let pskrFlushTimer = null; // throttle timer for PSKReporter -> renderer updates
let pskrMap = null;            // PskrClient for dedicated PSKReporter Map view
let pskrMapSpots = [];         // receiver spots for PSKReporter Map (FIFO, max 500)
let pskrMapFlushTimer = null;  // throttle timer for PSKReporter Map -> renderer

// --- PSKReporter FreeDV integration ---
function sendPskrStatus(s) {
  if (win && !win.isDestroyed()) win.webContents.send('pskr-status', s);
}

function connectPskr() {
  if (pskr) {
    pskr.disconnect();
    pskr.removeAllListeners();
    pskr = null;
  }
  pskrSpots = [];

  const wantPskr = settings.enablePskr === true || settings.enableFreedv === true ||
    panadapterWantsSource('pskr');
  if (!wantPskr) {
    sendPskrStatus({ connected: false });
    return;
  }

  pskr = new PskrClient();
  const myPos = gridToLatLon(settings.grid);
  const myEntity = (ctyDb && settings.myCallsign) ? resolveCallsign(settings.myCallsign, ctyDb) : null;

  pskr.on('spot', (raw) => {
    const spot = {
      source: 'pskr',
      callsign: raw.callsign,
      frequency: raw.frequency,
      freqMHz: raw.freqMHz,
      mode: raw.mode,
      reference: '',
      parkName: `heard by ${raw.spotter}${raw.snr != null ? ` (${raw.snr} dB)` : ''}`,
      locationDesc: '',
      distance: null,
      lat: null,
      lon: null,
      band: raw.band,
      spotTime: raw.spotTime,
    };

    // Resolve DXCC entity for location + approximate coordinates
    if (ctyDb) {
      const entity = resolveCallsign(raw.callsign, ctyDb);
      if (entity) {
        spot.locationDesc = entity.name;
        spot.continent = entity.continent || '';
        if (entity.lat != null && entity.lon != null) {
          spot.lat = entity.lat;
          spot.lon = entity.lon;
          if (myPos && entity !== myEntity) {
            spot.distance = Math.round(haversineDistanceMiles(myPos.lat, myPos.lon, entity.lat, entity.lon));
            spot.bearing = Math.round(bearing(myPos.lat, myPos.lon, entity.lat, entity.lon));
          }
        }
      }
    }

    // Watchlist notification
    const pskrWatchRules = parseWatchlist(settings.watchlist);
    if (watchlistMatch(pskrWatchRules, raw.callsign, spot.band, raw.mode)) {
      notifyWatchlistSpot({
        callsign: raw.callsign,
        frequency: raw.frequency,
        mode: raw.mode,
        source: 'pskr',
        reference: '',
        locationDesc: spot.locationDesc,
      });
    }

    // Dedupe: keep latest per callsign+band
    const idx = pskrSpots.findIndex(s => s.callsign === spot.callsign && s.band === spot.band);
    if (idx !== -1) pskrSpots.splice(idx, 1);
    pskrSpots.push(spot);
    if (pskrSpots.length > 500) {
      pskrSpots = pskrSpots.slice(-500);
    }

    // Throttle: flush to renderer at most once every 2s
    if (!pskrFlushTimer) {
      pskrFlushTimer = setTimeout(() => {
        pskrFlushTimer = null;
        sendMergedSpots();
      }, 2000);
    }
  });

  pskr.on('status', (s) => {
    sendPskrStatus({ ...s, spotCount: pskrSpots.length, nextPollAt: pskr.nextPollAt });
    // Flush spots immediately on connect (don't wait for 2s throttle)
    if (s.connected && pskrSpots.length > 0) {
      if (pskrFlushTimer) { clearTimeout(pskrFlushTimer); pskrFlushTimer = null; }
      sendMergedSpots();
    }
  });

  pskr.on('pollDone', () => {
    // Lightweight update — sends nextPollAt + spotCount without triggering the toast
    sendPskrStatus({ connected: pskr.connected, nextPollAt: pskr.nextPollAt, spotCount: pskrSpots.length, pollUpdate: true });
  });

  pskr.on('log', (msg) => {
    sendCatLog(`[FreeDV] ${msg}`);
  });

  pskr.on('error', (msg) => {
    console.error(msg);
    sendCatLog(`[FreeDV] ${msg}`);
    sendPskrStatus({ connected: false, error: msg });
  });

  pskr.connect();
}

function disconnectPskr() {
  if (pskrFlushTimer) {
    clearTimeout(pskrFlushTimer);
    pskrFlushTimer = null;
  }
  if (pskr) {
    pskr.disconnect();
    pskr.removeAllListeners();
    pskr = null;
  }
  pskrSpots = [];
  sendPskrStatus({ connected: false });
}

// --- FreeDV Reporter (qso.freedv.org) ---

function connectFreedvReporter() {
  disconnectFreedvReporter();
  if (!settings.enableFreedv) return;

  freedvReporter = new FreedvReporterClient();
  const myPos = gridToLatLon(settings.grid);

  freedvReporter.on('connected', () => {
    sendCatLog('[FreeDV Reporter] Connected to qso.freedv.org');
  });
  freedvReporter.on('disconnected', () => {
    sendCatLog('[FreeDV Reporter] Disconnected');
  });
  freedvReporter.on('error', (err) => {
    sendCatLog(`[FreeDV Reporter] Error: ${err.message}`);
  });

  // A station that leaves FreeDV Reporter leaves the list (#742).
  freedvReporter.on('remove', (ev) => {
    if (!ev || !ev.callsign) return;
    const before = freedvReporterSpots.length;
    freedvReporterSpots = FreedvSpotMerge.dropFreedvStation(freedvReporterSpots, ev.callsign);
    if (freedvReporterSpots.length !== before && !freedvReporterFlushTimer) {
      freedvReporterFlushTimer = setTimeout(() => {
        freedvReporterFlushTimer = null;
        sendMergedSpots();
      }, 2000);
    }
  });

  freedvReporter.on('spot', (raw) => {
    if (!raw.callsign || !raw.frequency) return;
    const freqHz = typeof raw.frequency === 'number' ? raw.frequency : parseInt(raw.frequency, 10);
    if (!freqHz || freqHz < 100000) return;
    const freqKhz = freqHz / 1000;
    const freqMHz = freqHz / 1000000;

    // Resolve mode string for display
    let mode = 'FREEDV';
    if (raw.mode && raw.mode !== 'FREEDV') mode = 'FREEDV-' + raw.mode;

    let distance = null;
    let spotBearing = null;
    if (myPos && raw.grid && raw.grid.length >= 4) {
      const pos = gridToLatLon(raw.grid);
      if (pos) {
        distance = Math.round(haversineDistanceMiles(myPos.lat, myPos.lon, pos.lat, pos.lon));
        spotBearing = Math.round(bearing(myPos.lat, myPos.lon, pos.lat, pos.lon));
      }
    }

    const spot = {
      source: 'freedv',
      callsign: raw.callsign,
      frequency: String(freqKhz),
      freqMHz,
      mode,
      reference: '',
      parkName: '',
      locationDesc: raw.grid || '',
      distance,
      bearing: spotBearing,
      lat: null,
      lon: null,
      band: freqToBand(freqMHz),
      spotTime: new Date().toISOString(),
      continent: '',
      snr: raw.snr,
      transmitting: raw.transmitting,
    };

    // Dedup by callsign (keep latest)
    freedvReporterSpots = freedvReporterSpots.filter(s => s.callsign !== spot.callsign);
    freedvReporterSpots.push(spot);
    // Cap at 200
    if (freedvReporterSpots.length > 200) freedvReporterSpots = freedvReporterSpots.slice(-200);

    // Throttle flush to renderer (every 2s)
    if (!freedvReporterFlushTimer) {
      freedvReporterFlushTimer = setTimeout(() => {
        freedvReporterFlushTimer = null;
        sendMergedSpots();
      }, 2000);
    }
  });

  sendCatLog('[FreeDV Reporter] Connecting to qso.freedv.org...');
  freedvReporter.connect();
}

function disconnectFreedvReporter() {
  if (freedvReporterFlushTimer) {
    clearTimeout(freedvReporterFlushTimer);
    freedvReporterFlushTimer = null;
  }
  if (freedvReporter) {
    freedvReporter.disconnect();
    freedvReporter.removeAllListeners();
    freedvReporter = null;
  }
  freedvReporterSpots = [];
}

// --- PSKReporter Map view ---
// Poll outcome carried on every status push, so an empty Propagation table
// can say "checked at 00:32z, nobody heard you" vs "HTTP 526 since 00:32z"
// (lib/prop-empty-state.js).
function pskrMapPollState() {
  if (!pskrMap) return {};
  return {
    lastOkAt: pskrMap.lastOkAt || null,
    lastError: pskrMap.lastError || null,
    lastErrorAt: pskrMap.lastErrorAt || null,
    nextPollAt: pskrMap.nextPollAt || null,
  };
}

function sendPskrMapStatus(s) {
  s = { ...pskrMapPollState(), ...s };
  if (win && !win.isDestroyed()) win.webContents.send('pskr-map-status', s);
  // sendToClient() guards on readyState; mirror broadcastSpots() rather than
  // hasClient() to avoid the silent-drop on auto-auth connections.
  if (remoteServer) {
    remoteServer.sendToClient({ type: 'pskr-map-status', ...s });
  }
  sendPropStatus();
}

function sendPskrMapSpots() {
  if (win && !win.isDestroyed()) win.webContents.send('pskr-map-spots', pskrMapSpots);
  if (propPopoutWin && !propPopoutWin.isDestroyed()) propPopoutWin.webContents.send('pskr-map-spots', pskrMapSpots);
  // Forward to mobile Prop tab. (Gap 15.)
  if (remoteServer) {
    remoteServer.sendToClient({ type: 'pskr-map-spots', spots: pskrMapSpots });
  }
  sendPropStatus();
}

// FT8/FT4 TX started — pull the PSKReporter map early (once, ~90s later)
// instead of leaving the operator staring at an empty map until the next
// 5-minute poll. The client self-guards cadence, so calling this on every
// tx-start is safe. K3SBP 2026-07-18.
function nudgePskrMapAfterTx() {
  if (pskrMap) { try { pskrMap.pollSoon(); } catch {} }
}

function connectPskrMap() {
  if (pskrMap) {
    pskrMap.disconnect();
    pskrMap.removeAllListeners();
    pskrMap = null;
  }
  pskrMapSpots = [];

  // Auto-connect whenever a callsign is configured. See connectRbn() rationale.
  if (!onAirCall()) {
    sendPskrMapStatus({ connected: false });
    return;
  }

  pskrMap = new PskrClient();
  const myPos = gridToLatLon(settings.grid);
  const myCall = onAirCall(); // "where am I heard" — the station's call, the guest's under a lease

  const PSKR_MAP_PER_BAND_CAP = 500; // reports kept per band (24 h max-age prune below)
  pskrMap.on('spot', (raw) => {
    // Only keep spots where WE are the sender
    if (raw.callsign.toUpperCase() !== myCall) return;

    // Resolve receiver location: prefer receiverGrid, fallback to cty.dat
    let lat = null, lon = null, locationDesc = '';
    if (raw.receiverGrid && raw.receiverGrid.length >= 4) {
      const pos = gridToLatLon(raw.receiverGrid);
      if (pos) { lat = pos.lat; lon = pos.lon; }
    }
    if (ctyDb) {
      const entity = resolveCallsign(raw.spotter, ctyDb);
      if (entity) {
        locationDesc = entity.name;
        if (lat == null && entity.lat != null && entity.lon != null) {
          lat = entity.lat;
          lon = entity.lon;
        }
      }
    }

    let distance = null, bear = null;
    if (myPos && lat != null && lon != null) {
      distance = Math.round(haversineDistanceMiles(myPos.lat, myPos.lon, lat, lon));
      bear = Math.round(bearing(myPos.lat, myPos.lon, lat, lon));
    }

    const spot = {
      receiver: raw.spotter,
      callsign: raw.callsign,
      frequency: raw.frequency,
      freqMHz: raw.freqMHz,
      mode: raw.mode,
      band: raw.band,
      snr: raw.snr,
      spotTime: raw.spotTime,
      lat, lon,
      locationDesc,
      distance,
      bearing: bear,
      receiverGrid: raw.receiverGrid || '',
    };

    // Dedupe: keep latest per receiver+band
    const idx = pskrMapSpots.findIndex(s => s.receiver === spot.receiver && s.band === spot.band);
    if (idx !== -1) pskrMapSpots.splice(idx, 1);
    pskrMapSpots.push(spot);
    // Capped PER BAND: one shared cap of 500 let a busy 40m session push
    // every 20m report out, and a poll only reaches back 15 minutes, so they
    // never came back — "40m reports but no 20m for the last day" (K3SBP
    // 2026-10-19, while 104 stations were hearing him on 20m).
    const sameBand = pskrMapSpots.filter((s) => s.band === spot.band);
    if (sameBand.length > PSKR_MAP_PER_BAND_CAP) {
      const drop = new Set(sameBand.slice(0, sameBand.length - PSKR_MAP_PER_BAND_CAP));
      pskrMapSpots = pskrMapSpots.filter((s) => !drop.has(s));
    }

    // Throttle: flush to renderer at most once every 2s
    if (!pskrMapFlushTimer) {
      pskrMapFlushTimer = setTimeout(() => {
        pskrMapFlushTimer = null;
        sendPskrMapSpots();
      }, 2000);
    }
  });

  pskrMap.on('status', (s) => {
    sendPskrMapStatus({ ...s, spotCount: pskrMapSpots.length, nextPollAt: pskrMap.nextPollAt });
    if (s.connected && pskrMapSpots.length > 0) {
      if (pskrMapFlushTimer) { clearTimeout(pskrMapFlushTimer); pskrMapFlushTimer = null; }
      sendPskrMapSpots();
    }
  });

  pskrMap.on('pollDone', () => {
    // A fetched report never left the array: the map carried every receiver
    // since launch, capped only at 500. Drop what no max-age filter would
    // show (24 h) and re-push if anything went, so the pop-out and the
    // mobile Prop tab are not handed a day of history each poll.
    const cutoff = Date.now() - 24 * 3600 * 1000;
    const before = pskrMapSpots.length;
    pskrMapSpots = pskrMapSpots.filter((s) => { const t = Date.parse(s.spotTime); return !(t > 0) || t >= cutoff; });
    if (pskrMapSpots.length !== before) sendPskrMapSpots();
    sendPskrMapStatus({ connected: pskrMap.connected, nextPollAt: pskrMap.nextPollAt, spotCount: pskrMapSpots.length, pollUpdate: true });
  });

  pskrMap.on('log', (msg) => {
    sendCatLog(`[PSKRMap] ${msg}`);
  });

  pskrMap.on('error', (msg) => {
    console.error(msg);
    sendCatLog(`[PSKRMap] ${msg}`);
    // The client schedules its retry right after emitting 'error'; wait a
    // tick so the push carries the retry time.
    setImmediate(() => sendPskrMapStatus({ connected: false, error: msg }));
  });

  pskrMap.connect({ senderCallsign: myCall });
}

function disconnectPskrMap() {
  if (pskrMapFlushTimer) {
    clearTimeout(pskrMapFlushTimer);
    pskrMapFlushTimer = null;
  }
  if (pskrMap) {
    pskrMap.disconnect();
    pskrMap.removeAllListeners();
    pskrMap = null;
  }
  pskrMapSpots = [];
  sendPskrMapStatus({ connected: false });
}

// The lists and clients as they are now, for main.js.
function pskrClient() { return pskr; }
function currentPskrSpots() { return pskrSpots; }
function pskrMapClient() { return pskrMap; }
function currentPskrMapSpots() { return pskrMapSpots; }
function currentFreedvReporterSpots() { return freedvReporterSpots; }
function clearPskrMapSpots() { pskrMapSpots = []; }

return {
  sendPskrStatus, connectPskr, disconnectPskr, connectFreedvReporter, disconnectFreedvReporter, pskrMapPollState, sendPskrMapStatus,
  sendPskrMapSpots, nudgePskrMapAfterTx, connectPskrMap, disconnectPskrMap, clearPskrMapSpots,
  pskrClient, currentPskrSpots, pskrMapClient, currentPskrMapSpots, currentFreedvReporterSpots,
};
};
