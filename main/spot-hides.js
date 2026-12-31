// Hidden and skipped spots: the one list that the desktop window, ECHOCAT Web and the mobile app all show.
const SpotHides = require('../lib/spot-hides');

module.exports = function startSpotHides({
  windows, serverOwner, settingsOwner, saveSettings,
}) {
let win = null;
let settings = null;
let remoteServer = null;
windows.watch('main', (w) => { win = w; });
serverOwner.watch((rs) => { remoteServer = rs; });
settingsOwner.watch((s) => { settings = s; });

// --- Hidden spots: ONE list, here (K8IKO 2026-10-01) ---
// The desktop window, ECHOCAT Web and the mobile app all render this list and
// change it only through changeSpotHides(). null = forever (lib/spot-hides.js).
function spotHidesNow() {
  const r = SpotHides.pruneHides(SpotHides.normalizeHides(settings.spotHides), Date.now());
  if (r.changed) { settings.spotHides = r.hides; saveSettings(settings); }
  return r.hides;
}
// Skips sync too, but only as a "not now": memory only, gone at 0000Z and on
// restart (the app's contract; Casey agreed 2026-10-01).
let spotSkips = [];
let spotSkipsDay = '';
function spotSkipsNow() {
  const day = new Date().toISOString().slice(0, 10);
  if (day !== spotSkipsDay) { spotSkipsDay = day; spotSkips = []; }
  return spotSkips;
}
function publishSpotHides() {
  const hides = spotHidesNow();
  const skips = spotSkipsNow();
  if (win && !win.isDestroyed()) win.webContents.send('spot-hides', { hides, skips });
  if (remoteServer) remoteServer.sendSpotHides(hides, skips);
}
function changeSpotSkips(call, frequency, skipped) {
  const r = SpotHides.applySkip(spotSkipsNow(), call, frequency, !!skipped);
  if (r.changed) spotSkips = r.skips;
  publishSpotHides();
}
// At 0000Z the skips go everywhere at once, not at the next click.
setInterval(() => {
  const had = spotSkips.length;
  spotSkipsNow();
  if (had && !spotSkips.length) publishSpotHides();
}, 60000);
// Every op answers with a push, changed or not: the surface that asked
// settles on the echo (and a refused or no-op request snaps back).
function changeSpotHides(op) {
  const r = op(spotHidesNow());
  if (r.changed) { settings.spotHides = r.hides; saveSettings(settings); }
  publishSpotHides();
}

return {
  spotHidesNow, spotSkipsNow, changeSpotSkips, changeSpotHides,
};
};
