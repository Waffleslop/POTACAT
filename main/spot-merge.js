// The merged spot list: one row per station and frequency across the sources, and the DX flag and park entity on each.
const DxRule = require('../lib/dx-rule'); // what counts as DX: another entity, or the operator's distance

module.exports = function startSpotMerge({
  ctyOwner, settingsOwner, resolveCallsign,
}) {
let settings = null;
let ctyDb = null;
ctyOwner.watch((db) => { ctyDb = db; });
settingsOwner.watch((s) => { settings = s; });

// Priority order for cross-source dedup. Same callsign + same kHz across these
// sources is the same activator; we collapse to one row whose `source` is the
// highest-priority hit (drives the badge color + bandspread color), with a
// `sources` array listing every source that reported it. Sources outside this
// map (rbn / pskr / freedv / net) pass through untouched — they're per-skimmer
// reception reports, not "the same spot from another spotter".
// gma sits just below wwff: it re-publishes WWFF/other spots, so when the same
// call+freq comes from both the dedicated WWFF/SOTA source and GMA, the native
// source stays primary and GMA is folded in as an additional `sources` entry.
const _DEDUPE_PRIORITY = { pota: 0, sota: 1, llota: 2, wwff: 3, parc: 4, gma: 5, cwspots: 6, dxc: 7 };

function dedupeCrossSource(spots) {
  const groups = new Map();
  const passthrough = [];
  for (const s of spots) {
    if (_DEDUPE_PRIORITY[s.source] == null) { passthrough.push(s); continue; }
    const fkhz = Math.round(parseFloat(s.frequency) || 0);
    const key = (s.callsign || '').toUpperCase() + '_' + fkhz;
    if (!key || fkhz === 0) { passthrough.push(s); continue; }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const collapsed = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      // Still tag with sources:[s.source] so renderer code has a single path.
      const s = group[0];
      collapsed.push(s.sources ? s : { ...s, sources: [s.source] });
      continue;
    }
    group.sort((a, b) => _DEDUPE_PRIORITY[a.source] - _DEDUPE_PRIORITY[b.source]);
    const sources = [];
    const seen = new Set();
    for (const s of group) {
      // Honor a pre-existing sources array (the POTA↔WWFF dual-park merge
      // already tags the survivor with ['pota','wwff']) so we don't drop the
      // WWFF tag when a DX/CW spot also matches the same call+freq.
      const tagged = Array.isArray(s.sources) && s.sources.length > 0 ? s.sources : [s.source];
      for (const src of tagged) {
        if (!seen.has(src)) { seen.add(src); sources.push(src); }
      }
    }
    // Clone the survivor so we don't mutate the source-of-truth arrays
    // (lastPotaSotaSpots / clusterSpots / cwSpots).
    const survivor = { ...group[0], sources };
    // Preserve secondary program references on the survivor so the log
    // dialog (and ADIF writer) can include them on a dual-program contact.
    // KK4DF report: K4FR was spotted on both POTA AND SOTA; without this,
    // the dedup kept only the POTA reference and the SOTA ref vanished.
    for (const s of group) {
      if (s.source === 'pota' && s.reference && !survivor.potaReference) survivor.potaReference = s.reference;
      if (s.source === 'sota' && s.reference && !survivor.sotaReference) survivor.sotaReference = s.reference;
      if (s.source === 'llota' && s.reference && !survivor.llotaReference) survivor.llotaReference = s.reference;
      if (s.source === 'wwff' && s.reference && !survivor.wwffReference) survivor.wwffReference = s.reference;
      // Park names too, for the info display in the log dialog.
      if (s.source === 'sota' && s.parkName && !survivor.sotaParkName) survivor.sotaParkName = s.parkName;
      if (s.source === 'llota' && s.parkName && !survivor.llotaParkName) survivor.llotaParkName = s.parkName;
      // CW speed lives only on RBN / cluster spots; a POTA survivor used to
      // drop it, so the WPM "Sync" (and auto-sync) had nothing to match on
      // the spots CW hunters work most (KE4WLE 2026-09-25).
      if (s.wpm && !survivor.wpm) survivor.wpm = s.wpm;
      // The POTA park's entity, when a cluster copy of the spot survives (#662).
      if (s.parkEntity && !survivor.parkEntity) survivor.parkEntity = s.parkEntity;
    }
    collapsed.push(survivor);
  }
  return [...passthrough, ...collapsed];
}

// The DX flag on every spot, every source (lib/dx-rule.js). Entities are
// cached per callsign: the merged list is rebuilt every couple of seconds.
const _dxEntityCache = new Map();
function dxEntityOf(call) {
  if (!ctyDb || !call) return '';
  const key = String(call).toUpperCase();
  if (_dxEntityCache.has(key)) return _dxEntityCache.get(key);
  if (_dxEntityCache.size > 5000) _dxEntityCache.clear();
  let name = '';
  try { const e = resolveCallsign(key, ctyDb); name = (e && e.name) || ''; } catch { /* unknown call */ }
  _dxEntityCache.set(key, name);
  return name;
}
function dxRuleOpts() {
  return { hfMi: settings.dxDistanceHf, vhfMi: settings.dxDistanceVhf };
}
// A cty.dat entity by its name (a POTA park's entity, lib/park-entity.js).
function ctyEntityByName(name) {
  if (!ctyDb || !name) return null;
  return ctyDb.entities.find((e) => e.name === name) || null;
}
function stampSpotDx(spots) {
  const myEntity = dxEntityOf(settings.myCallsign);
  const opts = dxRuleOpts();
  for (const sp of spots) {
    if (!sp || sp.source === 'net') continue;
    // A POTA activator signing his home call abroad is DX by the park (#662).
    const theirEntity = sp.parkEntity || dxEntityOf(sp.callsign);
    sp.isDx = DxRule.isDx({ myEntity, theirEntity, distanceMi: sp.distance, freqKhz: parseFloat(sp.frequency) }, opts);
  }
}
// Zones of a spot whose POTA park is in another entity than its call: the
// park entity's, not the home call's (#662).
function stampParkEntityZones(spots) {
  for (const sp of spots) {
    if (!sp || !sp.parkEntity) continue;
    const e = ctyEntityByName(sp.parkEntity);
    if (!e) continue;
    sp.cqZone = e.cqZone || null;
    sp.ituZone = e.ituZone || null;
  }
}

return {
  ctyEntityByName, dedupeCrossSource, stampSpotDx, stampParkEntityZones,
};
};
