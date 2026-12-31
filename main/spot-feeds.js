// The live spot feeds: DX cluster nodes, the CW club spotters and the Reverse Beacon Network.
const { eventStationGeo } = require('../lib/event-geo');
const { haversineDistanceMiles, bearing, gridToLatLon } = require('../lib/grid');
const ClusterNodeChoice = require('../lib/cluster-node-choice');
const { looksLikeCallsign: clusterCallsignOk, DxClusterClient } = require('../lib/dxcluster');
const { RbnClient } = require('../lib/rbn');
const InstallDefaults = require('../lib/install-defaults');
const { parseWatchlist, watchlistMatch } = require('../lib/watchlist-rules');

module.exports = function startSpotFeeds({
  windows, ctyOwner, serverOwner, settingsOwner, currentEvents, resolveCallsign, qrz, cwSpeeds, _SPOT_HISTORY_CAP, onAirCall, panadapterWantsSource,
  notifyWatchlistSpot, sendMergedSpots, sendPropStatus, updateRemoteSettings, saveSettings, sendCatLog,
}) {
let win = null;
let settings = null;
let ctyDb = null;
let remoteServer = null;
let logPopoutWin = null;
let clusterPopoutWin = null;
let propPopoutWin = null;
ctyOwner.watch((db) => { ctyDb = db; });
windows.watch('main', (w) => { win = w; });
windows.watch('log', (w) => { logPopoutWin = w; });
windows.watch('cluster', (w) => { clusterPopoutWin = w; });
windows.watch('prop', (w) => { propPopoutWin = w; });
serverOwner.watch((rs) => { remoteServer = rs; });
settingsOwner.watch((s) => { settings = s; });

let clusterSpots = []; // streaming DX cluster spots (FIFO, max 500)
let _dxcSpotHistory = [];
let _rbnSpotHistory = [];
let clusterFlushTimer = null; // throttle timer for cluster -> renderer updates
let cwSpotsClients = new Map(); // club -> DxClusterClient (one per checked club, or single for all)
let cwSpots = []; // streaming CW club spots (FIFO, max 500)
let cwSpotsFlushTimer = null; // throttle timer for CW spots -> renderer updates
let rbn = null;
let rbnSpots = []; // streaming RBN spots (FIFO, max 500)
let rbnFlushTimer = null; // throttle timer for RBN -> renderer updates
let rbnWatchSpots = []; // RBN spots for watchlist callsigns, merged into main table

// --- DX Cluster ---

const CLUSTER_PRESETS = [
  { name: 'W3LPL', host: 'w3lpl.net', port: 7373 },
  { name: 'VE7CC', host: 'dxc.ve7cc.net', port: 23 },
  { name: 'DXUSA', host: 'dxc.dxusa.net', port: 7373 },
  { name: 'NC7J', host: 'dxc.nc7j.com', port: 7373 },
  { name: 'K1TTT', host: 'k1ttt.net', port: 7373 },
  { name: 'W6CUA', host: 'w6cua.no-ip.org', port: 7300 },
  { name: 'G6NHU', host: 'dxspider.co.uk', port: 7300 },
  { name: 'EA4RCH', host: 'dxfun.com', port: 8000 },
  { name: 'EA2CW',  host: 'cluster.gautxori.com', port: 7373 },   // the renderer list had it since 28aecdf1; main's (auto-pick pool) did not
  { name: 'DA0BCC', host: 'dx.da0bcc.de', port: 7300 },
  { name: 'PI4CC', host: 'dxc.pi4cc.nl', port: 8000 },
  { name: 'WA9PIE', host: 'dxc.wa9pie.net', port: 7373 },
  { name: 'W0MU', host: 'dxc.w0mu.net', port: 7373 },
  { name: 'OH2AQ', host: 'oh2aq.kolumbus.fi', port: 8000 },
  { name: 'S50CLX', host: 's50clx.si', port: 41112 },
];

// --- CW Spots (CW club telnet spotters) ---

const CW_SPOTS_PRESETS = [
  { name: 'CW Club Spotter (all clubs)', host: 'rbn.telegraphy.de', port: 7000, postLogin: ['set/clubs', 'set/nodupes'] },
  { name: 'FOC Members', host: 'foc.dj1yfk.de', port: 7300, postLogin: [] },
  { name: 'FOC + Nominees', host: 'foc.dj1yfk.de', port: 7373, postLogin: [] },
];

// Clean up RBN-style comments for the Name column (strip redundant mode, reorder fields)
const CLUSTER_COMMENT_RE = /^(\S+)\s+(-?\d+)\s*dB\s+(?:(\d+)\s*WPM\s*)?(.*)$/i;
const MODE_KEYWORDS = /^(?:CW|SSB|USB|LSB|FM|AM|FT[48]|RTTY|PSK\d*|JS8)\b/i;
function formatClusterComment(comment) {
  if (!comment) return '';
  const m = comment.match(CLUSTER_COMMENT_RE);
  if (m) {
    // RBN-style: "CW 28 dB 29 WPM CQ" or "FT8 -12 dB CQ"
    const snr = m[2] + ' dB';
    const wpm = m[3] ? m[3] + ' WPM' : null;
    const type = (m[4] || '').trim().toUpperCase();
    const parts = [wpm, snr, type || null].filter(Boolean);
    return parts.join(' \u00b7 ');  // middle dot separator
  }
  // Not RBN format — strip leading mode keyword if present (e.g. "CW JN80oj -> FK85")
  const stripped = comment.replace(MODE_KEYWORDS, '').trim();
  if (stripped && stripped !== comment) {
    return stripped.replace(/->/g, '\u2192');  // arrow
  }
  return comment;
}

// Build a normalized spot from raw cluster data (shared by all cluster clients).
// Position lookup ladder, best→worst: event-station city (a tracked
// checklist event's tracking.items[].lat/lon — TERMINAL, see lib/event-geo.js)
// → QRZ grid (async, see refineClusterSpotWithQrz)
// → call-area centroid (large multi-area countries) → DXCC centroid (cty.dat).
// Without the call-area fallback all US DX spots stack at one Kansas pixel
// because cty.dat returns the same lat/lon for every US-prefix callsign;
// the call-area resolver spreads them across the 10 US regions and similar
// breakdowns for CA / JP / VK. K3SBP 2026-05-14.
function buildClusterSpot(raw, myPos, myEntity) {
  // Extract WPM from RBN-style comment (e.g. "CW 28 dB 29 WPM CQ")
  const wpmMatch = (raw.comment || '').match(/(\d+)\s*WPM/i);
  const spot = {
    source: 'dxc',
    callsign: raw.callsign,
    spotter: raw.spotter || '',
    spotterContinent: '',
    spotterCqZone: null,
    spotterItuZone: null,
    frequency: raw.frequency,
    freqMHz: raw.freqMHz,
    mode: raw.mode,
    reference: '',
    parkName: formatClusterComment(raw.comment || ''),
    locationDesc: '',
    distance: null,
    lat: null,
    lon: null,
    band: raw.band,
    spotTime: raw.spotTime,
    wpm: wpmMatch ? parseInt(wpmMatch[1], 10) : null,
    coordSource: null, // 'event' | 'qrz' | 'callarea' | 'cty' | null
  };

  if (ctyDb) {
    // Resolve the SPOTTER's continent / CQ zone / ITU zone so the renderer
    // can filter cluster spots by who heard them (F4HXJ 2026-05-15: an EU
    // operator doesn't care about spots only reported by AS stations —
    // they reflect propagation he can't use). Unknown spotters leave the
    // fields empty/null so the renderer passes them through.
    if (raw.spotter) {
      const sp = resolveCallsign(raw.spotter, ctyDb);
      if (sp) {
        spot.spotterContinent = sp.continent || '';
        spot.spotterCqZone = Number.isFinite(sp.cqZone) ? sp.cqZone : null;
        spot.spotterItuZone = Number.isFinite(sp.ituZone) ? sp.ituZone : null;
      }
    }

    const entity = resolveCallsign(raw.callsign, ctyDb);
    if (entity) {
      spot.locationDesc = entity.name;
      spot.continent = entity.continent || '';

      // Prefer call-area centroid for large countries. Falls back to cty.dat
      // DXCC centroid when the country isn't in CALL_AREA_COORDS.
      const areaCoords = getCallAreaCoords(raw.callsign, entity.name);
      if (areaCoords) {
        spot.lat = areaCoords.lat;
        spot.lon = areaCoords.lon;
        spot.coordSource = 'callarea';
        if (areaCoords.region) spot.locationDesc = `${entity.name} (${areaCoords.region})`;
      } else if (entity.lat != null && entity.lon != null) {
        spot.lat = entity.lat;
        spot.lon = entity.lon;
        spot.coordSource = 'cty';
      }

      // Distance/bearing — meaningful when we have call-area precision (intra-
      // country distances actually mean something) OR when the entity differs
      // from ours (cross-country DXCC distance). Skip the same-entity-with-
      // cty-centroid case because that's Kansas-to-Kansas zero-distance noise.
      if (spot.lat != null && myPos && (spot.coordSource === 'callarea' || entity !== myEntity)) {
        spot.distance = Math.round(haversineDistanceMiles(myPos.lat, myPos.lon, spot.lat, spot.lon));
        spot.bearing = Math.round(bearing(myPos.lat, myPos.lon, spot.lat, spot.lon));
      }
    }
  }

  // A special-event station is where its event says it is, for the event's
  // window: W6K is Oklahoma City for nine days in September, not the W6
  // call-area centroid and not the trustee's QRZ address. Applied last so
  // it wins, and refineClusterSpotWithQrz leaves an 'event' placement alone.
  // Not gated on opt-in — location is a fact about the station. Rovers
  // carry no coordinates and fall through to the ladder above.
  const geo = eventStationGeo(currentEvents(), raw.callsign);
  if (geo) {
    spot.lat = geo.lat;
    spot.lon = geo.lon;
    spot.coordSource = 'event';
    spot.locationDesc = geo.locationDesc;
    if (myPos) {
      spot.distance = Math.round(haversineDistanceMiles(myPos.lat, myPos.lon, geo.lat, geo.lon));
      spot.bearing = Math.round(bearing(myPos.lat, myPos.lon, geo.lat, geo.lon));
    }
  }

  return spot;
}

// Async refinement — upgrade a cluster spot's position from cty/call-area
// centroid to the actual operator grid via QRZ. K3SBP 2026-05-14: DX cluster
// spots only carry callsign + freq + comment on the wire, so the map view
// had nothing to plot against except centroids. With QRZ configured, every
// unique callsign gets one network lookup (subsequently cached), at low
// priority through lib/qrz.js's lookup queue. A call already in the cache is
// placed at once on the spot itself, and the caller's own flush carries it;
// a looked-up grid is written to the spot in getSpots() (clusterSpots, or
// cwSpots for CW Spots, #1061) and a 200 ms flush is scheduled. No-op when QRZ
// isn't configured or the user has it disabled — call-area fallback already
// provides reasonable map placement for the common large-country cases.
function refineClusterSpotWithQrz(rawCallsign, spot, myPos, getSpots = () => clusterSpots) {
  // 'event' is terminal: the club station's QRZ grid is somebody's house,
  // the event definition's city is where the station actually is.
  if (spot.coordSource === 'qrz' || spot.coordSource === 'event' || !qrz.configured || !settings.enableQrz) return;
  const place = (s, grid) => {
    const ll = gridToLatLon(grid);
    if (!ll) return false;
    s.lat = ll.lat;
    s.lon = ll.lon;
    s.coordSource = 'qrz';
    s.grid = grid;
    if (myPos) {
      s.distance = Math.round(haversineDistanceMiles(myPos.lat, myPos.lon, ll.lat, ll.lon));
      s.bearing = Math.round(bearing(myPos.lat, myPos.lon, ll.lat, ll.lon));
    }
    return true;
  };
  // Known call: place it now, no extra flush. A stream of known calls (CW
  // Spots, whose own flush is 2 s) would otherwise send the whole spot list
  // every 200 ms (#1062 review).
  const known = qrz.cached ? qrz.cached(rawCallsign) : undefined;
  if (known !== undefined) {
    if (known && known.grid) place(spot, known.grid);
    return;
  }
  qrz.lookup(rawCallsign, { priority: 'low' }).then((qrzResult) => { // spot placement: behind the operator's own lookups
    if (!qrzResult || !qrzResult.grid) return;
    // Find the spot in its list — it may have been deduped out by a newer
    // spot for the same callsign+band, in which case the newer spot will
    // pick up the cached QRZ grid on its own pass.
    const list = getSpots(); // the live array: cwSpots is reassigned when trimmed
    const s = list.find(x => x.callsign === rawCallsign && x.band === spot.band);
    if (!s || !place(s, qrzResult.grid)) return;
    // Short flush so the renderer gets the position update promptly. The
    // normal 2 s flush would still pick this up; 200 ms keeps the visible
    // marker jitter (centroid → actual grid) brief.
    if (!clusterFlushTimer) {
      clusterFlushTimer = setTimeout(() => {
        clusterFlushTimer = null;
        sendMergedSpots();
      }, 200);
    }
  }).catch(() => { /* lookup failures are non-fatal — spot keeps fallback coords */ });
}

let clusterClients = new Map(); // id -> { client, nodeConfig }

function sendClusterStatus() {
  const nodes = [];
  for (const [id, entry] of clusterClients) {
    nodes.push({ id, name: entry.nodeConfig.name, host: entry.nodeConfig.host, connected: entry.client.connected });
  }
  const s = { nodes };
  if (win && !win.isDestroyed()) win.webContents.send('cluster-status', s);
  // Mirror to the log pop-out so its "Spot this DX on the cluster" toggle
  // can show/hide in real time as cluster nodes connect/disconnect.
  if (logPopoutWin && !logPopoutWin.isDestroyed()) logPopoutWin.webContents.send('cluster-status', s);
  // Push cluster state to ECHOCAT phone
  if (remoteServer && remoteServer.running) {
    const anyConnected = nodes.some(n => n.connected);
    remoteServer.broadcastClusterState(anyConnected);
    updateRemoteSettings();
  }
}

function getClusterNodeList() {
  const nodes = [];
  for (const [id, entry] of clusterClients) {
    nodes.push({ id, name: entry.nodeConfig.name, host: entry.nodeConfig.host, connected: entry.client.connected });
  }
  return nodes;
}

// The Spots Source menu's cluster-node choice (LZ3AW item 1): ONE writer for
// the desktop menu and ECHOCAT. Turns a SAVED node on/off (lib/cluster-node-
// choice.js — max 3 on, never adds one), saves, reconnects when the cluster is
// on, and echoes the list to every surface so they agree.
function clusterNodeConnected(id) {
  const entry = clusterClients.get(id);
  return !!(entry && entry.client && entry.client.connected);
}
function pushClusterNodeChoices() {
  const list = ClusterNodeChoice.nodesForMenu(settings.clusterNodes, clusterNodeConnected);
  if (win && !win.isDestroyed()) win.webContents.send('cluster-node-choices', list);
  if (remoteServer && remoteServer.running) updateRemoteSettings();
}
function applyClusterNodeChoice(id, enabled, origin) {
  /** @type {{ nodes?: { id?: string, name?: string, host?: string }[], changed?: boolean, error?: string }} */
  const r = ClusterNodeChoice.setNodeEnabled(settings.clusterNodes || [], id, enabled);
  if (r.error) {
    pushClusterNodeChoices(); // put the asking surface back to the truth
    return { ok: false, error: r.error };
  }
  if (r.changed) {
    settings.clusterNodes = r.nodes;
    saveSettings(settings);
    const n = r.nodes.find((x) => String(x.id) === String(id));
    sendCatLog(`[cluster] ${n ? (n.name || n.host) : id} turned ${enabled ? 'on' : 'off'} from the ${origin} Source menu`);
    if (settings.enableCluster) connectCluster();
  }
  pushClusterNodeChoices();
  return { ok: true, nodes: ClusterNodeChoice.nodesForMenu(settings.clusterNodes, clusterNodeConnected) };
}

function sendClusterNodesToPopout() {
  if (clusterPopoutWin && !clusterPopoutWin.isDestroyed()) {
    clusterPopoutWin.webContents.send('cluster-popout-nodes', getClusterNodeList());
  }
}

function connectCluster() {
  // Disconnect all existing clients
  for (const [, entry] of clusterClients) {
    entry.client.disconnect();
    entry.client.removeAllListeners();
  }
  clusterClients.clear();
  clusterSpots = [];

  // Source fetches if either the table side wants it or the panadapter
  // has independently asked for it (Sync with Table View off + Cluster
  // checked under Settings → Panadapter & Bandscope). K0OTC 2026-04-30.
  const wantCluster = settings.enableCluster === true || panadapterWantsSource('dxc');
  if (!wantCluster || !settings.myCallsign) {
    sendClusterStatus();
    return;
  }
  // A public cluster login must be an actual callsign. POTACAT only checked
  // that the box was non-empty, so demo instances dialed KD4D's node as
  // "POTACAT-DEMO-1" and were refused on every one of thousands of attempts
  // (2026-08-04). Refuse locally and say why — never let the node find out.
  if (!clusterCallsignOk(settings.myCallsign)) {
    sendCatLog(`[cluster] Not connecting — "${settings.myCallsign}" is not a valid callsign. ` +
      'DX cluster nodes require a real callsign to log in. Set yours in Settings > Station.');
    sendClusterStatus();
    return;
  }

  // Migrate legacy settings if needed
  if (!settings.clusterNodes) {
    migrateClusterNodes();
  }
  // piAccess gate removed — CW keyer, JTCAT, and remote CW are now public
  if (!settings.piAccess) {
    settings.piAccess = true;
    saveSettings(settings);
  }

  const enabledNodes = (settings.clusterNodes || []).filter(n => n.enabled).slice(0, 3);
  if (enabledNodes.length === 0) {
    sendClusterStatus();
    return;
  }

  const myPos = gridToLatLon(settings.grid);
  const myEntity = (ctyDb && settings.myCallsign) ? resolveCallsign(settings.myCallsign, ctyDb) : null;

  for (const node of enabledNodes) {
    const client = new DxClusterClient();

    client.on('spot', (raw) => {
      // Filter beacon stations (/B suffix) unless user opted in
      if (!settings.showBeacons && /\/B$/i.test(raw.callsign)) return;

      const spot = buildClusterSpot(raw, myPos, myEntity);

      // Watchlist notification
      const watchRules = parseWatchlist(settings.watchlist);
      if (watchlistMatch(watchRules, raw.callsign, spot.band, raw.mode)) {
        notifyWatchlistSpot({
          callsign: raw.callsign,
          frequency: raw.frequency,
          mode: raw.mode,
          source: 'dxc',
          reference: '',
          locationDesc: spot.locationDesc,
        });
      }

      // Dedupe: keep only the latest spot per callsign+band (across all nodes)
      const idx = clusterSpots.findIndex(s => s.callsign === spot.callsign && s.band === spot.band);
      if (idx !== -1) clusterSpots.splice(idx, 1);
      if (spot.wpm && String(spot.mode || '').toUpperCase() === 'CW') cwSpeeds.note(spot.callsign, spot.frequency, spot.wpm);
      clusterSpots.push(spot);
      if (clusterSpots.length > 500) {
        clusterSpots = clusterSpots.slice(-500);
      }
      // Append to non-deduped history so the spot-history popover can show
      // prior spots from different nodes / earlier times.
      _dxcSpotHistory.push(spot);
      if (_dxcSpotHistory.length > _SPOT_HISTORY_CAP) {
        _dxcSpotHistory = _dxcSpotHistory.slice(-_SPOT_HISTORY_CAP);
      }

      if (!clusterFlushTimer) {
        clusterFlushTimer = setTimeout(() => {
          clusterFlushTimer = null;
          sendMergedSpots();
        }, 2000);
      }

      // Fire QRZ refinement — no-op when not configured; otherwise upgrades
      // this spot's lat/lon from centroid to the operator's actual grid as
      // soon as the lookup resolves (instant for cached calls).
      refineClusterSpotWithQrz(raw.callsign, spot, myPos);
    });

    client.on('line', (line) => {
      if (clusterPopoutWin && !clusterPopoutWin.isDestroyed()) {
        clusterPopoutWin.webContents.send('cluster-popout-line', { nodeId: node.id, line });
      }
    });

    client.on('status', (st) => {
      sendClusterStatus();
      sendClusterNodesToPopout();
      // A node POTACAT picked for the operator died: try another from the
      // list (never a node they chose — lib/install-defaults.js).
      if (st && st.gaveUp && node.auto) {
        const r = InstallDefaults.replaceDeadAutoNode(settings.clusterNodes, node.id, CLUSTER_PRESETS);
        if (r) {
          settings.clusterNodes = r.nodes;
          saveSettings(settings);
          sendCatLog(`[cluster] ${r.from} is not answering; trying ${r.to} instead (picked for you — choose your own in Settings > Spots)`);
          setImmediate(() => { disconnectCluster(); connectCluster(); });
        }
      }
    });

    client.connect({
      host: node.host,
      port: node.port,
      // Per-node login callsign override. Cluster nodes allow only ONE
      // connection per callsign, so an op who already feeds a node from their
      // primary logger under their base call needs POTACAT to log in under a
      // distinct SSID (e.g. WG9I-2) to run both at once. Blank = base call.
      // (WG9I 2026-06-13.)
      callsign: (node.loginCall && node.loginCall.trim()) || onAirCall(), // a leased station spots as its guest
      // Optional per-node password — for feeds that authenticate for real,
      // e.g. HamAlert's telnet cluster (hamalert.org:7300, HamAlert
      // username in loginCall + account password). Blank for normal nodes.
      // (G5HOW 2026-07-05.)
      password: node.password || '',
    });

    clusterClients.set(node.id, { client, nodeConfig: node });
  }
}

function disconnectCluster() {
  if (clusterFlushTimer) {
    clearTimeout(clusterFlushTimer);
    clusterFlushTimer = null;
  }
  for (const [, entry] of clusterClients) {
    entry.client.disconnect();
    entry.client.removeAllListeners();
  }
  clusterClients.clear();
  clusterSpots = [];
  sendClusterStatus();
}

// --- CW Spots connect/disconnect ---

function connectCwSpots() {
  disconnectCwSpots();
  const wantCwSpots = settings.enableCwSpots === true || panadapterWantsSource('cwspots');
  if (!wantCwSpots || !settings.myCallsign) return;
  // Same callsign gate as the DX cluster — these are public telnet nodes too.
  if (!clusterCallsignOk(settings.myCallsign)) {
    sendCatLog(`[CW Spots] Not connecting — "${settings.myCallsign}" is not a valid callsign.`);
    return;
  }
  const host = settings.cwSpotsHost || 'rbn.telegraphy.de';
  const port = settings.cwSpotsPort || 7000;
  const myPos = gridToLatLon(settings.grid);
  const myEntity = ctyDb ? resolveCallsign(settings.myCallsign, ctyDb) : null;
  const isMainServer = host === 'rbn.telegraphy.de';

  // One connection. The server has `set/clubs` (the filter the operator set on
  // its website, per login) and `set/raw`, and no per-club command: one login
  // per club got the same stream N times and loaded the server (DJ1YFK, #116).
  {
    const client = new DxClusterClient();
    const clubTag = 'CW';
    const postLogin = isMainServer ? ['set/clubs', 'set/nodupes'] : [];

    client.on('spot', (raw) => {
      // Filter by max WPM if configured
      const maxWpm = settings.cwSpotsMaxWpm || 0;
      if (maxWpm > 0) {
        const wpmMatch = (raw.comment || '').match(/(\d+)\s*WPM/i);
        if (wpmMatch && parseInt(wpmMatch[1], 10) > maxWpm) return;
      }
      const spot = buildClusterSpot(raw, myPos, myEntity);
      spot.source = 'cwspots';
      spot.cwClub = clubTag; // tag with club name for badge display
      if (spot.wpm) cwSpeeds.note(spot.callsign, spot.frequency, spot.wpm);
      // Dedup by callsign+band
      const idx = cwSpots.findIndex(s => s.callsign === spot.callsign && s.band === spot.band);
      if (idx !== -1) cwSpots.splice(idx, 1);
      cwSpots.push(spot);
      if (cwSpots.length > 500) cwSpots = cwSpots.slice(-500);
      if (!cwSpotsFlushTimer) {
        cwSpotsFlushTimer = setTimeout(() => {
          cwSpotsFlushTimer = null;
          sendMergedSpots();
        }, 2000);
      }
      // Same QRZ grid placement as DX Cluster spots (#1061): the shared qrz cache and lookup queue, low priority.
      refineClusterSpotWithQrz(raw.callsign, spot, myPos, () => cwSpots);
    });
    client.on('status', (s) => {
      sendCatLog(`[CW Spots] ${s.connected ? 'Connected to' : 'Disconnected from'} ${host}:${port}`);
      if (win && !win.isDestroyed()) win.webContents.send('cw-spots-status', s);
    });
    client.connect({ host, port, callsign: settings.myCallsign, postLogin });
    cwSpotsClients.set(clubTag, client);
  }
}

function disconnectCwSpots() {
  if (cwSpotsFlushTimer) { clearTimeout(cwSpotsFlushTimer); cwSpotsFlushTimer = null; }
  for (const [, client] of cwSpotsClients) {
    client.disconnect();
    client.removeAllListeners();
  }
  cwSpotsClients.clear();
  cwSpots = [];
}

// Migrate legacy clusterHost/clusterPort to clusterNodes array. No default
// host: an install that never chose a node gets an EMPTY list and is asked to
// pick, rather than being pointed at someone else's machine (KD4D 2026-08-04).
function migrateClusterNodes() {
  if (settings.clusterNodes) return;
  const host = settings.clusterHost;
  const port = settings.clusterPort || 7373;
  if (!host) {
    settings.clusterNodes = [];
    saveSettings(settings);
    return;
  }
  // Find matching preset
  const preset = CLUSTER_PRESETS.find(p => p.host === host && p.port === port);
  settings.clusterNodes = [{
    id: Date.now().toString(36),
    name: preset ? preset.name : host,
    host,
    port,
    enabled: true,
    preset: preset ? preset.name : null,
  }];
  saveSettings(settings);
}

// --- Call area coordinate lookup for large countries ---
// cty.dat gives one centroid per country — useless for plotting skimmers across the US/Canada/etc.
// This maps call area digits to approximate regional centroids.
const CALL_AREA_COORDS = {
  'United States': {
    '1': { lat: 42.5, lon: -72.0, region: 'New England' },
    '2': { lat: 41.0, lon: -74.0, region: 'NY/NJ' },
    '3': { lat: 40.0, lon: -76.5, region: 'PA/MD/DE' },
    '4': { lat: 34.0, lon: -84.0, region: 'Southeast' },
    '5': { lat: 32.0, lon: -97.0, region: 'South Central' },
    '6': { lat: 37.0, lon: -120.0, region: 'California' },
    '7': { lat: 43.0, lon: -114.0, region: 'Northwest' },
    '8': { lat: 40.5, lon: -82.5, region: 'MI/OH/WV' },
    '9': { lat: 41.5, lon: -88.0, region: 'IL/IN/WI' },
    '0': { lat: 41.0, lon: -97.0, region: 'Central' },
  },
  'Canada': {
    '1': { lat: 47.0, lon: -56.0, region: 'NL' },
    '2': { lat: 47.0, lon: -71.0, region: 'QC' },
    '3': { lat: 44.0, lon: -79.5, region: 'ON' },
    '4': { lat: 50.0, lon: -97.0, region: 'MB' },
    '5': { lat: 52.0, lon: -106.0, region: 'SK' },
    '6': { lat: 51.0, lon: -114.0, region: 'AB' },
    '7': { lat: 49.0, lon: -123.0, region: 'BC' },
    '9': { lat: 46.0, lon: -66.0, region: 'Maritimes' },
  },
  'Japan': {
    '1': { lat: 35.7, lon: 139.7, region: 'Kanto' },
    '2': { lat: 35.0, lon: 137.0, region: 'Tokai' },
    '3': { lat: 34.7, lon: 135.5, region: 'Kansai' },
    '4': { lat: 34.4, lon: 132.5, region: 'Chugoku' },
    '5': { lat: 33.8, lon: 133.5, region: 'Shikoku' },
    '6': { lat: 33.0, lon: 131.0, region: 'Kyushu' },
    '7': { lat: 39.0, lon: 140.0, region: 'Tohoku' },
    '8': { lat: 43.0, lon: 141.3, region: 'Hokkaido' },
    '9': { lat: 36.6, lon: 136.6, region: 'Hokuriku' },
    '0': { lat: 37.0, lon: 138.5, region: 'Shinetsu' },
  },
  'Australia': {
    '1': { lat: -35.3, lon: 149.1, region: 'ACT' },
    '2': { lat: -33.9, lon: 151.0, region: 'NSW' },
    '3': { lat: -37.8, lon: 145.0, region: 'VIC' },
    '4': { lat: -27.5, lon: 153.0, region: 'QLD' },
    '5': { lat: -34.9, lon: 138.6, region: 'SA' },
    '6': { lat: -31.9, lon: 115.9, region: 'WA' },
    '7': { lat: -42.9, lon: 147.3, region: 'TAS' },
    '8': { lat: -12.5, lon: 130.8, region: 'NT' },
  },
};

// Extract the call area digit from a callsign (first digit found)
function getCallAreaCoords(callsign, entityName) {
  const areaMap = CALL_AREA_COORDS[entityName];
  if (!areaMap) return null;
  const m = callsign.match(/(\d)/);
  if (!m) return null;
  return areaMap[m[1]] || null;
}

// --- Reverse Beacon Network ---
function sendRbnStatus(s) {
  if (win && !win.isDestroyed()) win.webContents.send('rbn-status', s);
  // Surface in the CAT log so users (and bug reports) can see whether
  // RBN actually connected. K3SBP 2026-05-25: sent CQ on CW, got picked
  // up by RBN's web view, but no spots in the iOS Prop tab — we couldn't
  // tell whether RBN was connected at all without this line.
  if (s && typeof s.connected === 'boolean') {
    sendCatLog(`[RBN] ${s.connected ? 'connected to' : 'disconnected from'} ${s.host || 'telnet.reversebeacon.net'}:${s.port || 7000}`);
  }
  sendPropStatus();
}

function sendRbnSpots() {
  if (win && !win.isDestroyed()) win.webContents.send('rbn-spots', rbnSpots);
  if (propPopoutWin && !propPopoutWin.isDestroyed()) propPopoutWin.webContents.send('rbn-spots', rbnSpots);
  // Mirror the full RBN array to ECHOCAT clients so the mobile Prop tab has
  // the same data the desktop popout sees. The existing `spots` channel only
  // carries the watchlist-matched subset, hence a dedicated message type.
  // (Gap 19.) Match broadcastSpots() — sendToClient() already guards on
  // readyState; gating on hasClient() here added an _authenticated check
  // that silently dropped on some auto-auth (no-token LAN) connections.
  if (remoteServer) {
    remoteServer.sendToClient({ type: 'rbn-prop-spots', spots: rbnSpots });
  }
  sendPropStatus();
}

function connectRbn() {
  if (rbn) {
    rbn.disconnect();
    rbn.removeAllListeners();
    rbn = null;
  }
  rbnSpots = [];

  // Auto-connect whenever a callsign is configured. RBN is the source of
  // truth for "where am I being heard" — gating it on a separate enableRbn
  // toggle meant a user who never flipped that toggle saw nothing in the
  // Propagation popout. K3SBP 2026-05-04: collect propagation passively
  // regardless of the popout being open. ~1–15 KB/s + light regex parse,
  // well below "major consumer".
  if (!onAirCall()) {
    sendRbnStatus({ connected: false });
    return;
  }

  rbn = new RbnClient();
  const myPos = gridToLatLon(settings.grid);

  rbn.on('cw-speed', (r) => cwSpeeds.note(r.callsign, r.freqKhz, r.wpm));
  rbn.on('spot', (raw) => {
    // Strip skimmer suffix (e.g. KM3T-# -> KM3T)
    const spotter = raw.spotter.replace(/-[#\d]+$/, '');
    // Visibility for "I sent CQ but the Prop tab is empty" — when the spot
    // arrives for the operator's own call we know the desktop received it
    // and forwarded; if there are no [RBN] heard lines after a CW session
    // the issue is upstream (no skimmer heard you), not POTACAT routing.
    if (onAirCall() && raw.callsign.toUpperCase() === onAirCall()) {
      sendCatLog(`[RBN] You were heard: ${spotter} ${raw.freqMHz.toFixed(3)} ${raw.mode || ''} ${raw.snr != null ? raw.snr + ' dB' : ''}`.replace(/\s+$/, ''));
    }

    const spot = {
      spotter,
      callsign: raw.callsign,
      frequency: raw.frequency,
      freqMHz: raw.freqMHz,
      mode: raw.mode,
      band: raw.band,
      snr: raw.snr,
      wpm: raw.wpm,
      type: raw.type,
      spotTime: raw.spotTime,
      lat: null,
      lon: null,
      distance: null,
      locationDesc: '',
    };

    // Resolve spotter's location via call area lookup, then cty.dat fallback
    if (ctyDb) {
      const entity = resolveCallsign(spotter, ctyDb);
      if (entity) {
        // Try call area coordinates first (much more precise for large countries)
        const areaCoords = getCallAreaCoords(spotter, entity.name);
        if (areaCoords) {
          spot.lat = areaCoords.lat;
          spot.lon = areaCoords.lon;
          spot.locationDesc = `${entity.name} — ${areaCoords.region}`;
        } else if (entity.lat != null && entity.lon != null) {
          spot.lat = entity.lat;
          spot.lon = entity.lon;
          spot.locationDesc = entity.name;
        }
        if (spot.lat != null && myPos) {
          spot.distance = Math.round(haversineDistanceMiles(myPos.lat, myPos.lon, spot.lat, spot.lon));
        }
      }
    }

    // Watchlist notification for RBN spots (skip self — own callsign is expected)
    const myCall = (settings.myCallsign || '').toUpperCase();
    const rbnWatchRules = parseWatchlist(settings.watchlist);
    if (watchlistMatch(rbnWatchRules, raw.callsign, spot.band, raw.mode) && raw.callsign.toUpperCase() !== myCall) {
      notifyWatchlistSpot({
        callsign: raw.callsign,
        frequency: raw.frequency,
        mode: raw.mode,
        source: 'rbn',
        reference: '',
        locationDesc: `spotted by ${spotter}`,
      });
    }

    rbnSpots.push(spot);
    if (rbnSpots.length > 500) {
      rbnSpots = rbnSpots.slice(-500);
    }

    // Add watchlist callsigns (not self) to main table as merged spots
    if (watchlistMatch(rbnWatchRules, raw.callsign, spot.band, raw.mode) && raw.callsign.toUpperCase() !== myCall) {
      // Resolve activator's location (not spotter's) for main table/map
      let actLat = null, actLon = null, actDist = null, actBearing = null, actLoc = '', actContinent = '';
      if (ctyDb) {
        const actEntity = resolveCallsign(raw.callsign, ctyDb);
        if (actEntity) {
          actLoc = actEntity.name;
          actContinent = actEntity.continent || '';
          if (actEntity.lat != null && actEntity.lon != null) {
            actLat = actEntity.lat;
            actLon = actEntity.lon;
            if (myPos) {
              actDist = Math.round(haversineDistanceMiles(myPos.lat, myPos.lon, actEntity.lat, actEntity.lon));
              actBearing = Math.round(bearing(myPos.lat, myPos.lon, actEntity.lat, actEntity.lon));
            }
          }
        }
      }
      const mainSpot = {
        source: 'rbn',
        callsign: raw.callsign,
        frequency: raw.frequency,
        freqMHz: raw.freqMHz,
        mode: raw.mode,
        band: raw.band,
        reference: '',
        parkName: `spotted by ${spotter} (${raw.snr} dB)`,
        locationDesc: actLoc,
        continent: actContinent,
        distance: actDist,
        bearing: actBearing,
        lat: actLat,
        lon: actLon,
        spotTime: raw.spotTime,
        spotter: spotter || '',
      };
      // Deduplicate: keep only the most recent spot per callsign+band
      rbnWatchSpots = rbnWatchSpots.filter(s =>
        !(s.callsign.toUpperCase() === raw.callsign.toUpperCase() && s.band === raw.band)
      );
      rbnWatchSpots.push(mainSpot);
      if (rbnWatchSpots.length > 50) rbnWatchSpots = rbnWatchSpots.slice(-50);
      // Non-deduped history for the spot-history popover (different reverse
      // beacons + spot times for the same call).
      _rbnSpotHistory.push({ ...mainSpot, spotter: raw.skimmer || raw.spotter || '' });
      if (_rbnSpotHistory.length > _SPOT_HISTORY_CAP) {
        _rbnSpotHistory = _rbnSpotHistory.slice(-_SPOT_HISTORY_CAP);
      }
    }

    // Throttle: flush to renderer at most once every 2s
    if (!rbnFlushTimer) {
      rbnFlushTimer = setTimeout(() => {
        rbnFlushTimer = null;
        sendRbnSpots();
        sendMergedSpots();
      }, 2000);
    }
  });

  rbn.on('status', (s) => {
    sendRbnStatus(s);
  });

  rbn.connect({
    host: 'telnet.reversebeacon.net',
    port: 7000,
    callsign: onAirCall(), // "where am I heard": the guest's call under a lease
    watchlist: settings.watchlist || '',
  });
}

function disconnectRbn() {
  if (rbnFlushTimer) {
    clearTimeout(rbnFlushTimer);
    rbnFlushTimer = null;
  }
  if (rbn) {
    rbn.disconnect();
    rbn.removeAllListeners();
    rbn = null;
  }
  rbnSpots = [];
  rbnWatchSpots = [];
  sendRbnStatus({ connected: false });
}

// The lists and the client as they are now, for main.js.
function currentClusterSpots() { return clusterSpots; }
function currentCwSpots() { return cwSpots; }
function currentRbnSpots() { return rbnSpots; }
function currentRbnWatchSpots() { return rbnWatchSpots; }
function rbnClient() { return rbn; }
function dxcSpotHistory() { return _dxcSpotHistory; }
function rbnSpotHistory() { return _rbnSpotHistory; }
function clearRbnSpots() { rbnSpots = []; }

return {
  CLUSTER_PRESETS, clusterClients, cwSpotsClients, sendClusterStatus, getClusterNodeList, clusterNodeConnected, pushClusterNodeChoices,
  applyClusterNodeChoice, connectCluster, disconnectCluster, connectCwSpots, disconnectCwSpots, migrateClusterNodes, getCallAreaCoords,
  sendRbnStatus, sendRbnSpots, connectRbn, disconnectRbn, clearRbnSpots,
  currentClusterSpots, currentCwSpots, currentRbnSpots, currentRbnWatchSpots, rbnClient, dxcSpotHistory, rbnSpotHistory,
};
};
