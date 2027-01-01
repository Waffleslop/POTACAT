'use strict';
// The watchlist the operator types, as rules, and whether a spot is on it: for the desktop's notifications
// and the live feeds. The main window has its own copy, which also knows the event watchlists (renderer/app.js).
const WatchlistGroups = require('./watchlist-groups'); // state tokens in the watchlist

// Parse watchlist string into array of { callsign, band, mode } rules.
// Format: "K3SBP, K4SWL:20m, KI6NAZ:CW, W1AW:40m:SSB, US-NJ, WY:20m"
// Band/mode qualifiers are optional — omitted means match any. A state
// token (`US-NJ`, bare `NJ`, `CA-ON`) is a STATE rule matched against a
// park spot's location (N0KAH 2026-10-06); mirrors renderer/app.js.
const WATCH_BANDS = new Set(['2200m','630m','160m','80m','60m','40m','30m','20m','17m','15m','12m','10m','6m','4m','2m','70cm','1.25m','33cm','23cm','13cm','9cm','6cm','3cm','1.25cm']);
function parseWatchlist(str) {
  if (!str) return [];
  const rules = [];
  for (const entry of str.split(',')) {
    const parts = entry.trim().toUpperCase().split(':').map(p => p.trim());
    if (!parts[0]) continue;
    const state = WatchlistGroups.stateTokenOf(parts[0]);
    const rule = state ? { callsign: null, state, band: null, mode: null } : { callsign: parts[0], band: null, mode: null };
    for (let i = 1; i < parts.length; i++) {
      if (WATCH_BANDS.has(parts[i].toLowerCase())) rule.band = parts[i].toLowerCase();
      else if (parts[i]) rule.mode = parts[i];
    }
    rules.push(rule);
  }
  return rules;
}

function watchlistMatch(rules, callsign, band, mode, locationDesc) {
  const cs = (callsign || '').toUpperCase();
  const b = (band || '').toLowerCase();
  const m = (mode || '').toUpperCase();
  let states = null;
  for (const r of rules) {
    if (r.state) {
      if (states === null) states = WatchlistGroups.spotStates(locationDesc);
      if (!states.includes(r.state)) continue;
    } else if (r.callsign !== cs) continue;
    if (r.band && r.band !== b) continue;
    if (r.mode && r.mode !== m) continue;
    return true;
  }
  return false;
}

module.exports = { parseWatchlist, watchlistMatch };
