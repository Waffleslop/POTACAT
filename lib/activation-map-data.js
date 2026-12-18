'use strict';
/**
 * What the desktop's LOG says about the contacts of an activation, for the
 * phone's recap (get-activation-map-data). NA4DQ 2026-10-24: the recap read
 * the phone's own thin copies and showed "0 States", "Bands: other" and no
 * pins. A state or grid is taken ONLY from a saved record, never from the
 * cty.dat call area (a call area is a guess, a logged STATE is a fact).
 *
 * Pure. `records` are parseAllRawQsos rows (upper-case ADIF keys).
 */

const PROGRAM_REF_KEYS = ['MY_SIG_INFO', 'MY_POTA_REF', 'MY_SOTA_REF', 'MY_WWFF_REF'];

function s(v) { return v == null ? '' : String(v).trim(); }

function atPark(rec, parkRef) {
  if (!parkRef) return false;
  const want = parkRef.toUpperCase();
  return PROGRAM_REF_KEYS.some((k) => s(rec[k]).toUpperCase().split(/[\s,]+/).includes(want));
}

/**
 * For each wanted callsign, the newest saved record — one logged at
 * `parkRef` wins over any other — reduced to the fields the recap shows.
 * @returns {Map<string, {state, gridsquare, band, freq, county, country}>} keyed by upper-case call
 */
function logDetailsFor(records, calls, parkRef) {
  const wanted = new Set((calls || []).map((c) => s(c).toUpperCase()).filter(Boolean));
  const best = new Map(); // call -> { rec, park, key }
  for (const r of records || []) {
    const call = s(r && r.CALL).toUpperCase();
    if (!wanted.has(call)) continue;
    const park = atPark(r, parkRef);
    const key = s(r.QSO_DATE) + s(r.TIME_ON).padEnd(6, '0');
    const cur = best.get(call);
    if (!cur || (park && !cur.park) || (park === cur.park && key >= cur.key)) best.set(call, { rec: r, park, key });
  }
  const out = new Map();
  for (const [call, { rec }] of best) {
    const d = {};
    const put = (k, v) => { const t = s(v); if (t) d[k] = t; };
    put('state', rec.STATE);
    put('gridsquare', rec.GRIDSQUARE);
    put('band', s(rec.BAND).toLowerCase());
    put('freq', rec.FREQ);
    put('county', rec.CNTY);
    put('country', rec.COUNTRY);
    out.set(call, d);
  }
  return out;
}

const { entityOfCode } = require('./park-entity');
const { dxccCodeForEntity, normName } = require('./dxcc-codes');

const US_STATES = { AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming', PR: 'Puerto Rico', GU: 'Guam', VI: 'U.S. Virgin Islands', AS: 'American Samoa', MP: 'Northern Mariana Islands' };
const CA_PROVINCES = { AB: 'Alberta', BC: 'British Columbia', MB: 'Manitoba', NB: 'New Brunswick', NL: 'Newfoundland and Labrador', NS: 'Nova Scotia', NT: 'Northwest Territories', NU: 'Nunavut', ON: 'Ontario', PE: 'Prince Edward Island', QC: 'Quebec', SK: 'Saskatchewan', YT: 'Yukon' };

function andList(names) {
  return names.length <= 2 ? names.join(' & ') : names.slice(0, -1).join(', ') + ' & ' + names[names.length - 1];
}

/**
 * A park's POTA location, readable (#1220). "US-ME" -> "Maine, USA",
 * "US-ME,US-NH" -> "Maine & New Hampshire, USA", "CA-ON" -> "Ontario, Canada";
 * elsewhere the DXCC entity of each location (data/pota-location-entities.json):
 * "AU-ACT,AU-NSW" -> "Australia", "GB-ENG,GB-WLS" -> "England & Wales".
 * A location we cannot name leaves the code as given.
 */
function describeLocation(desc) {
  const parts = String(desc || '').split(/[,\s]+/).filter(Boolean);
  if (!parts.length) return '';
  const names = [];
  let country = '';
  for (const p of parts) {
    const m = p.toUpperCase().match(/^([A-Z0-9]{1,3})-([A-Z0-9]{1,3})$/);
    if (m && m[1] === 'US' && US_STATES[m[2]]) { names.push(US_STATES[m[2]]); country = country || 'USA'; }
    else if (m && m[1] === 'CA' && CA_PROVINCES[m[2]]) { names.push(CA_PROVINCES[m[2]]); country = country || 'Canada'; }
    else { names.length = 0; break; }
  }
  if (names.length) return `${andList(names)}, ${country}`;
  const entities = [];
  for (const p of parts) {
    const e = entityOfCode(p);
    if (!e) return String(desc);
    if (!entities.includes(e)) entities.push(e);
  }
  return andList(entities);
}

/**
 * True when the activation is in the US or Canada, where a States tile means
 * something: by the park's location ("US-ME", "CA-ON"), else by its reference
 * ("US-0001", "CA-0001", and the old "K-0001" / "VE-0001"). Nothing known: true,
 * as before #1220. (As a location, "VE-A" is Venezuela, so VE counts only as a ref.)
 */
function countsStates(locationDesc, parkRefs) {
  const locs = String(locationDesc || '').toUpperCase().split(/[,\s]+/).filter(Boolean);
  if (locs.length) return locs.some((l) => /^(US|CA)-/.test(l));
  const refs = (parkRefs || []).map((r) => s(r).toUpperCase()).filter(Boolean);
  if (refs.length) return refs.some((r) => /^(US|CA|K|VE)-/.test(r));
  return true;
}

/**
 * The places tile on the activation image and the phone recap (#1220): States
 * for a US or Canadian park, else Countries (distinct DXCC entities). Shown
 * only from 2 up, so `count` is 0 below that.
 * @param {{locationDesc?: string, parkRefs?: string[], contacts: {state?: string, country?: string}[]}} a
 * @returns {{kind: 'states'|'countries', count: number, label: string}}
 */
function placesTile({ locationDesc, parkRefs, contacts } = {}) {
  const states = countsStates(locationDesc, parkRefs);
  const seen = new Set();
  for (const c of contacts || []) {
    if (!c) continue;
    if (states) { const st = s(c.state).toUpperCase(); if (st) seen.add(st); continue; }
    const name = s(c.country);
    if (!name) continue;
    const code = dxccCodeForEntity(name);
    seen.add(code != null ? 'dxcc:' + code : 'name:' + normName(name));
  }
  const n = seen.size;
  const label = states ? (n === 1 ? 'State' : 'States') : (n === 1 ? 'Country' : 'Countries');
  return { kind: states ? 'states' : 'countries', count: n >= 2 ? n : 0, label };
}

/**
 * When the activation happened, from the contacts' logged records (#1328):
 * the first contact's UTC date and the first-to-last UTC span. `times` is
 * one { qsoDate, timeOn } per contact (qsoDate YYYYMMDD or YYYY-MM-DD,
 * timeOn HHMM or HHMMSS). Null when no record carries a date, so the caller
 * keeps its own.
 */
function activationSpan(times) {
  const at = [];
  for (const t of Array.isArray(times) ? times : []) {
    const d = s(t && t.qsoDate).replace(/-/g, '');
    const tm = s(t && t.timeOn).replace(/:/g, '');
    if (!/^\d{8}$/.test(d) || !/^\d{4}/.test(tm)) continue;
    const ms = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +tm.slice(0, 2), +tm.slice(2, 4));
    if (Number.isFinite(ms)) at.push(ms);
  }
  if (!at.length) return null;
  const first = new Date(Math.min(...at)).toISOString();
  const last = new Date(Math.max(...at)).toISOString();
  const hm = (iso) => iso.slice(11, 16);
  return {
    date: first.slice(0, 10),
    timeSpan: (hm(first) === hm(last) && first.slice(0, 10) === last.slice(0, 10) ? hm(first) : hm(first) + '\u2013' + hm(last)) + ' UTC',
  };
}

/**
 * What the share image shows about where (#1220): the location line and the
 * places tile. `share` is what the Activation window sends; `entityOf(call)`
 * names a callsign's DXCC entity ('' when unknown).
 */
function shareFacts(share, entityOf) {
  const sh = share || {};
  const contacts = (Array.isArray(sh.contactPlaces) ? sh.contactPlaces : []).map((c) => ({
    state: c && c.state,
    country: (c && c.country) || (c && c.callsign && typeof entityOf === 'function' ? entityOf(c.callsign) : ''),
  }));
  const facts = {
    where: describeLocation(sh.locationDesc),
    places: placesTile({ locationDesc: sh.locationDesc, parkRefs: sh.parkRefs, contacts }),
  };
  // When: the contacts' logged times, not when the window opened (#1328).
  const span = activationSpan(sh.contactTimes);
  if (span) Object.assign(facts, span);
  return facts;
}

module.exports = { logDetailsFor, describeLocation, countsStates, placesTile, shareFacts, activationSpan };
