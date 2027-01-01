// The Directory: HF nets, shortwave broadcasts, landmarks, the channel chart and
// the operator's favourites. Moved out of main.js as it was (no 'use strict':
// main.js has none). Started once by main.js, which calls share() when it assigns
// one of the variables below; main.js reads the lists with currentDirectory().
const fs = require('fs');
const path = require('path');
const { fetchNets: fetchDirectoryNets, fetchSwl: fetchDirectorySwl } = require('../lib/directory');
const LandmarksLib = require('../lib/landmarks');
const Channels = require('../lib/channels');
const Favorites = require('../lib/favorites');

module.exports = function startDirectory({
  windows, serverOwner, app, sendCatLog, saveSettings, landmarksFeed, CHANNELS_CATALOG,
}) {
let win = null;
let settings = null;
let remoteServer = null;
windows.watch('main', (w) => { win = w; });
serverOwner.watch((rs) => { remoteServer = rs; });
function share(now) { ({ settings } = now); }

let directoryNets = [];               // HF nets from community Google Sheet
let directorySwl = [];                // SWL broadcasts from community Google Sheet
const DIRECTORY_CACHE_PATH = path.join(app.getPath('userData'), 'directory-cache.json');

// --- Directory (HF Nets & SWL Broadcasts from Google Sheet) ---

function loadDirectoryCache() {
  try {
    return JSON.parse(fs.readFileSync(DIRECTORY_CACHE_PATH, 'utf-8'));
  } catch { /* fall through */ }
  return { nets: [], swl: [], timestamp: 0 };
}

function saveDirectoryCache(data) {
  try { fs.writeFileSync(DIRECTORY_CACHE_PATH, JSON.stringify(data)); } catch { /* ignore */ }
}

async function fetchDirectory() {
  const results = await Promise.allSettled([fetchDirectoryNets(), fetchDirectorySwl(), landmarksFeed.refresh()]);
  if (results[0].status === 'fulfilled') directoryNets = results[0].value;
  if (results[1].status === 'fulfilled') directorySwl = results[1].value;
  saveDirectoryCache({ nets: directoryNets, swl: directorySwl, timestamp: Date.now() });
  pushDirectoryToRenderer();
}

/** The operator's channel chart, reconciled with the starter catalog (persisted when that changed it). */
function channelsSaved() {
  const s = Channels.reconcile(settings.channels, CHANNELS_CATALOG);
  if (JSON.stringify(s) !== JSON.stringify(settings.channels)) { settings.channels = s; saveSettings(settings); }
  return s;
}
/** The Channels part of every directory push (window and ECHOCAT alike). */
function channelsPayload() {
  return { channels: channelsSaved().list };
}

// ── Favourites (#329, lib/favorites.js) ──────────────────────────────────
// The Landmarks and Channels this operator starred. Per operator (not a
// GLOBAL_KEY). Main owns the list: a star from any window or from ECHOCAT
// lands here, is saved, and goes back out to every surface at once.
function favoritesPayload() {
  return { landmarkFavorites: Favorites.normalize(settings.landmarkFavorites), channelFavorites: Favorites.normalize(settings.channelFavorites) };
}
/** Ids plus the starred entries that exist, for the VFO menu and the band scope. */
function favoritesState() {
  let landmarks = [];
  try { landmarks = landmarksFeed.catalog().landmarks || []; } catch { /* no catalog yet */ }
  const ids = favoritesPayload();
  // A channel tunes in the mode a radio or SDR demodulates (NFM, DV and the like tune FM: Channels.tuneMode).
  const items = Favorites.resolve({ landmarks, channels: channelsSaved().list, landmarkIds: ids.landmarkFavorites, channelIds: ids.channelFavorites })
    .map((f) => (f.kind === 'channel' ? { ...f, mode: Channels.tuneMode(f.mode) } : f));
  return { ...ids, items };
}
function favoritesBroadcast() {
  const st = favoritesState();
  for (const wc of require('electron').webContents.getAllWebContents()) { try { wc.send('favorites', st); } catch { /* closing */ } }
  pushDirectoryToRenderer();
}
/** Star or unstar one Landmark or Channel; origin is for the log. */
function favoriteSet(kind, id, on, origin) {
  const key = Favorites.keyFor(kind);
  if (!key) return favoritesState();
  const before = Favorites.normalize(settings[key]);
  const next = Favorites.toggle(before, String(id || ''), on);
  if (JSON.stringify(next) === JSON.stringify(before)) return favoritesState();
  settings[key] = next;
  saveSettings(settings);
  sendCatLog(`[Favorites] ${Favorites.isFavorite(next, String(id)) ? 'starred' : 'unstarred'} ${kind} ${id}${origin ? ' (' + origin + ')' : ''}`);
  favoritesBroadcast();
  return favoritesState();
}

/** The Landmarks part of every directory push (window and ECHOCAT alike). */
function landmarksPayload() {
  const c = landmarksFeed.catalog();
  return { landmarks: c.landmarks, landmarkCategories: c.categories, ncdxf: LandmarksLib.NCDXF };
}

// Map settings.netReminders into the NetEntry shape the mobile Dir tab
// expects. Mirrors the local render path in renderer/app.js:10578-10587
// — but with empty notes because mobile flags user-defined entries
// through the new NetEntry.isUser field rather than via the notes text.
// See docs/desktop-handoffs/sync-user-defined-nets.md for the contract.
function buildUserNetsForBroadcast() {
  const reminders = Array.isArray(settings.netReminders) ? settings.netReminders : [];
  return reminders
    .filter((nr) => nr && nr.enabled !== false)
    .map((nr) => {
      const sched = nr.schedule || {};
      let days;
      if (sched.type === 'daily') {
        days = 'Daily';
      } else if (sched.type === 'weekly') {
        const dayNames = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
        days = (sched.days || []).map((d) => dayNames[d]).filter(Boolean).join(',');
      } else {
        days = 'Custom';
      }
      return {
        name:         nr.name || '',
        frequency:    nr.frequency,
        mode:         nr.mode || 'SSB',
        days,
        startTimeUtc: nr.startTime || '',
        duration:     nr.duration || 60,
        region:       '',
        notes:        '',
      };
    });
}

function pushDirectoryToRenderer() {
  if (win && !win.isDestroyed()) {
    win.webContents.send('directory-data', { nets: directoryNets, swl: directorySwl, ...landmarksPayload(), ...channelsPayload(), ...favoritesPayload() });
  }
  // Also to ECHOCAT (always: the directory has no off switch). Not gated on
  // the server LISTENING: broadcastDirectory also stores the snapshot that every
  // connecting device is hydrated with, and a server still binding missed it.
  if (remoteServer) {
    remoteServer.broadcastDirectory({
      nets: directoryNets,
      swl: directorySwl,
      userNets: buildUserNetsForBroadcast(),
      ...landmarksPayload(),
      // Every push carries the chart: this snapshot replaces the one the
      // server start stored, and without it a directory refresh or a Channels
      // edit left ECHOCAT with an empty Channels tab (#329).
      ...channelsPayload(),
      ...favoritesPayload(),
    });
  }
}

/** The lists as they are now. */
function currentDirectory() { return { nets: directoryNets, swl: directorySwl }; }
/** The saved copy, shown until the first fetch answers (called once at launch). */
function seedDirectory(dirCache) {
      directoryNets = dirCache.nets || [];
      directorySwl = dirCache.swl || [];
}

return {
  loadDirectoryCache, fetchDirectory, pushDirectoryToRenderer, buildUserNetsForBroadcast, landmarksPayload,
  channelsPayload, channelsSaved, favoritesPayload, favoritesState, favoritesBroadcast, favoriteSet,
  currentDirectory, seedDirectory, share,
};
};
