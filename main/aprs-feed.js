// The APRS-IS feed behind the APRS window's map and list (receive only), its on/off switch and its range.
// It runs while the window is open, or for an ECHOCAT device that watches it. Nothing is sent but the login; nothing keys the radio.
module.exports = function startAprsFeed({
  ipcMain, app, settingsOwner, saveSettings, aprsHomePosition, aprsEcho, aprsWinSend, aprsLog, devServer, onLine, onPacket,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });
let aprsFeed = null;            // lib/aprs-is-feed.js, alive only while that window is open
let aprsBatch = null;           // parsed packets, handed to the window every 500 ms

// Home: the best known position (aprsHomePosition: picked point, GPS fix, grid centre), never the ambiguous beacon.
function aprsHome() {
  const p = aprsHomePosition();
  return p ? { lat: p.lat, lon: p.lon, kind: p.kind, grid: String(settings.grid || '').toUpperCase(), call: settings.myCallsign || '' } : null;
}
function aprsStopFeed() {
  if (aprsBatch) { aprsBatch.stop(); aprsBatch = null; }
  if (aprsFeed) { aprsFeed.removeAllListeners('line'); aprsFeed.stop(); aprsFeed = null; }
}
function aprsStartFeed() {
  aprsStopFeed();
  const home = aprsHome();
  if (!home) { aprsWinSend('aprs-status', { state: 'no-grid' }); return; }
  const Feed = require('../lib/aprs-is-feed');
  const AprsParser = require('../lib/aprs-parser');
  const dev = devServer || {}; // dev builds only: a local fake APRS-IS server
  aprsFeed = new Feed.AprsIsFeed({ call: settings.myCallsign, version: app.getVersion(), lat: home.lat, lon: home.lon, km: settings.aprsRangeKm, follow: aprsEcho.followCalls(), watch: aprsEcho.watchCalls(), area: aprsEcho.feedArea(), host: dev.host, port: dev.port });
  aprsBatch = Feed.createBatcher((packets) => aprsWinSend('aprs-packets', packets), 500);
  aprsFeed.on('line', (line) => {
    onLine(line);
    const p = AprsParser.parse(line);
    if (p && aprsBatch) aprsBatch.push(p);
    if (p) onPacket(p);
  });
  aprsFeed.on('status', (st) => aprsWinSend('aprs-status', st));
  aprsFeed.on('error', () => { /* shown as the window's status mark; reconnects on its own */ });
  aprsFeed.start();
}

// Called by main.js at start, where these handlers have always been registered. Gives back what an ECHOCAT device runs the feed with.
function register() {
  // The APRS-IS card's switch: off stops the window's feed (an ECHOCAT device
  // watching the feed keeps it running for itself); on connects again.
  ipcMain.on('aprs-feed-set', (_e, on) => {
    settings.aprsFeedOn = !!on; // #1162: remembered per profile
    saveSettings(settings);
    if (on) { aprsStartFeed(); return; }
    aprsEcho.heardStop(); // switched off by the operator: the heard-you watch ends too
    if (aprsEcho.keepsFeed()) { aprsLog('APRS-IS stays connected: an ECHOCAT device is watching it'); return; }
    aprsStopFeed();
    aprsWinSend('aprs-status', { state: 'stopped' });
  });
  ipcMain.on('aprs-set-range', (_e, km) => {
    const Feed = require('../lib/aprs-is-feed');
    settings.aprsRangeKm = Feed.clampRangeKm(km);
    saveSettings(settings);
    if (aprsFeed) aprsFeed.setRange(null, null, settings.aprsRangeKm);
  });
  return {
    start: () => aprsStartFeed(),
    stop: () => aprsStopFeed(),
    setRange: (km) => { if (aprsFeed) aprsFeed.setRange(null, null, require('../lib/aprs-is-feed').clampRangeKm(km)); },
    setFollow: (calls) => { if (aprsFeed) aprsFeed.setFollow(calls); },
    setWatch: (calls) => { if (aprsFeed) aprsFeed.setWatch(calls); },
    setArea: (area) => { if (aprsFeed) aprsFeed.setArea(area); },
  };
}

/** A packet heard on the radio joins the feed's next batch; false when no feed is running. */
function push(p) {
  if (!aprsBatch) return false;
  aprsBatch.push(p);
  return true;
}

return { register, start: aprsStartFeed, stop: aprsStopFeed, home: aprsHome, push, running: () => !!aprsFeed };
};
