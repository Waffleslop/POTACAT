// SOTA API client — fetches activator spots and summit info
const https = require('https');

const SPOT_URL = 'https://api-db2.sota.org.uk/api/spots/50/all/all';
const EPOCH_URL = 'https://api-db2.sota.org.uk/api/spots/epoch';
const UA = 'POTACAT/1.0';

function httpsGetJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': UA } }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(new Error('Failed to parse SOTA response'));
        }
      });
    }).on('error', reject);
  });
}

function httpsGetText(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': UA } }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
}

// Epoch-based caching — only fetch full spot list when data has changed
let _lastEpoch = '';
let _cachedSpots = null;

async function fetchSpots() {
  const ep = await httpsGetText(EPOCH_URL);
  if (_lastEpoch !== ep || !_cachedSpots) {
    _cachedSpots = await httpsGetJson(SPOT_URL);
    // Use epoch from the spot data if available, otherwise from the epoch endpoint
    _lastEpoch = (_cachedSpots.length > 0 && _cachedSpots[0].epoch) || ep;
  }
  return _cachedSpots;
}

// One spot per activator: the newest. SOTAwatch lists its spots newest first
// and an activator is on one band and one summit at a time, so a newer spot on
// another band (or summit) replaces the older one instead of leaving a second
// row behind until it ages out. A spot without a time loses to one with a time;
// two spots with the same time keep the earlier one in the list (the feed's own
// order, newest first).
function latestSpotPerActivator(spots) {
  const best = new Map();
  const timeOf = (s) => { const t = Date.parse((s && s.timeStamp) || ''); return isFinite(t) ? t : -Infinity; };
  for (const s of spots || []) {
    const call = String((s && s.activatorCallsign) || '').trim().toUpperCase();
    if (!call) continue;
    const prev = best.get(call);
    if (!prev || timeOf(s) > timeOf(prev)) best.set(call, s);
  }
  return [...best.values()];
}

// In-memory cache: "W4C/CM-094" -> { lat, lon } or null
const summitCache = new Map();

// Association code -> friendly name (e.g. "W0C" -> "Colorado", "G" -> "England")
const assocNames = new Map();

async function loadAssociations() {
  if (assocNames.size > 0) return; // already loaded
  try {
    const data = await httpsGetJson('https://api-db2.sota.org.uk/api/associations');
    for (const a of data) {
      // Strip "USA - " / "Canada - " prefix for cleaner display
      let name = a.associationName || a.associationCode;
      name = name.replace(/^USA\s*-\s*/, '').replace(/^Canada\s*-\s*/, '');
      assocNames.set(a.associationCode, name);
    }
  } catch {
    // Non-fatal — will just show association codes as before
  }
}

function getAssociationName(code) {
  return assocNames.get(code) || code;
}

async function fetchSummitCoords(associationCode, summitCode) {
  const key = associationCode + '/' + summitCode;
  if (summitCache.has(key)) return summitCache.get(key);

  try {
    const url = `https://api-db2.sota.org.uk/api/summits/${encodeURIComponent(associationCode)}/${encodeURIComponent(summitCode)}`;
    const info = await httpsGetJson(url);
    const lat = parseFloat(info.latitude);
    const lon = parseFloat(info.longitude);
    const coords = (!isNaN(lat) && !isNaN(lon)) ? { lat, lon } : null;
    summitCache.set(key, coords);
    return coords;
  } catch {
    summitCache.set(key, null);
    return null;
  }
}

// Batch-fetch coordinates for a list of {associationCode, summitCode} pairs
// Returns Map of "assoc/code" -> {lat, lon} or null
async function fetchSummitCoordsBatch(summits) {
  const unique = [];
  const seen = new Set();
  for (const { associationCode, summitCode } of summits) {
    if (!associationCode || !summitCode) continue;
    const key = associationCode + '/' + summitCode;
    if (seen.has(key) || summitCache.has(key)) continue;
    seen.add(key);
    unique.push({ associationCode, summitCode });
  }

  // Fetch up to 20 at a time to avoid hammering the API
  const BATCH = 20;
  for (let i = 0; i < unique.length; i += BATCH) {
    const batch = unique.slice(i, i + BATCH);
    await Promise.allSettled(
      batch.map((s) => fetchSummitCoords(s.associationCode, s.summitCode))
    );
  }

  return summitCache;
}

// --- SOTA chaser contacts ---

/**
 * The summits a saved record chases (GitHub #191). Pure.
 *
 * A sig=SOTA record chases the summit(s) in sigInfo, as always. A hunter
 * contact with an activator spotted on POTA AND SOTA is logged POTA-primary
 * (sig=POTA, sigInfo=park) with the summit riding in `sotaRef` — the upload
 * gate only ever looked at sig, so that chase never reached SOTAdata. Here the
 * summit comes from sotaRef too, but only from the record that is forwarded:
 * a two-park contact is two records of ONE QSO (the second carries
 * skipLogbookForward), and the chase must upload once.
 * @param {object} q  a record as saveQsoRecord receives it
 * @returns {string[]} summit codes, upper-cased, de-duplicated
 */
function sotaChaseSummits(q) {
  if (!q) return [];
  let raw = '';
  if (String(q.sig || '').toUpperCase() === 'SOTA') raw = q.sigInfo;
  else if (q.sotaRef && !q.skipLogbookForward) raw = q.sotaRef;
  const out = [];
  for (const part of String(raw == null ? '' : raw).split(',')) {
    const s = part.trim().toUpperCase();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * What to say when a SOTA contact is saved while "Auto-upload SOTA chaser QSOs"
 * is on (GitHub #1388). SOTA's sign-in stopped accepting a username and password
 * from other programs in December 2026, so POTACAT no longer sends one: the
 * contact stays in the POTACAT log and the operator enters it by hand. Pure.
 * @param {string|string[]} calls  the callsign(s) of the contact
 * @param {string[]} summits       sotaChaseSummits() of the saved records
 * @returns {{message:string, log:string}|null} null when no summit was chased
 */
function chaseNotUploadedNotice(calls, summits) {
  const refs = [...new Set(summits || [])].join(', ');
  if (!refs) return null;
  const who = [].concat(calls || []).filter(Boolean).join(', ') || 'The contact';
  return {
    message: `${who} (${refs}) is safe in your POTACAT log. SOTA uploads do not work right now: enter it at sotadata.org.uk by hand.`,
    log: `[SOTA] Chase not uploaded: ${who} @ ${refs}. SOTA no longer accepts a sign-in from POTACAT. The contact is in the POTACAT log; enter it at sotadata.org.uk by hand.`,
  };
}

module.exports = { fetchSpots, latestSpotPerActivator, fetchSummitCoords, fetchSummitCoordsBatch, summitCache, loadAssociations, getAssociationName, sotaChaseSummits, chaseNotUploadedNotice };
