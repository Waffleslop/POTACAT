// The worked roster (states and countries) and the worked tints on every map.
const fs = require('fs');
const path = require('path');
const WorkedRoster = require('../lib/worked-roster');
const GridState = require('../lib/grid-state');
const { freqToBand } = require('../lib/bands');

module.exports = function startWorkedRoster({
  settingsOwner, ctyOwner, serverOwner, appRoot, resolveCallsign, qrz, saveSettings, sendCatLog, currentWorkedQsos, dialHz,
  dialMode, getWindows,
}) {
let settings = null;
let ctyDb = null;
let remoteServer = null;
settingsOwner.watch((s) => { settings = s; });
ctyOwner.watch((db) => { ctyDb = db; });
serverOwner.watch((rs) => { remoteServer = rs; });

let workedRoster = WorkedRoster.empty(); // lib/worked-roster.js: states/entities × band × mode, worked + confirmed (pushed as 'worked-roster')

// --- Worked roster (WAS / worked-countries): built from the same entries as
// everything else that asks "have I worked this", so the tracker, the map
// tints and a decode's wanted badge can never disagree with the check mark.
function rosterEntityOf(call) {
  if (!ctyDb || !call) return '';
  const e = resolveCallsign(call, ctyDb);
  return e ? e.name : '';
}

function rebuildWorkedRoster() {
  try {
    workedRoster = WorkedRoster.build(currentWorkedQsos(), rosterEntityOf);
  } catch (err) {
    console.error('[Roster] worked roster build failed:', err.message);
    workedRoster = WorkedRoster.empty();
  }
  sendWorkedRoster();
}

/** Every window that draws a map with the worked tints, plus the main window. */
function workedOverlayWindows() {
  return getWindows().filter((w) => w && !w.isDestroyed());
}

function sendWorkedRoster() {
  for (const w of workedOverlayWindows()) w.webContents.send('worked-roster', workedRoster);
  sendWorkedOverlayToClients(); // the statuses ECHOCAT draws changed with the roster
}

// --- Worked overlay (map tints) state: main owns it, every map draws it ---
// settings.workedOverlayStates / Countries (F6 / F7 or the legend boxes),
// workedOverlayScope (F8), workedOverlayConfirmedOnly; band and mode follow
// the dial so the map answers "what can I work right now".
let _workedOverlayLastKey = '';
let _workedOverlayDialTimer = null;
let _workedOverlayGeo = null;

function workedOverlayState() {
  const o = workedOverlayOpts(dialHz() ? (freqToBand(dialHz() / 1e6) || '') : '', dialMode() || '');
  return {
    states: settings.workedOverlayStates === true,
    countries: settings.workedOverlayCountries === true,
    prefixes: settings.workedOverlayPrefixes === true, // F9: DXCC prefix labels (artemisstiles)
    scope: o.scope, confirmedOnly: o.confirmedOnly, band: o.band, mode: o.mode,
  };
}

function broadcastWorkedOverlayState(force) {
  const st = workedOverlayState();
  const key = JSON.stringify(st);
  if (!force && key === _workedOverlayLastKey) return;
  _workedOverlayLastKey = key;
  for (const w of workedOverlayWindows()) w.webContents.send('worked-overlay-state', st);
  sendWorkedOverlayToClients();
}

/**
 * ECHOCAT's copy (S2C worked-overlay): a device has no roster, so the shack
 * sends the STATUS of every state and DXCC entity under the current scope
 * (only the worked/confirmed ones — a few KB) plus the counts for the legend.
 */
function workedOverlayWebPayload() {
  const st = workedOverlayState();
  const opts = { scope: st.scope, band: st.band, mode: st.mode, confirmedOnly: st.confirmedOnly };
  const states = {};
  const countries = {};
  const stateKeys = WorkedRoster.US_STATES.concat(WorkedRoster.CA_PROVINCES).map((s) => s.code);
  for (const c of stateKeys) { const s = WorkedRoster.status(workedRoster, 'state', c, opts); if (s !== 'none') states[c] = s; }
  const ents = ctyDb ? ctyDb.entities.map((e) => e.name) : Object.keys((workedRoster && workedRoster.entities) || {});
  for (const n of ents) { const s = WorkedRoster.status(workedRoster, 'entity', n, opts); if (s !== 'none') countries[n] = s; }
  return {
    show: { states: st.states, countries: st.countries, prefixes: st.prefixes },
    scope: st.scope, band: st.band, mode: st.mode, confirmedOnly: st.confirmedOnly,
    states, countries,
    counts: {
      states: WorkedRoster.counts(workedRoster, 'state', WorkedRoster.US_STATES.map((s) => s.code), opts),
      countries: WorkedRoster.counts(workedRoster, 'entity', ents, opts),
    },
  };
}

function sendWorkedOverlayToClients() {
  if (!(remoteServer && typeof remoteServer.sendWorkedOverlay === 'function')) return;
  try { remoteServer.sendWorkedOverlay(workedOverlayWebPayload()); } catch (err) { console.error('[Map] worked-overlay push failed:', err.message); }
}

/** The dial moved or changed mode: re-push if the band or mode family changed (deduped, 400 ms). */
function workedOverlayFollowDial() {
  clearTimeout(_workedOverlayDialTimer);
  _workedOverlayDialTimer = setTimeout(() => { try { broadcastWorkedOverlayState(false); } catch {} }, 400);
}

function applyWorkedOverlayPatch(patch, origin) {
  const p = patch || {};
  let changed = false;
  if (typeof p.states === 'boolean' && settings.workedOverlayStates !== p.states) { settings.workedOverlayStates = p.states; changed = true; }
  if (typeof p.countries === 'boolean' && settings.workedOverlayCountries !== p.countries) { settings.workedOverlayCountries = p.countries; changed = true; }
  if (typeof p.prefixes === 'boolean' && settings.workedOverlayPrefixes !== p.prefixes) { settings.workedOverlayPrefixes = p.prefixes; changed = true; }
  if (typeof p.scope === 'string' && WorkedRoster.SCOPES.includes(p.scope) && settings.workedOverlayScope !== p.scope) { settings.workedOverlayScope = p.scope; changed = true; }
  if (typeof p.confirmedOnly === 'boolean' && settings.workedOverlayConfirmedOnly !== p.confirmedOnly) { settings.workedOverlayConfirmedOnly = p.confirmedOnly; changed = true; }
  if (!changed) { broadcastWorkedOverlayState(true); return; }
  try { saveSettings(settings); } catch (err) { console.error('[Map] worked overlay settings save failed:', err.message); }
  const st = workedOverlayState();
  sendCatLog(`[Map] Worked overlay: states ${st.states ? 'on' : 'off'}, countries ${st.countries ? 'on' : 'off'}, prefixes ${st.prefixes ? 'on' : 'off'}, scope ${st.scope}${st.confirmedOnly ? ' (confirmed only)' : ''}${origin ? ' — ' + origin : ''}`);
  broadcastWorkedOverlayState(true);
}

/**
 * The polygons (assets/geo, Natural Earth, public domain) plus a point for
 * every DXCC entity no polygon stands for (islands, bases), from cty.dat.
 * Read once, served to every map window on demand.
 */
function workedOverlayGeo() {
  if (_workedOverlayGeo) return _workedOverlayGeo;
  const dir = path.join(appRoot, 'assets', 'geo');
  const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (err) { sendCatLog(`[Map] Could not read ${f}: ${err.message}`); return null; } };
  const states = read('states.json');
  const countries = read('countries.json');
  const covered = new Set();
  for (const f of (countries && countries.features) || []) for (const n of (f.properties && f.properties.dxcc) || []) covered.add(n);
  const ents = ctyDb ? ctyDb.entities : [];
  const points = ents
    .filter((e) => !covered.has(e.name) && Number.isFinite(e.lat) && Number.isFinite(e.lon))
    .map((e) => ({ name: e.name, lat: e.lat, lon: e.lon }));
  // Every DXCC entity's main prefix at cty.dat's position for it: the
  // Prefixes labels (F9) on every map (artemisstiles 2026-10-31).
  const prefixLabels = ents
    .filter((e) => e.prefix && Number.isFinite(e.lat) && Number.isFinite(e.lon))
    .map((e) => ({ p: e.prefix, n: e.name, lat: e.lat, lon: e.lon }));
  _workedOverlayGeo = { states, countries, points, entityNames: ents.map((e) => e.name), prefixLabels };
  return _workedOverlayGeo;
}

/** A logged QSO just saved: fold it into the roster without a re-parse. */
function workedRosterAdd(call, entry) {
  try {
    WorkedRoster.addEntry(workedRoster, call, entry, rosterEntityOf(call));
    sendWorkedRoster();
  } catch (err) {
    console.error('[Roster] worked roster add failed:', err.message);
  }
}

/**
 * The scope every "is this state / country still wanted" answer uses:
 * settings.workedOverlayScope ('any' | 'band' | 'band-mode' | 'band-exact',
 * default band + award family, Casey 2026-10-23) and workedOverlayConfirmedOnly,
 * against the band and mode the caller is looking at (the dial for a decode,
 * the spot's own for a spot).
 */
function workedOverlayOpts(band, mode) {
  const scope = WorkedRoster.SCOPES.includes(settings.workedOverlayScope) ? settings.workedOverlayScope : 'band-mode';
  return { scope, band: band || '', mode: mode || '', confirmedOnly: settings.workedOverlayConfirmedOnly === true };
}

// QRZ lookups the state badge may spend on CQ callers whose grid does not
// settle the state (no grid, or a straddler): a handful a minute, cache-first,
// results land for the NEXT cycle. Never on a station that is not US/VE.
let _wasQrzBudgetAt = 0;
let _wasQrzBudget = 0;

/**
 * Decode enrichment for the worked-states / worked-countries overlays, run
 * from BOTH decode sites (single and multi-slice): r.wantedCountry, and for
 * a US/VE call r.state = {code, candidates, certain, source, wanted[],
 * allWanted} + r.wantedState (any candidate wanted: the badge). Hunt uses
 * GridState.huntMayAnswer (every candidate wanted, never a QRZ guess).
 */
function workedOverlayEnrichDecode(r, call, band, mode) {
  try {
    const opts = workedOverlayOpts(band, mode);
    if (r.entity) r.wantedCountry = WorkedRoster.isWanted(workedRoster, 'entity', r.entity, opts);
    if (!WorkedRoster.tracksEntity(r.entity)) return;
    const cached = qrz && qrz.cached ? qrz.cached(call) : undefined;
    const st = GridState.stateForDecode({ grid: r.grid, qrzState: cached && cached.state, entity: r.entity });
    if (st) {
      st.wanted = st.candidates.filter((c) => WorkedRoster.isWanted(workedRoster, 'state', c, opts));
      st.allWanted = st.wanted.length === st.candidates.length;
      r.state = st;
      r.wantedState = st.wanted.length > 0;
    }
    if (cached === undefined && settings.enableQrz && qrz && qrz.configured && /^CQ /i.test(r.text || '') && (!st || !st.certain)) {
      const now = Date.now();
      if (now - _wasQrzBudgetAt > 60000) { _wasQrzBudgetAt = now; _wasQrzBudget = 6; }
      if (_wasQrzBudget > 0) { _wasQrzBudget--; qrz.lookup(call).catch(() => {}); }
    }
  } catch (err) {
    console.error('[Roster] decode state enrichment failed:', err.message);
  }
}

// The roster as it is now, for main.js.
function currentWorkedRoster() { return workedRoster; }

return {
  rosterEntityOf, rebuildWorkedRoster, currentWorkedRoster, workedOverlayState, sendWorkedOverlayToClients,
  workedOverlayFollowDial, applyWorkedOverlayPatch, workedOverlayGeo, workedRosterAdd, workedOverlayOpts, workedOverlayEnrichDecode,
};
};
