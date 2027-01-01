// Events: the feed and its built-in copy, the boards and their progress, target
// events, announcements and contest history. Moved out of main.js as it was (no
// 'use strict': main.js has none). Started once by main.js, which hands it
// the owners of the variables below; main.js reads the list with
// currentEvents(). scripts/validate-events.js reads BUILTIN_EVENTS from here.
const fs = require('fs');
const path = require('path');
const { parseAllRawQsos } = require('../lib/adif');
const { adifAppMode } = require('../lib/adif-mode');
const { buildContestHistory } = require('../lib/contest-history');
const EventsFeedSource = require('../lib/events-feed-source'); // POTACAT_EVENTS_URL preview feed
const CloudAnnounce = require('../lib/cloud-announcements'); // Cloud's GET /v1/announcements, hourly, same popup
const EventAnnounce = require('../lib/event-announce'); // the feed's `announce` popup (once per install)
const EventChecklistScore = require('../lib/event-checklist-score'); // #1298: bonus stations + award tiers
const EventMeter = require('../lib/event-meter'); // counter events with a target: unique count, wolf meter
const EventRegistry = require('../lib/event-registry'); // unified Events/Contests registry (roadmap #1 Phase A)
const { mergeEvents } = require('../lib/events-merge'); // feed + built-ins the feed does not carry
const {
  boardTouched, qsoDayInScheduleEntry, matchChecklistItem, matchingRegionEntry, unplacedCall, activeScheduleEntry,
  coveringScheduleEntries,
} = require('../lib/event-progress');

module.exports = function startEvents({
  windows, settingsOwner, app, sendCatLog, saveSettings, isRemoteMode, updateRemoteSettings, jtcatEventHuntSync, qsoLogPath,
  contestsCatalog,
}) {
let win = null;
let settings = null;
let jtcatPopoutWin = null;
windows.watch('main', (w) => { win = w; });
settingsOwner.watch((s) => { settings = s; });
windows.watch('jtcat', (w) => { jtcatPopoutWin = w; });

let activeEvents = [];                // events fetched from remote endpoint
const EVENTS_CACHE_PATH = path.join(app.getPath('userData'), 'events-cache.json');

// --- Active Events (remote endpoint) ---
// Built-in event definitions — remote endpoint overrides these.
// Board types: "regions" (state grid), "checklist" (named items), "counter" (QSO count)
const BUILTIN_EVENTS = {
  events: [
    // --- ARRL America 250 WAS (year-long, 50-state tracker) ---
    {
      id: 'america250-2026',
      name: 'ARRL America 250 WAS',
      type: 'was',
      board: 'regions',
      url: 'https://www.arrl.org/america250-was',
      badge: '250',
      badgeColor: '#cf6a00',
      callsignPatterns: ['W1AW/*'],
      schedule: [
        // Jan 2026
        { region: 'NY', regionName: 'New York', start: '2026-01-07T00:00:00Z', end: '2026-01-13T23:59:59Z' },
        { region: 'NE', regionName: 'Nebraska', start: '2026-01-07T00:00:00Z', end: '2026-01-13T23:59:59Z' },
        { region: 'WV', regionName: 'West Virginia', start: '2026-01-14T00:00:00Z', end: '2026-01-20T23:59:59Z' },
        { region: 'LA', regionName: 'Louisiana', start: '2026-01-14T00:00:00Z', end: '2026-01-20T23:59:59Z' },
        { region: 'SC', regionName: 'South Carolina', start: '2026-01-14T00:00:00Z', end: '2026-01-20T23:59:59Z' },
        { region: 'IL', regionName: 'Illinois', start: '2026-01-21T00:00:00Z', end: '2026-01-27T23:59:59Z' },
        { region: 'ME', regionName: 'Maine', start: '2026-01-28T00:00:00Z', end: '2026-02-03T23:59:59Z' },
        // Feb 2026
        { region: 'CA', regionName: 'California', start: '2026-02-04T00:00:00Z', end: '2026-02-10T23:59:59Z' },
        { region: 'MA', regionName: 'Massachusetts', start: '2026-02-11T00:00:00Z', end: '2026-02-17T23:59:59Z' },
        { region: 'MI', regionName: 'Michigan', start: '2026-02-18T00:00:00Z', end: '2026-02-24T23:59:59Z' },
        { region: 'AZ', regionName: 'Arizona', start: '2026-02-25T00:00:00Z', end: '2026-03-03T23:59:59Z' },
        // Mar 2026
        { region: 'AZ', regionName: 'Arizona', start: '2026-03-04T00:00:00Z', end: '2026-03-10T23:59:59Z' },
        { region: 'VA', regionName: 'Virginia', start: '2026-03-11T00:00:00Z', end: '2026-03-17T23:59:59Z' },
        { region: 'HI', regionName: 'Hawaii', start: '2026-03-18T00:00:00Z', end: '2026-03-24T23:59:59Z' },
        { region: 'KY', regionName: 'Kentucky', start: '2026-03-18T00:00:00Z', end: '2026-03-24T23:59:59Z' },
        { region: 'MN', regionName: 'Minnesota', start: '2026-03-18T00:00:00Z', end: '2026-03-24T23:59:59Z' },
        { region: 'ND', regionName: 'North Dakota', start: '2026-03-25T00:00:00Z', end: '2026-03-31T23:59:59Z' },
        { region: 'OK', regionName: 'Oklahoma', start: '2026-03-25T00:00:00Z', end: '2026-03-31T23:59:59Z' },
        // Apr 2026
        { region: 'NH', regionName: 'New Hampshire', start: '2026-04-29T00:00:00Z', end: '2026-05-05T23:59:59Z' },
        // Remaining states will be filled from remote endpoint as schedule is confirmed
      ],
      tracking: { type: 'regions', total: 50, label: 'States' },
    },
    // --- CQ WW 160m SSB 2026 (weekend contest) ---
    {
      id: 'cq160-ssb-2026',
      name: 'CQ WW 160m SSB',
      type: 'contest',
      board: 'counter',
      url: 'https://cq160.com',
      badge: '160',
      badgeColor: '#e040fb',
      callsignPatterns: [],
      schedule: [
        { region: 'ALL', regionName: 'Worldwide', start: '2026-02-27T22:00:00Z', end: '2026-03-01T22:00:00Z' },
      ],
      tracking: { type: 'counter', total: 0, label: 'QSOs' },
    },
    // --- WRTC 2026 (during IARU HF Championship, 11-12 July 2026) ---
    // 50 competitor stations in SE England, callsigns MB<digit><letter>
    // (official list v2, wrtc2026.org 2026-07-09 — the MB block is otherwise
    // unallocated; team↔callsign mapping is sealed until after the contest,
    // hence no item names). CW + SSB on 80/40/20/15/10m; chaser award tiers
    // by QSO count. Exact-match patterns — no wildcard, so the MB7Ixx
    // gateway callsigns can't false-match. NOTE: the copy that reaches
    // existing installs is potacat.com/events/active.json (4-hour refetch);
    // this builtin is the no-cache fallback for fresh installs.
    {
      id: 'wrtc-2026',
      name: 'WRTC 2026',
      type: 'special-event',
      board: 'checklist',
      url: 'https://www.wrtc2026.org',
      badge: 'WRTC',
      badgeColor: '#c8102e',
      callsignPatterns: ['MB1A', 'MB1I', 'MB1N', 'MB1S', 'MB1T', 'MB2A', 'MB2D', 'MB2H', 'MB2M', 'MB2N', 'MB2R', 'MB2S', 'MB2U', 'MB3B', 'MB3D', 'MB3F', 'MB3G', 'MB3H', 'MB3K', 'MB3L', 'MB3M', 'MB3R', 'MB3V', 'MB3W', 'MB4C', 'MB4F', 'MB4G', 'MB4L', 'MB4O', 'MB4P', 'MB4V', 'MB4W', 'MB4X', 'MB4Z', 'MB5C', 'MB5J', 'MB5O', 'MB5P', 'MB5Q', 'MB5X', 'MB5Y', 'MB5Z', 'MB7D', 'MB7F', 'MB7G', 'MB7K', 'MB7L', 'MB7M', 'MB7V', 'MB7W'],
      schedule: [
        { region: 'ALL', regionName: 'WRTC 2026 (IARU HF Championship)', start: '2026-07-11T12:00:00Z', end: '2026-07-12T12:00:00Z' },
      ],
      tracking: {
        type: 'checklist', total: 50, label: 'Stations',
        items: [
          { id: 'MB1A', name: '' }, { id: 'MB1I', name: '' }, { id: 'MB1N', name: '' }, { id: 'MB1S', name: '' }, { id: 'MB1T', name: '' },
          { id: 'MB2A', name: '' }, { id: 'MB2D', name: '' }, { id: 'MB2H', name: '' }, { id: 'MB2M', name: '' }, { id: 'MB2N', name: '' },
          { id: 'MB2R', name: '' }, { id: 'MB2S', name: '' }, { id: 'MB2U', name: '' }, { id: 'MB3B', name: '' }, { id: 'MB3D', name: '' },
          { id: 'MB3F', name: '' }, { id: 'MB3G', name: '' }, { id: 'MB3H', name: '' }, { id: 'MB3K', name: '' }, { id: 'MB3L', name: '' },
          { id: 'MB3M', name: '' }, { id: 'MB3R', name: '' }, { id: 'MB3V', name: '' }, { id: 'MB3W', name: '' }, { id: 'MB4C', name: '' },
          { id: 'MB4F', name: '' }, { id: 'MB4G', name: '' }, { id: 'MB4L', name: '' }, { id: 'MB4O', name: '' }, { id: 'MB4P', name: '' },
          { id: 'MB4V', name: '' }, { id: 'MB4W', name: '' }, { id: 'MB4X', name: '' }, { id: 'MB4Z', name: '' }, { id: 'MB5C', name: '' },
          { id: 'MB5J', name: '' }, { id: 'MB5O', name: '' }, { id: 'MB5P', name: '' }, { id: 'MB5Q', name: '' }, { id: 'MB5X', name: '' },
          { id: 'MB5Y', name: '' }, { id: 'MB5Z', name: '' }, { id: 'MB7D', name: '' }, { id: 'MB7F', name: '' }, { id: 'MB7G', name: '' },
          { id: 'MB7K', name: '' }, { id: 'MB7L', name: '' }, { id: 'MB7M', name: '' }, { id: 'MB7V', name: '' }, { id: 'MB7W', name: '' },
        ],
      },
    },
    // --- 13 Colonies Special Event (July) ---
    {
      id: '13colonies-2026',
      name: '13 Colonies',
      type: 'special-event',
      board: 'checklist',
      url: 'https://www.13colonies.us',
      badge: '13C',
      badgeColor: '#1776cf',
      contestId: '13-colonies',
      links: {
        results: 'https://www.13colonies.us/certificates',
        rules: 'https://www.13colonies.us/faq',
      },
      callsignPatterns: ['K2A', 'K2B', 'K2C', 'K2D', 'K2E', 'K2F', 'K2G', 'K2H', 'K2I', 'K2J', 'K2K', 'K2L', 'K2M', 'WM3PEN', 'GB13COL', 'TM13COL'],
      schedule: [
        { region: 'ALL', regionName: '13 Colonies', start: '2026-07-01T13:00:00Z', end: '2026-07-08T04:00:00Z' },
      ],
      tracking: {
        type: 'checklist', total: 16, label: 'Stations',
        items: [
          { id: 'K2A', name: 'New York' },
          { id: 'K2B', name: 'Virginia' },
          { id: 'K2C', name: 'Rhode Island' },
          { id: 'K2D', name: 'Connecticut' },
          { id: 'K2E', name: 'Delaware' },
          { id: 'K2F', name: 'Maryland' },
          { id: 'K2G', name: 'Georgia' },
          { id: 'K2H', name: 'Massachusetts' },
          { id: 'K2I', name: 'New Jersey' },
          { id: 'K2J', name: 'North Carolina' },
          { id: 'K2K', name: 'New Hampshire' },
          { id: 'K2L', name: 'South Carolina' },
          { id: 'K2M', name: 'Pennsylvania' },
          { id: 'WM3PEN', name: 'Bonus: Philadelphia' },
          { id: 'GB13COL', name: 'Bonus: England' },
          { id: 'TM13COL', name: 'Bonus: France' },
        ],
      },
    },
    // --- Route 66 On The Air (Citrus Belt ARC, September) ---
    // 22 stations this year (U/V/X/Y unused) — the list churns yearly, so a
    // new year is a new id. Checklist items may carry generic metadata:
    // lat/lon (map pin + cluster-spot placement, see eventStationGeo),
    // route (polyline order along the highway), offRoute (pin only —
    // Tribune KS is a spur), group (board sub-heading; rovers have no
    // fixed place and no published coordinates). Must stay identical to
    // events/active.json on the website: scripts/validate-events.js --compare.
    {
      id: 'route66-2026',
      name: 'Route 66 On The Air',
      type: 'special-event',
      board: 'checklist',
      url: 'https://w6jbt.org/',
      badge: 'R66',
      badgeColor: '#c0392b',
      contestId: 'route-66-ota',
      links: {
        rules: 'https://w6jbt.org/?page_id=23',
        results: 'https://w6jbt.org/wp-content/uploads/2026/09/FINAL-CERTIFICATE-APPLICATION-2026-rev.pdf',
        stations: 'https://w6jbt.org/2013-route-66-on-the-air-participating-clubs/',
        frequencies: 'https://w6jbt.org/operating-frequency-guidelines/',
      },
      callsignPatterns: ['W6A', 'W6B', 'W6C', 'W6D', 'W6E', 'W6F', 'W6G', 'W6H', 'W6I', 'W6J', 'W6K', 'W6L', 'W6M', 'W6N', 'W6O', 'W6P', 'W6Q', 'W6R', 'W6S', 'W6T', 'W6W', 'W6Z'],
      schedule: [
        { region: 'ALL', regionName: 'Route 66 On The Air', start: '2026-09-12T00:01:00Z', end: '2026-09-20T23:59:59Z' },
      ],
      tracking: {
        type: 'checklist', total: 22, label: 'Stations',
        items: [
          { id: 'W6Q', name: 'Chicago, IL', lat: 41.88, lon: -87.63, route: 1 },
          { id: 'W6P', name: 'St. Louis, MO', lat: 38.63, lon: -90.20, route: 2 },
          { id: 'W6O', name: 'Lebanon, MO', lat: 37.68, lon: -92.66, route: 3 },
          { id: 'W6R', name: 'Springfield, MO', lat: 37.21, lon: -93.29, route: 4 },
          { id: 'W6N', name: 'Joplin, MO', lat: 37.08, lon: -94.51, route: 5 },
          { id: 'W6M', name: 'Tribune, KS', lat: 38.47, lon: -101.75, offRoute: true },
          { id: 'W6L', name: 'Tulsa, OK', lat: 36.15, lon: -95.99, route: 6 },
          { id: 'W6K', name: 'Oklahoma City, OK', lat: 35.47, lon: -97.52, route: 7 },
          { id: 'W6J', name: 'Elk City, OK', lat: 35.41, lon: -99.40, route: 8 },
          { id: 'W6I', name: 'Amarillo, TX', lat: 35.22, lon: -101.83, route: 9 },
          { id: 'W6H', name: 'Albuquerque, NM', lat: 35.08, lon: -106.65, route: 10 },
          { id: 'W6G', name: 'Flagstaff, AZ', lat: 35.20, lon: -111.65, route: 11 },
          { id: 'W6F', name: 'Kingman, AZ', lat: 35.19, lon: -114.05, route: 12 },
          { id: 'W6E', name: 'Barstow, CA', lat: 34.90, lon: -117.02, route: 13 },
          { id: 'W6D', name: 'Oak Hills, CA', lat: 34.38, lon: -117.43, route: 14 },
          { id: 'W6C', name: 'San Bernardino, CA', lat: 34.11, lon: -117.29, route: 15 },
          { id: 'W6B', name: 'Los Angeles, CA', lat: 34.05, lon: -118.24, route: 16 },
          { id: 'W6A', name: 'Santa Monica, CA', lat: 34.02, lon: -118.49, route: 17 },
          { id: 'W6S', name: 'Arizona Rover 1', group: 'Rovers' },
          { id: 'W6T', name: 'Arizona Rover 2', group: 'Rovers' },
          { id: 'W6W', name: 'Kingman Rover 1', group: 'Rovers' },
          { id: 'W6Z', name: 'California Rover', group: 'Rovers' },
        ],
      },
    },
    // --- 12 Days of Christmas (December, #1298) ---
    // Calls, bonus stations and award rules from the organiser's own page
    // (K2RYD's QRZ biography, read 2026-12-14; run in 2026 by KB2FMH). The
    // page ties no call to a date and its operators are spread around the
    // country, so items carry the verse, not a day or a place. Clean Sweep =
    // the 12; Clean Sweep Plus = the 12 and 1 bonus (`bonus` + `awards`,
    // lib/event-checklist-score.js). Must stay identical to
    // events/active.json on the website: scripts/validate-events.js --compare.
    {
      id: '12days-2026',
      name: '12 Days of Christmas',
      type: 'special-event',
      board: 'checklist',
      url: 'https://www.qrz.com/db/K2RYD',
      badge: '12D',
      badgeColor: '#2e8b57',
      links: {
        rules: 'https://www.qrz.com/db/K2RYD',
      },
      callsignPatterns: ['W2P', 'W2T', 'W2F', 'W2C', 'W2R', 'W2G', 'W2S', 'W2M', 'W2L', 'K2L', 'K2P', 'W2D', 'VA2XMS', 'GB12XMAS'],
      schedule: [
        { region: 'ALL', regionName: '12 Days of Christmas', start: '2026-12-14T00:00:00Z', end: '2026-12-25T23:59:59Z' },
      ],
      tracking: {
        type: 'checklist', total: 14, label: 'Stations',
        items: [
          { id: 'W2P', name: 'Partridge in a Pear Tree' },
          { id: 'W2T', name: '2 Turtle Doves' },
          { id: 'W2F', name: '3 French Hens' },
          { id: 'W2C', name: '4 Calling Birds' },
          { id: 'W2R', name: '5 Golden Rings' },
          { id: 'W2G', name: '6 Geese A-Laying' },
          { id: 'W2S', name: '7 Swans A-Swimming' },
          { id: 'W2M', name: '8 Maids A-Milking' },
          { id: 'W2L', name: '9 Ladies Dancing' },
          { id: 'K2L', name: '10 Lords A-Leaping' },
          { id: 'K2P', name: '11 Pipers Piping' },
          { id: 'W2D', name: '12 Drummers Drumming' },
          { id: 'VA2XMS', name: 'Canada', group: 'Bonus', bonus: true },
          { id: 'GB12XMAS', name: 'England', group: 'Bonus', bonus: true },
        ],
        awards: [
          { label: 'Certificate', main: 1 },
          { label: 'Clean Sweep', main: 'all' },
          { label: 'Clean Sweep Plus', main: 'all', bonus: 1 },
        ],
      },
    },
  ],
};

function loadEventsCache() {
  try {
    const cached = JSON.parse(fs.readFileSync(EVENTS_CACHE_PATH, 'utf-8'));
    if (cached.events && cached.events.length) return cached;
  } catch { /* fall through */ }
  return BUILTIN_EVENTS;
}

function saveEventsCache(data) {
  try { fs.writeFileSync(EVENTS_CACHE_PATH, JSON.stringify(data, null, 2)); } catch { /* ignore */ }
}

// Events-fetch health (events-roadmap #5): the refetch used to fail in total
// silence forever — an offline shack ran on cached definitions with no hint.
// Track the last SUCCESSFUL fetch (persisted in the cache file) and warn once
// in the cat log when refetches have been failing for >24 h; the renderer
// shows an "events data as of …" note when stale (active-events-meta).
let _eventsFetchedAt = 0;
let _eventsStaleWarned = false;
let _eventsEtag = null; // last ETag from active.json (conditional GET)
let _eventsFailStreak = 0; // consecutive failed fetches (never-succeeded detection)
let _eventsFeedRaw = null;   // the feed's own events, as fetched or cached (activeEvents adds built-ins)
let _eventsWithdrawn = [];   // feed `withdrawn`: built-in ids the feed takes down
let _eventsFeedAnnounce = null; // feed top-level `announce` (object or list; lib/event-announce.js)
// The feed's source: potacat.com, or a preview (POTACAT_EVENTS_URL) that never
// touches the events cache.
const EVENTS_FEED_SOURCE = EventsFeedSource.resolveEventsFeedSource(process.env.POTACAT_EVENTS_URL, process.cwd());
// Cloud announcements (lib/cloud-announcements.js): api.potacat.com, or a
// preview (POTACAT_ANNOUNCEMENTS_URL) that is never sent the Cloud token.
const ANNOUNCEMENTS_SOURCE = CloudAnnounce.resolveSource(process.env.POTACAT_ANNOUNCEMENTS_URL, process.cwd());
let _cloudAnnouncePoller = null;
const EVENTS_STALE_MS = 24 * 3600000;

function _eventsFetchFailed(reason) {
  _eventsFailStreak++;
  if (_eventsFetchedAt && Date.now() - _eventsFetchedAt > EVENTS_STALE_MS && !_eventsStaleWarned) {
    _eventsStaleWarned = true;
    const hours = Math.round((Date.now() - _eventsFetchedAt) / 3600000);
    sendCatLog(`[events] ⚠ Event catalog refresh has been failing for ${hours}h (${reason}) — running on cached definitions from ${new Date(_eventsFetchedAt).toISOString().slice(0, 16)}Z`);
  } else if (!_eventsFetchedAt && _eventsFailStreak === 2 && !_eventsStaleWarned) {
    // Never-succeeded case (website-agent audit 2026-07-09): the endpoint
    // was missing since day one, _eventsFetchedAt stayed 0, and the stale
    // warning above never armed — the exact silent failure events-roadmap
    // #5 set out to eliminate. Two consecutive failures with no success on
    // record (launch retry + one 4h cycle) warns once per run.
    _eventsStaleWarned = true;
    sendCatLog(`[events] ⚠ Event catalog has never been fetched successfully (${reason}) — running on built-in definitions. Check connectivity to potacat.com.`);
  }
  pushEventsMeta();
}

function pushEventsMeta() {
  if (win && !win.isDestroyed()) {
    win.webContents.send('active-events-meta', { fetchedAt: _eventsFetchedAt });
  }
}

// The feed's own events, applied: the one path for the https fetch and a
// preview file. `etag` is the response's (null for a file).
function applyEventsFeed(data, etag) {
  _eventsFeedRaw = data.events;
  _eventsWithdrawn = Array.isArray(data.withdrawn) ? data.withdrawn : [];
  _eventsFeedAnnounce = data.announce || null;
  activeEvents = mergeEvents(_eventsFeedRaw, BUILTIN_EVENTS.events, { withdrawn: _eventsWithdrawn });
  _eventsFetchedAt = Date.now();
  _eventsStaleWarned = false;
  _eventsFailStreak = 0;
  _eventsEtag = etag || null;
  // A preview feed is never cached (lib/events-feed-source.js).
  if (!EVENTS_FEED_SOURCE.preview) saveEventsCache({ ...data, etag: _eventsEtag, fetchedAt: _eventsFetchedAt });
  pushEventsToRenderer();
  pushEventsMeta();
  updateRemoteSettings(); // refresh ECHOCAT catalog/subscriptions on the live 4h event refresh
  scanLogForEvents();
  recountEventMeters('feed');
}

function fetchActiveEvents() {
  if (EVENTS_FEED_SOURCE.kind === 'file') {
    fs.readFile(EVENTS_FEED_SOURCE.file, 'utf8', (err, text) => {
      if (err) { sendCatLog(`[events] PREVIEW feed could not be read: ${err.message}`); _eventsFetchFailed('preview file unreadable'); return; }
      try {
        const data = JSON.parse(text);
        if (data && Array.isArray(data.events)) {
          sendCatLog(`[events] PREVIEW feed loaded: ${data.events.length} event(s) from ${EVENTS_FEED_SOURCE.file}`);
          applyEventsFeed(data, null);
        } else _eventsFetchFailed('unexpected payload');
      } catch (e) { sendCatLog(`[events] PREVIEW feed is not valid JSON: ${e.message}`); _eventsFetchFailed('parse error'); }
    });
    return;
  }
  const https = require('https');
  // Conditional GET (unified-registry Phase C, client half): send the cached
  // ETag; a 304 costs the server nothing and still counts as freshness on
  // our side (the catalog is confirmed current). Works today (no ETag → no
  // header → plain 200 path) and activates when potacat.com ships ETags.
  const headers = {};
  if (_eventsEtag && !EVENTS_FEED_SOURCE.preview) headers['If-None-Match'] = _eventsEtag;
  const req = https.get(EVENTS_FEED_SOURCE.url, { headers }, (res) => {
    if (res.statusCode === 304) {
      res.resume(); // drain
      _eventsFetchedAt = Date.now();
      _eventsStaleWarned = false;
      _eventsFailStreak = 0;
      // The cache holds the feed's own list, never the merged one.
      if (_eventsFeedRaw && !EVENTS_FEED_SOURCE.preview) saveEventsCache({ events: _eventsFeedRaw, withdrawn: _eventsWithdrawn, announce: _eventsFeedAnnounce || undefined, etag: _eventsEtag, fetchedAt: _eventsFetchedAt });
      pushEventsMeta();
      return;
    }
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      try {
        const data = JSON.parse(body);
        if (data && Array.isArray(data.events)) {
          if (EVENTS_FEED_SOURCE.preview) sendCatLog(`[events] PREVIEW feed loaded: ${data.events.length} event(s) from ${EVENTS_FEED_SOURCE.url}`);
          applyEventsFeed(data, res.headers.etag);
        } else {
          _eventsFetchFailed('unexpected payload');
        }
      } catch { _eventsFetchFailed('parse error'); }
    });
  });
  req.on('error', () => { _eventsFetchFailed('network error'); });
}

// Is `url` one of the link-outs an active event definition carries — its
// site, rules page, or any of its `links` (rules / results = certificate
// application / stations / frequencies)? Event sponsors are a different
// hostname per event (13colonies.us, w6jbt.org, ...) and the definitions
// come from our own feed, so the definition IS the allowlist: the renderer's
// board links row, lifecycle strip and map-pin popups all go through
// open-external with a URL taken verbatim from the event.
function eventUrlAllowed(url) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
  // An announcement's link (https only, lib/event-announce.js) is the feed's too.
  if (EventAnnounce.announceUrls(shownAnnouncements()).includes(url)) return true;
  return activeEvents.some((ev) => {
    if (!ev) return false;
    if (ev.url === url || ev.rulesUrl === url) return true;
    const links = ev.links && typeof ev.links === 'object' ? ev.links : null;
    return !!links && Object.values(links).some((v) => v === url);
  });
}

// A contest row's "worked N of M" for a tracked event. Checklist events with
// bonus stations count only the main ones here, as the board does (#1298).
function eventRowCounts(ev, st) {
  const progress = eventProgressFor(ev, st);
  const board = ev && (ev.board || (ev.tracking && ev.tracking.type));
  if (board === 'checklist' && ev.tracking && Array.isArray(ev.tracking.items)) {
    const sc = EventChecklistScore.score(ev, progress);
    return { eventProgress: sc.worked, eventTotal: sc.total };
  }
  return {
    eventProgress: Object.keys(progress).length,
    eventTotal: (ev && ev.tracking && (ev.tracking.total || (ev.tracking.items || []).length || EventMeter.meterConfig(ev)?.target)) || 0,
  };
}

function pushEventsToRenderer() {
  // Before the window guard: headless shacks have ECHOCAT clients and a
  // JTCAT engine but no main window, and the hunt offer must reach them too.
  jtcatEventHuntSync();
  if (!win || win.isDestroyed()) return;
  // Merge event definitions with user opt-in/progress state from settings
  const eventStates = settings.events || {};
  const payload = activeEvents.map(ev => ({
    ...ev,
    kind: EventRegistry.kindForEvent(ev),                       // unified registry (Phase B, additive)
    contestId: EventRegistry.contestIdForEvent(ev) || undefined, // contests-catalog alias
    // autoJoin (a target event, lib/event-meter.js) counts for everyone: tracked without an opt-in.
    optedIn: !!(eventStates[ev.id] && eventStates[ev.id].optedIn) || eventAutoJoin(ev),
    autoJoin: eventAutoJoin(ev),
    meter: eventMeterState(ev),
    dismissed: !!(eventStates[ev.id] && eventStates[ev.id].dismissed),
    watchlistOn: !!(eventStates[ev.id] && eventStates[ev.id].watchlistOn),
    snoozeUntil: (eventStates[ev.id] && eventStates[ev.id].snoozeUntil) || 0,
    bannerHidden: !!(eventStates[ev.id] && eventStates[ev.id].bannerHidden),
    progress: eventProgressFor(ev, eventStates[ev.id]),
    unplaced: (eventStates[ev.id] && eventStates[ev.id].optedIn && _eventUnplaced.get(ev.id)) || [],
  }));
  win.webContents.send('active-events', payload);
  pushEventAnnouncement();
}

function getEventProgress(eventId) {
  if (!settings.events || !settings.events[eventId]) return {};
  return settings.events[eventId].progress || {};
}

function setEventOptIn(eventId, optedIn, dismissed) {
  if (!settings.events) settings.events = {};
  if (!settings.events[eventId]) settings.events[eventId] = { optedIn: false, dismissed: false, progress: {} };
  if (optedIn !== undefined) settings.events[eventId].optedIn = optedIn;
  if (dismissed !== undefined) settings.events[eventId].dismissed = dismissed;
  saveSettings(settings);
  pushEventsToRenderer();
  updateRemoteSettings(); // the phone alerts from eventSubscriptions; send it the change (#1030)
  // An opt-in target event starts (or stops) counting from the log now.
  if (EventMeter.meterConfig(activeEvents.find((ev) => ev.id === eventId))) recountEventMeters('opt-in');
}

// The banner at the top of the main window, per event. A year-long event
// (America250 WAS) came back every week after the x, because the x only
// snoozes to the next cohort's start; "Show this banner" off keeps it gone
// for good, tracked or not, until the operator switches it back on
// (Casey 2026-11-10: "a user wants to stop seeing the WAS 250 banner").
function setEventBanner(eventId, shown) {
  if (!eventId) return;
  if (!settings.events) settings.events = {};
  if (!settings.events[eventId]) settings.events[eventId] = { optedIn: false, dismissed: false, progress: {} };
  if (shown) delete settings.events[eventId].bannerHidden;
  else settings.events[eventId].bannerHidden = true;
  saveSettings(settings);
  pushEventsToRenderer();
}

// Non-destructive "event watchlist" overlay — loads the event's
// callsignPatterns into the watchlist surfacing (star/filter/scan) without
// touching the user's three color groups or the legacy watchlist string.
// The renderer auto-clears it once the event's schedule has fully ended.
function setEventWatchlist(eventId, on) {
  if (!settings.events) settings.events = {};
  if (!settings.events[eventId]) settings.events[eventId] = { optedIn: false, dismissed: false, progress: {} };
  settings.events[eventId].watchlistOn = !!on;
  saveSettings(settings);
  pushEventsToRenderer();
}

// --- ECHOCAT cross-device event subscriptions (13 Colonies et al.) -----------
// Build the two payloads the phone needs (rides the auth-ok + settings-update
// blob next to watchlistGroups). `availableEvents` is the catalog for the phone's
// "subscribe under Contests" UI; `eventSubscriptions` is every tracked (optedIn)
// event with the per-device mute flags. callsignPatterns + schedule are sent
// VERBATIM — the phone replicates the desktop match rule (a `/*`-suffixed pattern
// is a prefix match, everything else exact) and the per-window schedule, so a spot
// lights up identically on both. Keep this the single source of truth. (2026-06-29)
//
// Route 66 (2026-09-12, additive): `badgeColor` and `links` on both lists,
// and `badge`/`url` on subscriptions too, so a board the mobile device
// renders from eventSubscriptions alone can colour its pins and offer the
// rules / certificate-application / stations / frequencies links without a
// second lookup. `tracking` already passes through verbatim, which is how the
// checklist items' lat/lon/route/offRoute/group reach it.
function buildEventCatalogPayload() {
  const states = settings.events || {};
  const evs = activeEvents || [];
  const available = evs.map((ev) => ({
    id: ev.id,
    name: ev.name,
    callsignPatterns: ev.callsignPatterns || [],
    schedule: ev.schedule || null,   // array of { region, regionName, start, end }
    url: ev.url || '',
    badge: ev.badge || '',
    badgeColor: ev.badgeColor || '',
    links: eventLinksForClients(ev),
    // Unified-registry Phase B (additive): the event's unified kind and its
    // contests-catalog alias — lets the phone link an event board to its
    // contestHistory tally (both keyed by contestId once stamped QSOs flow).
    kind: EventRegistry.kindForEvent(ev),
    contestId: EventRegistry.contestIdForEvent(ev) || undefined,
    // A counter with a target (lib/event-meter.js, 2026-12-15): autoJoin and
    // the meter's numbers and words, for the phone to show the same meter.
    autoJoin: eventAutoJoin(ev) || undefined,
    meter: eventMeterState(ev),
  }));
  const subscriptions = evs
    .filter((ev) => (states[ev.id] && states[ev.id].optedIn) || eventAutoJoin(ev))
    .map((ev) => {
      const st = states[ev.id] || {};
      return {
        id: ev.id,
        name: ev.name,
        callsignPatterns: ev.callsignPatterns || [],
        schedule: ev.schedule || null,
        url: ev.url || '',
        badge: ev.badge || '',
        badgeColor: ev.badgeColor || '',
        links: eventLinksForClients(ev),
        trackedAt: st.trackedAt || null,
        mutedDesktop: !!st.mutedDesktop,
        mutedPhone: !!st.mutedPhone,
        // Board type + checklist item list so the phone can render the full set
        // of stations (checked + unchecked), and the merged worked-state so its
        // checkmarks match the desktop. Manual entries carry `manual: true`. The
        // phone toggles via the `set-event-progress` C→S message. (13C progress)
        board: ev.board || (ev.tracking && ev.tracking.type) || 'regions',
        tracking: ev.tracking || null,
        progress: eventProgressFor(ev, st),
        meter: eventMeterState(ev),
      };
    });
  const announcements = EventAnnounce.currentAnnouncements(eventAnnouncements(), Date.now());
  return { available, subscriptions, announcements };
}

// --- Announcements (the feed's `announce` blocks, lib/event-announce.js) ---
// Shown once per install per announce id, in the main window, inside the
// block's from/until window. Both buttons mark it seen; the call to action on
// an event's announcement also tracks that event.
function eventAnnouncements() {
  return EventAnnounce.collectAnnouncements(_eventsFeedAnnounce, activeEvents);
}

// Cloud's announcements join the feed's here, for this desktop only: they are
// not relayed to ECHOCAT (the phone reads Cloud itself). Off with the setting
// (settings.cloudAnnouncements === false) and while driving another shack.
function cloudAnnouncementsOn() {
  return settings.cloudAnnouncements !== false && !isRemoteMode();
}

function shownAnnouncements() {
  const feed = eventAnnouncements();
  if (!_cloudAnnouncePoller || !cloudAnnouncementsOn()) return feed;
  const cloud = CloudAnnounce.linkEvents(_cloudAnnouncePoller.list(), (activeEvents || []).map((ev) => ev && ev.id));
  return feed.concat(cloud);
}

// The poll: 30 s after launch, then hourly, signed in or not. Quiet on failure
// (one log line per failure streak). The token is sent only to Cloud's own URL.
function pollCloudAnnouncements() {
  if (!cloudAnnouncementsOn()) return;
  if (!_cloudAnnouncePoller) {
    if (ANNOUNCEMENTS_SOURCE.preview) sendCatLog(CloudAnnounce.previewLogLine(ANNOUNCEMENTS_SOURCE));
    else if (ANNOUNCEMENTS_SOURCE.error) sendCatLog(`[announce] ${ANNOUNCEMENTS_SOURCE.error}: using ${CloudAnnounce.DEFAULT_URL}`);
    _cloudAnnouncePoller = CloudAnnounce.createPoller({
      source: ANNOUNCEMENTS_SOURCE,
      fetch: (url, opts) => fetch(url, opts),
      readFile: (file) => fs.promises.readFile(file, 'utf8'),
      getToken: () => (settings && settings.cloudAccessToken) || null,
      version: (() => { try { return app.getVersion(); } catch { return ''; } })(),
      log: sendCatLog,
      onList: () => pushEventAnnouncement(),
    });
  }
  _cloudAnnouncePoller.pollOnce().catch(() => {});
}

function pushEventAnnouncement() {
  if (!win || win.isDestroyed()) return;
  const a = EventAnnounce.pickAnnouncement(shownAnnouncements(), settings.announceSeen, Date.now());
  win.webContents.send('event-announce', a);
}

function answerEventAnnouncement(id, answer) {
  const a = shownAnnouncements().find((x) => x.id === id);
  if (!a) return false;
  if (!settings.announceSeen || typeof settings.announceSeen !== 'object') settings.announceSeen = {};
  settings.announceSeen[id] = Date.now();
  saveSettings(settings);
  sendCatLog(`[events] announcement ${id}: ${answer === 'cta' ? `"${a.cta}"` : 'not now'}`);
  if (answer === 'cta' && a.eventId && activeEvents.some((ev) => ev.id === a.eventId)) {
    setEventOptIn(a.eventId, true, false);
    scanLogForEvents();
  }
  return true;
}

// --- Counter events with a target: the unique count and the wolf meter ---
// (lib/event-meter.js). The count is taken from the log over the event's
// window every time (launch, new feed, every log change, a minute's poll for
// writes that bypass the sink), so contacts made before launch count, an edit
// or a delete is reflected, and nothing counts twice after a restart. Kept in
// memory only; settings hold just meterHidden and celebratedAt.
const _eventMeterCounts = new Map(); // eventId -> { count, contacts }
let _eventMeterTimer = null;
let _eventMeterLogStamp = '';
let _eventMeterLiveSig = '';

function eventAutoJoin(ev) {
  const cfg = EventMeter.meterConfig(ev);
  return !!(cfg && cfg.autoJoin);
}

function eventMeterState(ev) {
  const st = (settings.events || {})[ev.id] || {};
  return EventMeter.meterState(ev, _eventMeterCounts.get(ev.id), st, Date.now()) || undefined;
}

// A target event's progress is its counted contacts (one row per unique
// contact); every other event's is the saved progress, as before.
function eventProgressFor(ev, st) {
  const counted = ev && EventMeter.isCounting(ev, st) ? _eventMeterCounts.get(ev.id) : null;
  if (!counted) return mergedEventProgress(st);
  const out = {};
  for (const c of counted.contacts) out[c.key] = { call: c.call, band: c.band, mode: c.mode, date: c.date, time: c.time };
  return out;
}

function eventMeterLogStamp(logPath) {
  try { const st = fs.statSync(logPath); return `${st.size}:${st.mtimeMs}`; } catch { return 'none'; }
}

function recountEventMeters(why) {
  const states = settings.events || {};
  const evs = activeEvents.filter((ev) => EventMeter.isCounting(ev, states[ev.id]));
  const sig = () => [..._eventMeterCounts].map(([id, c]) => `${id}=${c.contacts.map((x) => x.key).join(',')}`).join(';');
  const before = sig();
  _eventMeterCounts.clear();
  if (evs.length) {
    const logPath = qsoLogPath();
    let qsos = [];
    try { if (fs.existsSync(logPath)) qsos = parseAllRawQsos(logPath); } catch { /* unreadable: count nothing */ }
    _eventMeterLogStamp = eventMeterLogStamp(logPath);
    for (const ev of evs) _eventMeterCounts.set(ev.id, EventMeter.countContacts(qsos, ev));
    if (why !== 'log') sendCatLog(`[Events] meter count (${why}): ${evs.map((ev) => `${ev.id} ${_eventMeterCounts.get(ev.id).count}`).join(', ')}`);
  }
  if (sig() !== before) {
    pushEventsToRenderer();
    updateRemoteSettings();
  }
  pushJtcatEventMeter();
  celebrateEventMeters();
}

function eventMetersNear() {
  const now = Date.now();
  return activeEvents.some((ev) => EventMeter.meterConfig(ev) && EventMeter.isNear(ev, now));
}

function scheduleEventMeterRecount() {
  if (!eventMetersNear()) return;
  if (_eventMeterTimer) clearTimeout(_eventMeterTimer);
  _eventMeterTimer = setTimeout(() => { _eventMeterTimer = null; recountEventMeters('log'); }, 1500);
}

function pollEventMeters() {
  if (!eventMetersNear()) return;
  if (eventMeterLogStamp(qsoLogPath()) !== _eventMeterLogStamp) { scheduleEventMeterRecount(); return; }
  // The event starting or ending changes what shows, with no log change.
  const now = Date.now();
  const liveSig = activeEvents.filter((ev) => EventMeter.meterConfig(ev) && EventMeter.isLive(ev, now)).map((ev) => ev.id).join(',');
  if (liveSig !== _eventMeterLiveSig) {
    _eventMeterLiveSig = liveSig;
    pushEventsToRenderer();
    updateRemoteSettings();
    pushJtcatEventMeter();
  }
}

// The JTCAT window's one line: the live, counting, shown meter, or null.
function jtcatEventMeterLine() {
  for (const ev of activeEvents) {
    const m = eventMeterState(ev);
    if (m && m.counting && m.live && !m.hidden) return { eventId: ev.id, text: m.text, done: m.done, count: m.count, target: m.target };
  }
  return null;
}

function pushJtcatEventMeter() {
  if (jtcatPopoutWin && !jtcatPopoutWin.isDestroyed()) jtcatPopoutWin.webContents.send('jtcat-event-meter', jtcatEventMeterLine());
}

// The target's celebration: once per event per install, in the main window
// (which follows Settings > Sounds). Not marked when there is no window to
// play it in (headless): it plays when there is one.
function celebrateEventMeters() {
  if (!win || win.isDestroyed() || win.webContents.isLoading()) return;
  const now = Date.now();
  for (const ev of activeEvents) {
    const st = (settings.events || {})[ev.id];
    const m = eventMeterState(ev);
    if (!EventMeter.shouldCelebrate(ev, m, st, now)) continue;
    if (!settings.events) settings.events = {};
    if (!settings.events[ev.id]) settings.events[ev.id] = { optedIn: false, dismissed: false, progress: {} };
    settings.events[ev.id].celebratedAt = now;
    saveSettings(settings);
    sendCatLog(`[Events] ${ev.id}: target reached (${m.count} of ${m.target}), celebration shown`);
    win.webContents.send('event-meter-celebrate', { eventId: ev.id, text: m.celebration, badgeLine: m.badgeLine, count: m.count, target: m.target });
  }
}

// "Not now" on the meter hides it for this event; the board shows it again.
// Counting and the celebration go on either way.
function setEventMeter(eventId, shown) {
  if (!eventId) return;
  if (!settings.events) settings.events = {};
  if (!settings.events[eventId]) settings.events[eventId] = { optedIn: false, dismissed: false, progress: {} };
  if (shown) delete settings.events[eventId].meterHidden;
  else settings.events[eventId].meterHidden = true;
  saveSettings(settings);
  pushEventsToRenderer();
  updateRemoteSettings();
  pushJtcatEventMeter();
}

// The event's link-outs as sent to ECHOCAT clients: the same http(s)-only
// rule the desktop's open-external gate applies (eventUrlAllowed), so a feed
// entry can never hand a mobile device a javascript:/file: URL to open. Keys
// are the definition's own (rules / results / stations / frequencies);
// `results` is the certificate application for a special event.
function eventLinksForClients(ev) {
  const links = ev && ev.links && typeof ev.links === 'object' ? ev.links : null;
  if (!links) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(links)) {
    if (typeof v === 'string' && /^https?:\/\//i.test(v)) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

// Apply a subscribe/unsubscribe/mute from either device. `tracking` maps to the
// existing optedIn flag; mutedPhone/mutedDesktop are NEW per-device notification
// mutes, intentionally distinct from watchlistOn (which drives desktop star/filter/
// scan surfacing — muting a device's notifications must not hide the highlight).
// Only the fields actually present are applied. Re-pushes so both devices converge.
function setEventSubscription(eventId, opts = {}) {
  if (!eventId) return;
  if (!settings.events) settings.events = {};
  if (!settings.events[eventId]) settings.events[eventId] = { optedIn: false, dismissed: false, progress: {} };
  const st = settings.events[eventId];
  if (typeof opts.tracking === 'boolean') {
    st.optedIn = opts.tracking;
    if (opts.tracking && !st.trackedAt) st.trackedAt = Date.now();
  }
  if (typeof opts.mutedPhone === 'boolean') st.mutedPhone = opts.mutedPhone;
  if (typeof opts.mutedDesktop === 'boolean') st.mutedDesktop = opts.mutedDesktop;
  saveSettings(settings);
  pushEventsToRenderer();
  updateRemoteSettings(); // re-broadcast eventSubscriptions to all clients
  if (typeof opts.tracking === 'boolean' && EventMeter.meterConfig(activeEvents.find((ev) => ev.id === eventId))) recountEventMeters('opt-in');
}

// Snooze the banner for an event until a timestamp (ms epoch). Dismissing an
// upcoming event snoozes it until its start, so the countdown stays hidden and
// the banner returns as LIVE when the event begins.
function setEventSnooze(eventId, snoozeUntil) {
  if (!settings.events) settings.events = {};
  if (!settings.events[eventId]) settings.events[eventId] = { optedIn: false, dismissed: false, progress: {} };
  settings.events[eventId].snoozeUntil = snoozeUntil || 0;
  saveSettings(settings);
  pushEventsToRenderer();
}

function markEventRegion(eventId, region, qsoData) {
  if (!settings.events) settings.events = {};
  if (!settings.events[eventId]) settings.events[eventId] = { optedIn: true, dismissed: false, progress: {} };
  settings.events[eventId].progress[region] = {
    call: qsoData.callsign,
    band: qsoData.band || '',
    mode: qsoData.mode || '',
    date: qsoData.qsoDate || new Date().toISOString().slice(0, 10),
    freq: qsoData.frequency || '',
  };
  saveSettings(settings);
  pushEventsToRenderer();
  updateRemoteSettings(); // progress rides eventSubscriptions to the phone (#1030)
}

// Union of log-derived progress (state.progress, rebuilt from the ADIF log by
// scanLogForEvents) and manual check-offs (state.manualProgress). They are kept
// in separate maps so neither path clobbers the other — scanLogForEvents resets
// state.progress from scratch and would otherwise wipe a manual tick, the same
// class of bug that lost restart progress. Log entries win on conflict (a real
// QSO carries band/mode/date a manual tick can't); manual entries keep
// `manual: true` so the UI can show them as user-marked and offer to un-mark.
function mergedEventProgress(state) {
  if (!state) return {};
  return { ...(state.manualProgress || {}), ...(state.progress || {}) };
}

// Manual per-station check-off for the checklist board (13 Colonies etc.), for
// operators who log outside POTACAT so scanLogForEvents can't auto-detect the
// QSO. Also the phone's inbound path. Persisted apart from log-derived progress.
function setEventItemManual(eventId, itemId, on) {
  if (!eventId || !itemId) return;
  if (!settings.events) settings.events = {};
  if (!settings.events[eventId]) settings.events[eventId] = { optedIn: true, dismissed: false, progress: {} };
  const state = settings.events[eventId];
  if (!state.manualProgress) state.manualProgress = {};
  if (on) {
    state.manualProgress[itemId] = { call: itemId, manual: true, date: new Date().toISOString().slice(0, 10) };
  } else {
    delete state.manualProgress[itemId];
  }
  saveSettings(settings);
  pushEventsToRenderer();
  updateRemoteSettings(); // converge the phone's checklist
}

/** Scan existing QSO log for contacts that match opted-in events.
 *  Rebuilds progress from scratch so only log-verified QSOs count. */
// Contest participation history — per-contest, per-year QSO summaries for
// the ECHOCAT CNTST view ("did I play CQ WW last year?"). Derived entirely
// from the log + data/contests.json year windows; ships in the remote-
// settings blob as `contestHistory`. Spec + token interpretations:
// potacat-app docs/desktop-asks/contest-participation-history(-RESPONSE).md.
let _contestHistory = null;
let _contestHistoryTimer = null;
function rebuildContestHistory() {
  try {
    const logPath = settings.adifLogPath || path.join(app.getPath('userData'), 'potacat_qso_log.adi');
    const qsos = fs.existsSync(logPath) ? parseAllRawQsos(logPath) : [];
    // Unified-registry Phase A: event-id stamps resolve to catalog contest
    // ids via the alias map, so a "13col-2026"-stamped QSO attributes to the
    // "13-colonies" contest exactly (no mode/band heuristics).
    const catalogNow = contestsCatalog();
    // Phase B: event-sourced one-shots (explicit windows) join the catalog so
    // stamped QSOs with un-aliased events (APP_POTACAT_EVENT=wrtc-2026) show
    // in the phone's CNTST history under the event's own id.
    const eventEntries = activeEvents
      .map((ev) => EventRegistry.synthesizeContestEntry(ev, catalogNow))
      .filter(Boolean);
    _contestHistory = buildContestHistory(catalogNow.concat(eventEntries), qsos, {
      eventAliases: EventRegistry.buildEventAliasMap(activeEvents, catalogNow),
    });
  } catch (err) {
    console.error('[contest-history] rebuild failed:', err.message);
    _contestHistory = null;
  }
  updateRemoteSettings(); // no-op when ECHOCAT isn't up
}
// Debounced rebuild for live logging — history is retrospective, so a lazy
// bump of the current year is plenty (the ask marks live updates optional).
function scheduleContestHistoryRebuild() {
  if (_contestHistoryTimer) clearTimeout(_contestHistoryTimer);
  _contestHistoryTimer = setTimeout(() => {
    _contestHistoryTimer = null;
    rebuildContestHistory();
  }, 120 * 1000);
}

// An edit or delete in the log recounts the boards it can change (#1370: the
// board kept a deleted state until the next launch). null = something was removed
// that the change list does not name.
let _eventBoardTimer = null;
function scheduleEventBoardRescan(changes) {
  if (changes ? !boardTouched(activeEvents, settings.events, changes) : !Object.values(settings.events || {}).some((e) => e && e.optedIn)) return;
  if (_eventBoardTimer) clearTimeout(_eventBoardTimer);
  _eventBoardTimer = setTimeout(() => { _eventBoardTimer = null; scanLogForEvents(); updateRemoteSettings(); }, 1500);
}
const _eventUnplaced = new Map(); // event id -> calls that name no state (lib/event-progress.js unplacedCall)

function scanLogForEvents() {
  if (!activeEvents.length || !settings.events) return;
  const logPath = settings.adifLogPath || path.join(app.getPath('userData'), 'potacat_qso_log.adi');
  const scanStart = Date.now();
  let qsos = [];
  try {
    if (fs.existsSync(logPath)) qsos = parseAllRawQsos(logPath);
  } catch { /* ignore */ }

  let changed = false;
  for (const ev of activeEvents) {
    const state = settings.events && settings.events[ev.id];
    if (!state || !state.optedIn) continue;

    const board = ev.board || ev.tracking?.type || 'regions';
    // Skip counter events — don't retroactively count old QSOs
    if (board === 'counter') continue;

    // Reset progress and rebuild purely from the log
    const oldProgress = state.progress || {};
    state.progress = {};
    changed = true;
    const unplaced = [];

    for (const rec of qsos) {
      const call = (rec.CALL || '').toUpperCase();
      if (!call) continue;

      // Find the schedule entry whose window covers this QSO's UTC day.
      // Day-granular + inclusive so start/end-day QSOs aren't dropped for
      // windows that begin/end at a non-midnight time (13 Colonies = 1300z–
      // 0400z). See lib/event-progress.js — this is the fix for progress
      // vanishing on restart.
      const qsoDateStr = rec.QSO_DATE || '';
      const coveringEntries = (ev.schedule || []).filter(s => qsoDayInScheduleEntry(qsoDateStr, s));
      if (!coveringEntries.length) continue;

      const qsoData = {
        callsign: call,
        band: rec.BAND || '',
        mode: adifAppMode(rec.MODE, rec.SUBMODE),
        qsoDate: qsoDateStr,
        frequency: rec.FREQ || '',
      };

      if (board === 'checklist') {
        const matchedItem = matchChecklistItem(ev.tracking && ev.tracking.items, call);
        if (!matchedItem || state.progress[matchedItem.id]) continue;
        state.progress[matchedItem.id] = {
          call: qsoData.callsign,
          band: qsoData.band,
          mode: qsoData.mode,
          date: qsoData.qsoDate,
          freq: qsoData.frequency,
        };
      } else if (board === 'regions') {
        // Per-entry `patterns` disambiguate concurrent same-week states
        // (America250) — shared helper with live marking/stamping.
        const entry = matchingRegionEntry(ev, call, coveringEntries);
        if (!entry) {
          const could = unplacedCall(ev, call, coveringEntries);
          if (could) unplaced.push({ call, date: qsoDateStr, could });
        }
        if (!entry || state.progress[entry.region]) continue;
        state.progress[entry.region] = {
          call: qsoData.callsign,
          band: qsoData.band,
          mode: qsoData.mode,
          date: qsoData.qsoDate,
          freq: qsoData.frequency,
        };
      }
    }
    // Only while one of the states it could be is still missing.
    _eventUnplaced.set(ev.id, unplaced
      .map((u) => ({ ...u, could: u.could.filter((c) => !state.progress[c.region]) }))
      .filter((u) => u.could.length));
  }
  if (changed) {
    saveSettings(settings);
    pushEventsToRenderer();
  }
  // Duration line: this is a SYNCHRONOUS full-log parse on the main process
  // (an event opt-in click waits on it) — the next big-log report should
  // show its real cost instead of unexplained silence.
  sendCatLog(`[Events] log scan: ${qsos.length} QSOs against ${activeEvents.length} event(s) in ${Date.now() - scanStart}ms`);
}

/** Check if a logged QSO matches any active event and auto-mark progress */
function checkEventQso(qsoData) {
  if (!activeEvents.length || !settings.events) return;
  const call = (qsoData.callsign || '').toUpperCase();
  const now = new Date();

  for (const ev of activeEvents) {
    const state = settings.events[ev.id];
    if (!state || !state.optedIn) continue;

    const board = ev.board || ev.tracking?.type || 'regions';

    // Matching predicates shared with saveQsoRecord's event stamping
    // (lib/event-progress.js) so marking and stamping can't drift.
    const activeEntry = activeScheduleEntry(ev, now);
    if (!activeEntry) continue;

    if (board === 'checklist') {
      // Checklist: match callsign exactly against tracking.items[].id
      const matchedItem = matchChecklistItem(ev.tracking && ev.tracking.items, call);
      if (!matchedItem) continue;
      if (state.progress[matchedItem.id]) continue;
      markEventRegion(ev.id, matchedItem.id, qsoData);
    } else if (board === 'counter') {
      // A counter with a target is counted from the log (recountEventMeters,
      // lib/event-meter.js): no qso-<time> keys, no double counting.
      if (EventMeter.meterConfig(ev)) continue;
      // Counter: any QSO during event counts — store by timestamp key
      const key = `qso-${Date.now()}`;
      markEventRegion(ev.id, key, qsoData);
    } else {
      // Regions (WAS): per-entry `patterns` disambiguate concurrent
      // same-week states (America250); entries without patterns fall back
      // to the event-level list. Shared helper with stamping/retro-stamp.
      const entry = matchingRegionEntry(ev, call, coveringScheduleEntries(ev, now));
      if (!entry) continue;
      if (state.progress[entry.region]) continue;
      markEventRegion(ev.id, entry.region, qsoData);
    }
  }
}

/** The events as they are now, and the contest history built from the log. */
function currentEvents() { return activeEvents; }
function currentContestHistory() { return _contestHistory; }
/** The cached feed, shown until the first fetch answers (called once at launch). */
function seedEvents(cachedEvents) {
      // The feed's copy plus any built-in event it does not carry (the 12 Days
      // board shipped in the build and showed nowhere: lib/events-merge.js).
      _eventsFeedRaw = cachedEvents === BUILTIN_EVENTS ? null : cachedEvents.events;
      _eventsWithdrawn = Array.isArray(cachedEvents.withdrawn) ? cachedEvents.withdrawn : [];
      _eventsFeedAnnounce = cachedEvents === BUILTIN_EVENTS ? null : (cachedEvents.announce || null);
      activeEvents = mergeEvents(_eventsFeedRaw, BUILTIN_EVENTS.events, { withdrawn: _eventsWithdrawn });
      // Seed fetch-freshness + ETag from the cache so the staleness
      // warning/note survive a restart while offline and the first refetch
      // can already be conditional.
      if (cachedEvents.fetchedAt) _eventsFetchedAt = cachedEvents.fetchedAt;
      if (cachedEvents.etag) _eventsEtag = cachedEvents.etag;
}

return {
  BUILTIN_EVENTS, EVENTS_FEED_SOURCE, loadEventsCache, fetchActiveEvents, eventUrlAllowed, eventRowCounts,
  pushEventsToRenderer, getEventProgress, setEventOptIn, setEventBanner, setEventWatchlist, buildEventCatalogPayload,
  pollCloudAnnouncements, pushEventAnnouncement, answerEventAnnouncement, recountEventMeters, scheduleEventMeterRecount,
  pollEventMeters, jtcatEventMeterLine, setEventMeter, setEventSubscription, setEventSnooze, markEventRegion,
  mergedEventProgress, setEventItemManual, rebuildContestHistory, scheduleContestHistoryRebuild, scheduleEventBoardRescan,
  scanLogForEvents, checkEventQso,
  currentEvents, currentContestHistory, seedEvents,
};
};
