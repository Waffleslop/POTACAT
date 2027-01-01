const { gridToLatLon, haversineDistanceMiles, bearing } = require('../lib/grid');
const { freqToBand } = require('../lib/bands');
const ParkEntity = require('../lib/park-entity');
const { dxccCodeForEntity } = require('../lib/dxcc-codes');
const { fetchSummitCoordsBatch, latestSpotPerActivator: latestSotaSpotPerActivator, summitCache, getAssociationName } = require('../lib/sota');
const LogFreqField = require('../lib/log-freq-field');
const { parseFreqKhz: parseTilesFreqKhz } = require('../lib/tiles');

module.exports = function startSpotProcessing({
  ctyOwner, settingsOwner, _potaSpotIds, _potaSpotHistory, _SPOT_HISTORY_CAP, resolveCallsign, ctyEntityByName, _wwffSpotIds, _wwffSpotHistory,
}) {
let settings = null;
let ctyDb = null;
ctyOwner.watch((db) => { ctyDb = db; });
settingsOwner.watch((s) => { settings = s; });

// --- Spot processing ---

// POTA spots sometimes arrive with an empty mode field (the spotter omitted it,
// or the spot came from an auto-spotting source). The mode is frequently still
// present in the free-text comment — backfill from there. K3SBP 2026-05-14.
const COMMENT_MODE_RE = /\b(FT8|FT4|JS8|RTTY|PSK31|PSK63|PSK|SSTV|CW|SSB|USB|LSB|FM|AM)\b/i;
function inferModeFromComment(comment) {
  const m = (comment || '').match(COMMENT_MODE_RE);
  if (!m) return '';
  const mode = m[1].toUpperCase();
  if (mode === 'USB' || mode === 'LSB') return 'SSB';
  return mode;
}
function processPotaSpots(raw) {
  // Snapshot raw spots into the rolling history buffer (deduped by spotId)
  // before any per-callsign+band dedupe collapses them down to one row each.
  for (const s of raw) {
    const id = 'pota:' + (s.spotId != null
      ? s.spotId
      : (s.activator || '') + '|' + s.frequency + '|' + s.spotTime + '|' + (s.spotter || ''));
    if (_potaSpotIds.has(id)) continue;
    _potaSpotIds.add(id);
    _potaSpotHistory.push({
      _key: id,
      callsign: s.activator || '',
      reference: s.reference || '',
      frequency: s.frequency,
      mode: (s.mode || '').toUpperCase() || inferModeFromComment(s.comments),
      spotter: s.spotter || '',
      comments: s.comments || '',
      source: 'pota',
      spotTime: s.spotTime || '',
    });
  }
  if (_potaSpotHistory.length > _SPOT_HISTORY_CAP) {
    const dropped = _potaSpotHistory.splice(0, _potaSpotHistory.length - _SPOT_HISTORY_CAP);
    for (const e of dropped) _potaSpotIds.delete(e._key);
  }

  const myPos = gridToLatLon(settings.grid);
  const all = raw.map((s) => {
    const freqMHz = parseFloat(s.frequency) / 1000; // API gives kHz
    let distance = null;
    if (myPos) {
      let spotLat = parseFloat(s.latitude);
      let spotLon = parseFloat(s.longitude);
      if (isNaN(spotLat) || isNaN(spotLon)) {
        const grid = s.grid6 || s.grid4;
        const pos = grid ? gridToLatLon(grid) : null;
        if (pos) { spotLat = pos.lat; spotLon = pos.lon; }
      }
      if (!isNaN(spotLat) && !isNaN(spotLon)) {
        distance = Math.round(haversineDistanceMiles(myPos.lat, myPos.lon, spotLat, spotLon));
      }
    }
    // Resolve lat/lon for map plotting
    let lat = parseFloat(s.latitude);
    let lon = parseFloat(s.longitude);
    if (isNaN(lat) || isNaN(lon)) {
      const grid = s.grid6 || s.grid4;
      const pos = grid ? gridToLatLon(grid) : null;
      if (pos) { lat = pos.lat; lon = pos.lon; }
      else { lat = null; lon = null; }
    }

    // Resolve continent from cty.dat
    const callsign = s.activator || s.callsign || '';
    let continent = '';
    let parkEntity = '';
    if (ctyDb && callsign) {
      const entity = resolveCallsign(callsign, ctyDb);
      if (entity) continent = entity.continent || '';
      // A home call signed in a park abroad: the park's entity (#662).
      parkEntity = ParkEntity.parkEntityOverride(entity ? entity.name : '', ParkEntity.potaParkEntity(s.reference, s.locationDesc), dxccCodeForEntity);
      const pe = parkEntity ? ctyEntityByName(parkEntity) : null;
      if (pe) continent = pe.continent || continent;
    }

    let spotBearing = null;
    if (myPos && lat != null && lon != null) {
      spotBearing = Math.round(bearing(myPos.lat, myPos.lon, lat, lon));
    }

    return {
      source: 'pota',
      callsign,
      frequency: s.frequency,
      freqMHz,
      mode: (s.mode || '').toUpperCase() || inferModeFromComment(s.comments),
      reference: s.reference || '',
      parkName: s.name || s.parkName || '',
      locationDesc: s.locationDesc || '',
      // Where the activator says they ARE ("US-UT"), which a self-spot must
      // send: for a park across several states it answers "which state?"
      // (spotParkState). The park's own locationDesc lists them all.
      locationCode: /^[A-Z]{2}-[A-Z0-9]{1,3}$/i.test(String(s.locationCode || '')) ? String(s.locationCode).toUpperCase() : '',
      distance,
      bearing: spotBearing,
      lat,
      lon,
      band: freqToBand(freqMHz),
      spotTime: s.spotTime || '',
      continent,
      // Set only when the park lies in another DXCC entity than the call.
      parkEntity,
      comments: s.comments || '',
      spotter: s.spotter || '', // #1418: the Spotter column
      count: typeof s.count === 'number' ? s.count : null,
      wpm: (() => { const m = (s.comments || '').match(/(\d+)\s*WPM/i); return m ? parseInt(m[1], 10) : null; })(),
    };
  });
  // Dedupe: keep latest spot per callsign+band (allows multi-band activations)
  const seen = new Map();
  for (const s of all) { seen.set(s.callsign + '_' + s.band, s); }
  return [...seen.values()];
}

async function processSotaSpots(raw) {
  const myPos = gridToLatLon(settings.grid);

  // New API: summitCode is full ref "W7A/PE-097", split into assoc/code for coord lookup
  const spotsWithSplit = raw.map(s => {
    const ref = s.summitCode || '';
    const slashIdx = ref.indexOf('/');
    return {
      ...s,
      _ref: ref,
      associationCode: slashIdx > 0 ? ref.slice(0, slashIdx) : '',
      _summitCode: slashIdx > 0 ? ref.slice(slashIdx + 1) : ref,
    };
  });

  // Batch-fetch summit coordinates (cached across refreshes)
  await fetchSummitCoordsBatch(spotsWithSplit.map(s => ({
    associationCode: s.associationCode,
    summitCode: s._summitCode,
  })));

  // Skip spots with no frequency (pre-announced activations with no QRG),
  // then keep each activator's newest spot: a QSY to another band replaces
  // the old row (lib/sota.js latestSpotPerActivator).
  const withFreq = spotsWithSplit.filter((s) => {
    const f = parseFloat(s.frequency);
    return !isNaN(f) && f > 0;
  });
  const all = latestSotaSpotPerActivator(withFreq).map((s) => {
    const freqMHz = parseFloat(s.frequency);
    const freqKHz = LogFreqField.exactKhzText(freqMHz * 1000); // SOTA gives MHz: kHz to the hertz, 7.0355 is 7035.5 (#794)
    const ref = s._ref;
    const assoc = s.associationCode;

    // Look up cached summit coordinates
    const coords = ref ? summitCache.get(ref) : null;
    const lat = coords ? coords.lat : null;
    const lon = coords ? coords.lon : null;

    let distance = null;
    if (myPos && lat != null && lon != null) {
      distance = Math.round(haversineDistanceMiles(myPos.lat, myPos.lon, lat, lon));
    }

    // Resolve continent from cty.dat
    const callsign = s.activatorCallsign || '';
    let continent = '';
    if (ctyDb && callsign) {
      const entity = resolveCallsign(callsign, ctyDb);
      if (entity) continent = entity.continent || '';
    }

    let spotBearing = null;
    if (myPos && lat != null && lon != null) {
      spotBearing = Math.round(bearing(myPos.lat, myPos.lon, lat, lon));
    }

    return {
      source: 'sota',
      callsign,
      frequency: String(freqKHz),
      freqMHz,
      mode: (s.mode || '').toUpperCase(),
      reference: ref,
      parkName: s.summitName || s.summitDetails || '',
      locationDesc: getAssociationName(assoc),
      distance,
      bearing: spotBearing,
      lat,
      lon,
      band: freqToBand(freqMHz),
      spotTime: s.timeStamp || '',
      continent,
      // SOTAwatch's `callsign` is the POSTER; the activator is activatorCallsign.
      spotter: (s.callsign || '').toUpperCase(),
    };
  });
  return all;
}

function processWwffSpots(raw) {
  // Mirror processPotaSpots — snapshot raw WWFF spots into history before
  // dedupe collapses them. WWFF has no spotId so we build a composite key
  // from activator + freq + spot_time.
  for (const s of raw) {
    const id = 'wwff:' + (s.activator || '') + '|' + s.frequency_khz + '|' + s.spot_time + '|' + (s.spotter || '');
    if (_wwffSpotIds.has(id)) continue;
    _wwffSpotIds.add(id);
    const spotTimeIso = s.spot_time ? new Date(s.spot_time * 1000).toISOString() : '';
    _wwffSpotHistory.push({
      _key: id,
      callsign: s.activator || '',
      reference: s.reference || '',
      frequency: String(s.frequency_khz),
      mode: (s.mode || '').toUpperCase(),
      spotter: s.spotter || '',
      comments: s.comments || '',
      source: 'wwff',
      spotTime: spotTimeIso,
    });
  }
  if (_wwffSpotHistory.length > _SPOT_HISTORY_CAP) {
    const dropped = _wwffSpotHistory.splice(0, _wwffSpotHistory.length - _SPOT_HISTORY_CAP);
    for (const e of dropped) _wwffSpotIds.delete(e._key);
  }

  const myPos = gridToLatLon(settings.grid);
  const all = raw.map((s) => {
    const freqKhz = s.frequency_khz;
    const freqMHz = freqKhz / 1000;
    const callsign = s.activator || '';
    const lat = s.latitude != null ? parseFloat(s.latitude) : null;
    const lon = s.longitude != null ? parseFloat(s.longitude) : null;

    let distance = null;
    if (myPos && lat != null && lon != null && !isNaN(lat) && !isNaN(lon)) {
      distance = Math.round(haversineDistanceMiles(myPos.lat, myPos.lon, lat, lon));
    }

    let continent = '', wwffLocationDesc = '';
    if (ctyDb && callsign) {
      const entity = resolveCallsign(callsign, ctyDb);
      if (entity) {
        continent = entity.continent || '';
        wwffLocationDesc = entity.name || '';
      }
    }

    let spotBearing = null;
    if (myPos && lat != null && lon != null && !isNaN(lat) && !isNaN(lon)) {
      spotBearing = Math.round(bearing(myPos.lat, myPos.lon, lat, lon));
    }

    // Convert Unix timestamp to ISO string
    let spotTime = '';
    if (s.spot_time) {
      spotTime = new Date(s.spot_time * 1000).toISOString();
    }

    return {
      source: 'wwff',
      callsign,
      frequency: String(freqKhz),
      freqMHz,
      mode: (s.mode || '').toUpperCase(),
      reference: s.reference || '',
      parkName: s.reference_name || '',
      locationDesc: wwffLocationDesc,
      distance,
      bearing: spotBearing,
      lat: (lat != null && !isNaN(lat)) ? lat : null,
      lon: (lon != null && !isNaN(lon)) ? lon : null,
      band: freqToBand(freqMHz),
      spotTime,
      continent,
      spotter: s.spotter || '', // #1418
    };
  });
  // Dedupe: keep latest spot per callsign+band (allows multi-band activations)
  const seen = new Map();
  for (const s of all) { seen.set(s.callsign + '_' + s.band, s); }
  return [...seen.values()];
}

// GMA (Global Mountain Activity). lib/gma.js normalizes the cqgma.org feed
// into the same WWFF-style records this consumes, so the mapping mirrors
// processWwffSpots. GMA re-publishes WWFF/other spots alongside its own
// references; cross-source dedupe (gma in _DEDUPE_PRIORITY + PROGRAM_PRIORITY)
// collapses overlaps with the dedicated WWFF/SOTA sources. (Luk 2026-06-13.)
function processGmaSpots(raw) {
  const myPos = gridToLatLon(settings.grid);
  const all = raw.map((s) => {
    const freqKhz = s.frequency_khz;
    const freqMHz = freqKhz / 1000;
    const callsign = s.activator || '';
    const lat = s.latitude != null ? parseFloat(s.latitude) : null;
    const lon = s.longitude != null ? parseFloat(s.longitude) : null;
    const haveLatLon = lat != null && lon != null && !isNaN(lat) && !isNaN(lon);

    let distance = null, spotBearing = null;
    if (myPos && haveLatLon) {
      distance = Math.round(haversineDistanceMiles(myPos.lat, myPos.lon, lat, lon));
      spotBearing = Math.round(bearing(myPos.lat, myPos.lon, lat, lon));
    }

    let continent = '', gmaLocationDesc = '';
    if (ctyDb && callsign) {
      const entity = resolveCallsign(callsign, ctyDb);
      if (entity) {
        continent = entity.continent || '';
        gmaLocationDesc = entity.name || '';
      }
    }

    const spotTime = s.spot_time ? new Date(s.spot_time * 1000).toISOString() : '';

    return {
      source: 'gma',
      callsign,
      frequency: String(freqKhz),
      freqMHz,
      mode: (s.mode || '').toUpperCase(),
      reference: s.reference || '',
      parkName: s.reference_name || '',
      locationDesc: gmaLocationDesc,
      distance,
      bearing: spotBearing,
      lat: haveLatLon ? lat : null,
      lon: haveLatLon ? lon : null,
      band: freqToBand(freqMHz),
      spotTime,
      continent,
      spotter: s.spotter || '',
    };
  });
  // Dedupe: keep latest spot per callsign+band (allows multi-band activations)
  const seen = new Map();
  for (const s of all) { seen.set(s.callsign + '_' + s.band, s); }
  return [...seen.values()];
}

// PARC (Protected Area Radio Community) — same WWFF-shaped intermediate as
// GMA, one function apart so per-program tweaks never tangle.
function processParcSpots(raw) {
  const myPos = gridToLatLon(settings.grid);
  const all = raw.map((s) => {
    const freqKhz = s.frequency_khz;
    const freqMHz = freqKhz / 1000;
    const callsign = s.activator || '';
    const lat = s.latitude != null ? parseFloat(s.latitude) : null;
    const lon = s.longitude != null ? parseFloat(s.longitude) : null;
    const haveLatLon = lat != null && lon != null && !isNaN(lat) && !isNaN(lon);

    let distance = null, spotBearing = null;
    if (myPos && haveLatLon) {
      distance = Math.round(haversineDistanceMiles(myPos.lat, myPos.lon, lat, lon));
      spotBearing = Math.round(bearing(myPos.lat, myPos.lon, lat, lon));
    }

    let continent = '', parcLocationDesc = '';
    if (ctyDb && callsign) {
      const entity = resolveCallsign(callsign, ctyDb);
      if (entity) {
        continent = entity.continent || '';
        parcLocationDesc = entity.name || '';
      }
    }

    const spotTime = s.spot_time ? new Date(s.spot_time * 1000).toISOString() : '';

    return {
      source: 'parc',
      callsign,
      frequency: String(freqKhz),
      freqMHz,
      mode: (s.mode || '').toUpperCase(),
      reference: s.reference || '',
      parkName: s.reference_name || '',
      locationDesc: parcLocationDesc,
      distance,
      bearing: spotBearing,
      lat: haveLatLon ? lat : null,
      lon: haveLatLon ? lon : null,
      band: freqToBand(freqMHz),
      spotTime,
      continent,
      spotter: s.spotter || '',
    };
  });
  // Dedupe: keep latest spot per callsign+band (allows multi-band activations)
  const seen = new Map();
  for (const s of all) { seen.set(s.callsign + '_' + s.band, s); }
  return [...seen.values()];
}

// Tiles API spot envelope:
//   { id, call_sign, frequency, mode, maidenhead_grid, latitude, longitude,
//     notes, pota_ref, sota_ref, created_at }
// Activation reference IS the maidenhead grid (no separate "tile id").
// Spots can also carry pota_ref / sota_ref for cross-program activations.
// `raw` is the full current snapshot — POTACAT replaces its Tiles list with it.
function processTilesSpots(raw) {
  if (!Array.isArray(raw)) return [];
  const myPos = gridToLatLon(settings.grid);
  return raw.map((s) => {
    const freqKhz = parseTilesFreqKhz(s.frequency);
    const freqMHz = freqKhz / 1000;
    const callsign = s.call_sign || '';
    const grid = s.maidenhead_grid || '';
    const lat = (s.latitude != null && !isNaN(parseFloat(s.latitude))) ? parseFloat(s.latitude) : null;
    const lon = (s.longitude != null && !isNaN(parseFloat(s.longitude))) ? parseFloat(s.longitude) : null;

    let distance = null;
    if (myPos && lat != null && lon != null) {
      distance = Math.round(haversineDistanceMiles(myPos.lat, myPos.lon, lat, lon));
    }

    let continent = '', locationDesc = '';
    if (ctyDb && callsign) {
      const entity = resolveCallsign(callsign, ctyDb);
      if (entity) {
        continent = entity.continent || '';
        locationDesc = entity.name || '';
      }
    }

    let spotBearing = null;
    if (myPos && lat != null && lon != null) {
      spotBearing = Math.round(bearing(myPos.lat, myPos.lon, lat, lon));
    }

    return {
      source: 'tiles',
      callsign,
      frequency: String(freqKhz),
      freqMHz,
      mode: (s.mode || '').toUpperCase(),
      reference: grid,        // activation ref IS the grid square
      parkName: '',           // no separate tile name
      grid,                   // also surfaced for the map / grid column
      // Cross-program tags so the table can show "POTA US-9787" alongside
      // a Tiles spot when the activator is also doing POTA.
      potaReference: s.pota_ref || '',
      sotaReference: s.sota_ref || '',
      locationDesc,
      distance,
      bearing: spotBearing,
      lat, lon,
      band: freqToBand(freqMHz),
      spotTime: s.created_at || '',
      continent,
      comments: s.notes || '',
    };
  });
}

function processLlotaSpots(raw) {
  const myPos = gridToLatLon(settings.grid);
  const all = raw.filter(s => s.is_active !== false).map((s) => {
    // Frequency may be kHz (14250) or MHz (14.250) — normalize
    let freqNum = typeof s.frequency === 'string' ? parseFloat(s.frequency) : (s.frequency || 0);
    let freqMHz = freqNum >= 1000 ? freqNum / 1000 : freqNum;
    let freqKhz = LogFreqField.exactKhzText(freqNum >= 1000 ? freqNum : freqNum * 1000); // to the hertz (#794)

    const callsign = s.callsign || '';

    // No lat/lon in LLOTA API — resolve approximate location from cty.dat
    let lat = null, lon = null, continent = '', ctyName = '';
    if (ctyDb && callsign) {
      const entity = resolveCallsign(callsign, ctyDb);
      if (entity) {
        continent = entity.continent || '';
        ctyName = entity.name || '';
        lat = entity.lat != null ? entity.lat : null;
        lon = entity.lon != null ? entity.lon : null;
      }
    }
    // Prefer country_name from LLOTA API, fall back to cty.dat entity name
    const locationDesc = s.country_name || ctyName;

    let distance = null;
    if (myPos && lat != null && lon != null) {
      distance = Math.round(haversineDistanceMiles(myPos.lat, myPos.lon, lat, lon));
    }

    let spotBearing = null;
    if (myPos && lat != null && lon != null) {
      spotBearing = Math.round(bearing(myPos.lat, myPos.lon, lat, lon));
    }

    // Use updated_at or created_at for spot time
    let spotTime = '';
    if (s.updated_at) {
      spotTime = s.updated_at.endsWith('Z') ? s.updated_at : s.updated_at + 'Z';
    } else if (s.created_at) {
      spotTime = s.created_at.endsWith('Z') ? s.created_at : s.created_at + 'Z';
    }

    return {
      source: 'llota',
      callsign,
      frequency: String(freqKhz),
      freqMHz,
      mode: (s.mode || '').toUpperCase(),
      reference: s.reference || '',
      parkName: s.reference_name || '',
      locationDesc,
      distance,
      bearing: spotBearing,
      lat,
      lon,
      band: freqToBand(freqMHz),
      spotTime,
      continent,
    };
  });
  // Dedupe: keep latest spot per callsign+band (allows multi-band activations)
  const seen = new Map();
  for (const s of all) { seen.set(s.callsign + '_' + s.band, s); }
  return [...seen.values()];
}

// WWBOTA — Worldwide Bunkers on the Air. Each spot carries an array of
// `references` (multiple bunkers per activation is common — n-fer is
// the norm here, not the exception). We keep the first reference as
// `reference` and stash any extras in `wwbotaSecondaryRefs` for display.
// QRT is signalled via `type: "QRT"`; we surface it as a comment so the
// existing "Hide QRT spots" filter in the renderer catches it.
function processWwbotaSpots(raw) {
  const myPos = gridToLatLon(settings.grid);
  const all = raw.map((s) => {
    const refs = Array.isArray(s.references) ? s.references : [];
    const primary = refs[0] || {};
    const freqMHz = Number(s.freq) || 0;
    const freqKhz = LogFreqField.exactKhzText(freqMHz * 1000); // to the hertz (#794)

    const callsign = (s.call || '').toUpperCase();
    const lat = primary.lat != null ? Number(primary.lat) : null;
    const lon = primary.long != null ? Number(primary.long) : null;

    let distance = null, spotBearing = null;
    if (myPos && lat != null && lon != null && !isNaN(lat) && !isNaN(lon)) {
      distance = Math.round(haversineDistanceMiles(myPos.lat, myPos.lon, lat, lon));
      spotBearing = Math.round(bearing(myPos.lat, myPos.lon, lat, lon));
    }

    // Continent / fallback location string from cty.dat. WWBOTA's
    // `references[].dxcc` is a numeric DXCC id — we don't have a direct
    // lookup, so use the resolved cty.dat entity for the callsign instead.
    let continent = '', ctyName = '';
    if (ctyDb && callsign) {
      const entity = resolveCallsign(callsign, ctyDb);
      if (entity) {
        continent = entity.continent || '';
        ctyName = entity.name || '';
      }
    }

    const typeStr = String(s.type || 'Live');
    // Append QRT marker so the existing renderer-side "Hide QRT spots"
    // filter (which scans `comments` for "qrt") catches WWBOTA QRTs.
    let comments = String(s.comment || '');
    if (typeStr.toUpperCase() === 'QRT' && !/qrt/i.test(comments)) {
      comments = comments ? `${comments} [QRT]` : 'QRT';
    }

    // Build a compact "[B/G-1234] + 2 more" location label when n-fer.
    const refsLabel = refs.length > 1
      ? `${primary.reference || ''} +${refs.length - 1} more`
      : (primary.reference || '');

    return {
      source: 'wwbota',
      callsign,
      frequency: String(freqKhz),
      freqMHz,
      mode: String(s.mode || '').toUpperCase(),
      reference: primary.reference || '',
      parkName: primary.name || '',
      locationDesc: ctyName,
      distance,
      bearing: spotBearing,
      lat,
      lon,
      band: freqToBand(freqMHz),
      spotTime: s.time || '',
      continent,
      comments,
      spotter: (s.spotter || '').toUpperCase(),
      // WWBOTA-specific extras
      wwbotaScheme: primary.scheme || '',
      wwbotaSecondaryRefs: refs.slice(1).map(r => r.reference).filter(Boolean),
      wwbotaRefsLabel: refsLabel,
    };
  });
  // Dedupe per callsign+band (same as other programs — multi-band activations
  // remain distinct, but rapid re-spots collapse to the latest).
  const seen = new Map();
  for (const s of all) { seen.set(s.callsign + '_' + s.band, s); }
  return [...seen.values()];
}

return {
  processPotaSpots, processSotaSpots, processWwffSpots, processLlotaSpots, processWwbotaSpots,
  processGmaSpots, processParcSpots, processTilesSpots,
};
};
