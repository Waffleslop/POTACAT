const WatchlistGroups = require('../lib/watchlist-groups'); // state tokens in the watchlist
const FreqDots = require('../lib/freq-dots');

module.exports = function startWatchlist({
  windows, settingsOwner, Notification, updateRemoteSettings, saveSettings, sendCatLog,
}) {
let win = null;
let settings = null;
let jtcatPopoutWin = null;
windows.watch('main', (w) => { win = w; });
windows.watch('jtcat', (w) => { jtcatPopoutWin = w; });
settingsOwner.watch((s) => { settings = s; });

// --- Watchlist notifications ---
const recentNotifications = new Map(); // callsign -> timestamp for dedup (5-min window)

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

function watchlistHasCallsign(rules, callsign) {
  const cs = (callsign || '').toUpperCase();
  for (const r of rules) {
    if (r.callsign === cs) return true;
  }
  return false;
}

function notifyWatchlistSpot({ callsign, frequency, mode, source, reference, locationDesc }) {
  // Skip if pop-up notifications are disabled
  if (settings.notifyPopup === false) return;

  // Dedup: skip if same callsign notified within 5 minutes
  const now = Date.now();
  const lastTime = recentNotifications.get(callsign);
  if (lastTime && now - lastTime < 300000) return;

  // Prune stale entries
  for (const [cs, ts] of recentNotifications) {
    if (now - ts >= 300000) recentNotifications.delete(cs);
  }

  recentNotifications.set(callsign, now);

  // Build notification body
  let body = FreqDots.khzMhz(parseFloat(frequency));
  if (mode) body += ` ${mode}`;
  const sourceLabels = { pota: 'POTA', sota: 'SOTA', wwff: 'WWFF', llota: 'LLOTA', gma: 'GMA', parc: 'PARC', dxc: 'DX Cluster', rbn: 'RBN', pskr: 'FreeDV' };
  const label = sourceLabels[source] || source;
  if (reference) {
    body += ` \u2014 ${label} ${reference}`;
  } else if (locationDesc) {
    body += ` \u2014 ${label} ${locationDesc}`;
  } else {
    body += ` \u2014 ${label}`;
  }

  const silent = settings.notifySound === false;
  const n = new Notification({ title: callsign, body, silent });
  n.show();

  // Auto-dismiss after configured timeout (default 10s)
  const timeout = (settings.notifyTimeout || 10) * 1000;
  setTimeout(() => { try { n.close(); } catch { /* already dismissed */ } }, timeout);
}

// =====================================================================
// Watchlist Groups — Ham2K PoLo callsign-notes fetcher.
//
// Spec: https://polo.ham2k.com/docs/polo-features/callsign-notes/
//   - Plain text, one record per line: `CALL <whitespace> NOTE`.
//   - Lines starting with `#` are comments. Blank lines ignored.
//   - If the NOTE starts with an emoji, that emoji is the display badge
//     for that specific call. Per-call emoji wins over the group's
//     fallback emoji set in Settings.
//
// We fetch each group's URL on app boot and again whenever the user
// changes the URL in Settings, then cache the parsed result back into
// settings.watchlistGroups[i].remoteEntries so a subsequent offline
// boot still shows decoration until the next successful refresh.
// =====================================================================
function parsePoloCallsignNotes(text) {
  const out = [];
  if (!text) return out;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#')) continue;
    const m = line.match(/^(\S+)(?:\s+(.*))?$/);
    if (!m) continue;
    const callRaw = m[1];
    // Same validity gate the CSV importer uses — keeps non-call tokens
    // (e.g. row counters, malformed lines) from poisoning the list.
    if (!/^[A-Z0-9\/]{3,15}$/i.test(callRaw)) continue;
    const note = (m[2] || '').trim();
    let emoji = '';
    // Per the PoLo spec, "if the information starts with an emoji" we
    // treat it as the display badge. \p{Extended_Pictographic} catches
    // the standard emoji range across Unicode (anchor ⚓, dishes, etc.).
    if (note && /^\p{Extended_Pictographic}/u.test(note)) {
      // Take the full grapheme cluster (handles ZWJ-joined emoji like
      // 👨‍🌾 correctly — Array.from would split them).
      const match = note.match(/^(\p{Extended_Pictographic}(?:‍\p{Extended_Pictographic})*️?)/u);
      emoji = match ? match[1] : '';
    }
    out.push({ call: callRaw.toUpperCase(), emoji });
  }
  return out;
}

function _broadcastWatchlistGroups() {
  if (win && !win.isDestroyed()) {
    win.webContents.send('watchlist-groups-updated', settings.watchlistGroups || []);
  }
  // Mirror to ECHOCAT clients so phones pick up fresh remoteEntries
  // without waiting for the next unrelated settings change. Cheap —
  // setRemoteSettings is just a struct-replace on the server side.
  try { updateRemoteSettings();   if (jtcatPopoutWin && !jtcatPopoutWin.isDestroyed()) jtcatPopoutWin.webContents.send('watchlist-groups-updated', settings.watchlistGroups || []);
} catch { /* server not up yet */ }
}

function fetchWatchlistGroupUrl(idx) {
  return new Promise((resolve) => {
    const groups = settings.watchlistGroups || [];
    const g = groups[idx];
    if (!g || !g.url || !/^https?:\/\//i.test(g.url)) {
      resolve(false);
      return;
    }
    const url = g.url;
    const https = require('https');
    const http = require('http');
    const mod = url.startsWith('https://') ? https : http;
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; resolve(ok); } };
    const req = mod.get(url, { timeout: 15000, headers: { 'User-Agent': 'POTACAT' } }, (res) => {
      // Follow one level of redirect — clubs sometimes move members.txt
      // around or front it with HTTPS-redirect endpoints.
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        try {
          const redir = new URL(res.headers.location, url).toString();
          g.url = redir; // persist the resolved URL so we skip the redirect next time
          saveSettings(settings);
          fetchWatchlistGroupUrl(idx).then(done);
          return;
        } catch { /* fall through to error path */ }
      }
      if (res.statusCode !== 200) {
        g.lastFetchError = `HTTP ${res.statusCode}`;
        g.lastFetchedAt = Date.now();
        saveSettings(settings);
        _broadcastWatchlistGroups();
        sendCatLog(`[Watchlist] Group ${idx + 1} (${g.name || 'unnamed'}): fetch failed — HTTP ${res.statusCode}`);
        done(false);
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const entries = parsePoloCallsignNotes(body);
          g.remoteEntries = entries;
          g.lastFetchedAt = Date.now();
          g.lastFetchError = '';
          saveSettings(settings);
          _broadcastWatchlistGroups();
          sendCatLog(`[Watchlist] Group ${idx + 1} (${g.name || 'unnamed'}): fetched ${entries.length} callsigns from ${url}`);
          done(true);
        } catch (err) {
          g.lastFetchError = err.message || 'parse error';
          g.lastFetchedAt = Date.now();
          saveSettings(settings);
          _broadcastWatchlistGroups();
          done(false);
        }
      });
    });
    req.on('error', (err) => {
      g.lastFetchError = err.message || 'fetch error';
      g.lastFetchedAt = Date.now();
      saveSettings(settings);
      _broadcastWatchlistGroups();
      sendCatLog(`[Watchlist] Group ${idx + 1} (${g.name || 'unnamed'}): fetch failed — ${g.lastFetchError}`);
      done(false);
    });
    req.on('timeout', () => { try { req.destroy(); } catch {} });
  });
}

function fetchAllWatchlistGroupsRemote() {
  const groups = settings.watchlistGroups || [];
  for (let i = 0; i < groups.length; i++) {
    if (groups[i] && groups[i].url) fetchWatchlistGroupUrl(i);
  }
}

return {
  parseWatchlist, watchlistMatch, notifyWatchlistSpot, fetchAllWatchlistGroupsRemote,
  fetchWatchlistGroupUrl, _broadcastWatchlistGroups,
};
};
