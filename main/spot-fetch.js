// The program spots (POTA, SOTA, WWFF, LLOTA, WWBOTA, Tiles, GMA, PARC): fetch them all, fold one operator's several programs into one row.
const { createSpotSourceCache } = require('../lib/spot-source-cache');
const { fetchSpots: fetchPotaSpots } = require('../lib/pota');
const { fetchSpots: fetchSotaSpots } = require('../lib/sota');
const { fetchSpots: fetchWwffSpots } = require('../lib/wwff');
const { fetchSpots: fetchLlotaSpots } = require('../lib/llota');
const { fetchSpots: fetchWwbotaSpots, disconnect: wwbotaDisconnect } = require('../lib/wwbota');
const { fetchSpots: fetchGmaSpots } = require('../lib/gma');
const { fetchSpots: fetchParcSpots } = require('../lib/parc');
const { fetchSpots: fetchTilesSpots } = require('../lib/tiles');
const { parseWatchlist, watchlistMatch } = require('../lib/watchlist-rules');

module.exports = function startSpotFetch({
  windows, settingsOwner, sendCatLog, panadapterWantsSource, processPotaSpots, processSotaSpots, processWwffSpots, processLlotaSpots, processWwbotaSpots,
  processGmaSpots, processParcSpots, processTilesSpots, sendMergedSpots, currentWsjtx, scheduleWsjtxHighlights,
  notifyWatchlistSpot,
}) {
let win = null;
let settings = null;
windows.watch('main', (w) => { win = w; });
settingsOwner.watch((s) => { settings = s; });

// Tiles polling has its own cadence, decoupled from the user's spot-
// refresh interval — the tilesontheair.com operator foots the Supabase
// Edge Function bill, and aggregate POTACAT polling drove a quota
// incident on 2026-06-02. The new polite-poll discipline:
//
//   - **30 s base cadence** (was 20 s). Per the operator: anything 10-30 s
//     catches new spots well within their 30-min lifetime.
//   - **Incremental polls via `since`** — track the newest spot's created_at
//     and ask only for spots newer than that. Each response is ~empty most
//     of the time, which is what keeps total quota down.
//   - **Periodic full resync** every 10 polls (~5 min) replaces the cache
//     wholesale. Catches anything we missed during a brief network hiccup
//     and forgets stale entries beyond the 30-min window without needing
//     local TTL bookkeeping.
//   - **429 Retry-After** is honored — when the server tells us to back
//     off, we DON'T poll until the deadline, regardless of cadence. The
//     UI keeps serving the cached list during the pause.
//
// Per-instance budget at 30 s = 2 req/min worst case (full snapshot poll)
// or whatever Tiles' server-side throttle allows (currently 4 req/min/key).
// (KK4ODA 2026-06-02 follow-up.)
const TILES_POLL_MS = 30000;
const TILES_FULL_RESYNC_EVERY_POLLS = 10; // ~5 min at 30 s
let _tilesLastFetch = 0;
let _tilesCache = [];
let _tilesSinceTs = null;            // ISO of newest spot in cache
let _tilesPollsSinceFullSync = 0;
let _tilesBackoffUntil = 0;          // epoch ms; while now < this, skip fetch

let lastPotaSotaSpots = []; // cache of last fetched POTA+SOTA+WWFF+LLOTA+WWBOTA spots

const spotSourceCache = createSpotSourceCache({ log: (l) => sendCatLog(l) });

async function refreshSpots() {
  try {
    // A source fetches if either the table side wants it (settings.enableX)
    // or the panadapter has independently asked for it. Without the OR-in
    // there's no way to feed "DX on panadapter only / POTA on table only"
    // workflows (K0OTC 2026-04-30).
    const enablePota = settings.enablePota !== false || panadapterWantsSource('pota');
    const enableSota = settings.enableSota === true   || panadapterWantsSource('sota');
    const enableWwff = settings.enableWwff === true   || panadapterWantsSource('wwff');
    const enableLlota = settings.enableLlota === true || panadapterWantsSource('llota');
    // WWBOTA defaults ON (Casey 2026-06-01) — matches POTA. Users who don't
    // care about bunker spots can untick in Settings → Spots.
    const enableWwbota = settings.enableWwbota !== false || panadapterWantsSource('wwbota');
    const enableTiles = settings.enableTiles !== false || panadapterWantsSource('tiles');
    // GMA defaults OFF — opt-in, niche (mountain/summit) program. (Luk 2026-06-13.)
    const enableGma = settings.enableGma === true || panadapterWantsSource('gma');
    const enableParc = settings.enableParc === true || panadapterWantsSource('parc'); // default OFF, opt-in (N3FMC)

    // A failed fetch stands in with that source's last good list
    // (lib/spot-source-cache.js): one failed POTA fetch used to empty every
    // POTA row until the next good one (wayne 2026-10-31).
    const fetches = [];
    const keep = (name, p) => spotSourceCache.wrap(name, p);
    if (enablePota) fetches.push(keep('POTA', fetchPotaSpots().then(processPotaSpots)));
    if (enableSota) fetches.push(keep('SOTA', fetchSotaSpots().then(processSotaSpots)));
    if (enableWwff) fetches.push(keep('WWFF', fetchWwffSpots().then(processWwffSpots)));
    if (enableLlota) fetches.push(keep('LLOTA', fetchLlotaSpots().then(processLlotaSpots)));
    if (enableWwbota) fetches.push(keep('WWBOTA', fetchWwbotaSpots().then(processWwbotaSpots)));
    else wwbotaDisconnect(); // close the SSE stream when WWBOTA is off (idempotent)
    if (enableGma) fetches.push(keep('GMA', fetchGmaSpots().then(processGmaSpots)));
    if (enableParc) fetches.push(keep('PARC', fetchParcSpots().then(processParcSpots)));
    if (enableTiles) {
      // Tiles fetch with operator-friendly cadence + since-incremental
      // polling + 429 backoff. See TILES_POLL_MS comment block above
      // for the rationale.
      const now = Date.now();
      const dueByCadence = now - _tilesLastFetch >= TILES_POLL_MS;
      const inBackoff = now < _tilesBackoffUntil;
      if (dueByCadence && !inBackoff) {
        _tilesLastFetch = now;
        const isFullSync = !_tilesSinceTs
          || _tilesPollsSinceFullSync >= TILES_FULL_RESYNC_EVERY_POLLS;
        const tilesOpts = isFullSync ? {} : { since: _tilesSinceTs };
        fetches.push(
          fetchTilesSpots(tilesOpts)
            .then(processTilesSpots)
            .then((spots) => {
              if (isFullSync) {
                _tilesCache = spots;
                _tilesPollsSinceFullSync = 0;
              } else if (spots.length > 0) {
                // Merge new spots into cache, dedupe by call+freq+spotTime.
                // (processTilesSpots doesn't surface the API's row id, and
                // these three together are unique enough — same activator
                // re-spotting on the same freq at the same instant doesn't
                // happen.) Server only returns rows newer than _tilesSinceTs,
                // so collisions here are rare retries of in-flight spots.
                const keyOf = (s) => s.callsign + '|' + s.frequency + '|' + s.spotTime;
                const seen = new Set(_tilesCache.map(keyOf));
                const fresh = spots.filter((s) => !seen.has(keyOf(s)));
                _tilesCache = _tilesCache.concat(fresh);
              }
              // Drop spots older than 30 min — matches the server's own
              // active window so the cache doesn't grow unboundedly
              // between full resyncs.
              const ageCutoff = Date.now() - 30 * 60 * 1000;
              _tilesCache = _tilesCache.filter((s) => {
                const t = Date.parse(s.spotTime || '');
                return !isFinite(t) || t >= ageCutoff;
              });
              // Track newest seen for next `since`.
              for (const s of _tilesCache) {
                const t = s.spotTime;
                if (t && (!_tilesSinceTs || t > _tilesSinceTs)) _tilesSinceTs = t;
              }
              _tilesPollsSinceFullSync++;
              return _tilesCache;
            })
            .catch((err) => {
              if (err && err.name === 'TilesRateLimitError') {
                _tilesBackoffUntil = Date.now() + err.retryAfter * 1000;
                console.warn(`[Tiles] rate-limited; pausing polls for ${err.retryAfter}s (server Retry-After honored)`);
              } else if (err && err.message) {
                console.warn('[Tiles] fetch failed:', err.message);
              }
              return _tilesCache;
            })
        );
      } else {
        fetches.push(Promise.resolve(_tilesCache));
      }
    }

    const results = await Promise.allSettled(fetches);
    const allSpots = results
      .filter((r) => r.status === 'fulfilled')
      .flatMap((r) => r.value);

    // Cross-reference all program sources (POTA/SOTA/WWFF/LLOTA/Tiles):
    // when the same callsign appears at the same frequency from multiple
    // program APIs, that's one operator activating multiple programs at
    // once (very common — a park is often also a WWFF site, and lately
    // also a Tiles square). Collapse the duplicates into one row whose
    // primary `reference` is the highest-priority program's ref, with the
    // others decorated as <source>Reference / <source>ParkName.
    //
    // Priority order is "what the operator most likely cares about
    // logging first": POTA > SOTA > WWFF > LLOTA > Tiles. Adjust here
    // if community usage shifts. (Casey 2026-05-04.)
    // gma is last — as an aggregator it's the least-authoritative source for a
    // ref also reported by POTA/SOTA/WWFF, so a native program wins the primary
    // slot and GMA decorates as gmaReference. A GMA-only ref is still primary
    // (it's the only member of its group). (Luk 2026-06-13.)
    const PROGRAM_PRIORITY = ['pota', 'sota', 'wwff', 'llota', 'wwbota', 'tiles', 'parc', 'gma'];
    const SECONDARY_FIELDS = {
      pota: { ref: 'potaReference', name: 'potaParkName' },
      sota: { ref: 'sotaReference', name: 'sotaParkName' },
      wwff: { ref: 'wwffReference', name: 'wwffParkName' },
      llota: { ref: 'llotaReference', name: 'llotaParkName' },
      wwbota: { ref: 'wwbotaReference', name: 'wwbotaParkName' },
      tiles: { ref: 'tilesReference', name: 'tilesParkName' },
      parc: { ref: 'parcReference', name: 'parcParkName' },
      gma: { ref: 'gmaReference', name: 'gmaParkName' },
    };
    const programSpots = allSpots.filter(s => PROGRAM_PRIORITY.includes(s.source));
    const otherSpots = allSpots.filter(s => !PROGRAM_PRIORITY.includes(s.source));

    if (programSpots.length > 0) {
      const groups = new Map();
      for (const s of programSpots) {
        const key = (s.callsign || '').toUpperCase() + '|' + String(Math.round(parseFloat(s.frequency || 0)));
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(s);
      }
      const dropped = new Set();
      const merged = [];
      for (const group of groups.values()) {
        // Sort by priority — primary is the first program in the order
        group.sort((a, b) => PROGRAM_PRIORITY.indexOf(a.source) - PROGRAM_PRIORITY.indexOf(b.source));
        const primary = group[0];
        if (group.length > 1) {
          primary.sources = group.map(s => s.source);
          for (let i = 1; i < group.length; i++) {
            const sec = group[i];
            const fields = SECONDARY_FIELDS[sec.source];
            if (fields) {
              primary[fields.ref] = sec.reference;
              primary[fields.name] = sec.parkName || '';
            }
            dropped.add(sec);
          }
        }
        // Tiles spots can ALSO carry pota_ref/sota_ref baked into the API
        // payload itself (the Tiles back-end records the cross-program
        // tags on the spot). Fold those into `sources` too so badges
        // render correctly even when no separate POTA/SOTA fetch matched.
        if (primary.source === 'tiles') {
          if (primary.potaReference && !primary.sources) primary.sources = ['tiles', 'pota'];
          else if (primary.potaReference && primary.sources && !primary.sources.includes('pota')) primary.sources.push('pota');
          if (primary.sotaReference && !primary.sources) primary.sources = ['tiles', 'sota'];
          else if (primary.sotaReference && primary.sources && !primary.sources.includes('sota')) primary.sources.push('sota');
        }
        merged.push(primary);
      }
      // Anything we didn't drop made it into `merged`; otherSpots are
      // non-program (RBN/cluster/PSKR/etc.) which dedupe should leave alone.
      lastPotaSotaSpots = [...merged.filter(s => !dropped.has(s)), ...otherSpots];
    } else {
      lastPotaSotaSpots = allSpots;
    }

    sendMergedSpots();

    // Update WSJT-X callsign highlights with fresh activator list
    if (currentWsjtx() && currentWsjtx().connected && settings.wsjtxHighlight) {
      scheduleWsjtxHighlights();
    }

    // Watchlist notifications for POTA/SOTA spots (5-min dedup in notifyWatchlistSpot)
    const potaSotaWatchRules = parseWatchlist(settings.watchlist);
    if (potaSotaWatchRules.length > 0) {
      for (const spot of lastPotaSotaSpots) {
        if (watchlistMatch(potaSotaWatchRules, spot.callsign, spot.band, spot.mode, spot.locationDesc)) {
          notifyWatchlistSpot({
            callsign: spot.callsign,
            frequency: spot.frequency,
            mode: spot.mode,
            source: spot.source,
            reference: spot.reference,
            locationDesc: spot.locationDesc,
          });
        }
      }
    }

    // Report errors from rejected fetches
    const errors = results.filter((r) => r.status === 'rejected');
    if (errors.length > 0 && lastPotaSotaSpots.length === 0 && win && !win.isDestroyed()) {
      win.webContents.send('spots-error', errors[0].reason.message);
    }
  } catch (err) {
    if (win && !win.isDestroyed()) {
      win.webContents.send('spots-error', err.message);
    }
  }
}

// The list is replaced on every fetch: main.js asks for it each time.
function currentPotaSotaSpots() { return lastPotaSotaSpots; }

return { refreshSpots, currentPotaSotaSpots };
};
