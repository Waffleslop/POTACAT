'use strict';

// Recovery only. A possible match can withhold a write, never authorize one.
// Keep the normal matcher and its award reference rules authoritative.
const { sameContact, qsoUtcMillis, modeKey, refsDiffer, WINDOW_MS, FREQ_TOLERANCE_MHZ } = require('./qso-match');
const { freqToBand } = require('./bands');

const HZ_PER_MHZ = 1000000;
const TOLERANCE_HZ = Math.round(FREQ_TOLERANCE_MHZ * HZ_PER_MHZ);

const upper = s => (s || '').trim().toUpperCase();
const validTime = q => /^([01]\d|2[0-3])[0-5]\d([0-5]\d)?$/.test(q.TIME_ON);
function validDay(q) {
  const day = q.QSO_DATE;
  if (!/^\d{8}$/.test(day)) return false;
  const date = new Date(Date.UTC(+day.slice(0, 4), +day.slice(4, 6) - 1, +day.slice(6)));
  return date.toISOString().slice(0, 10).replaceAll('-', '') === day;
}
function bucket(q) {
  return validDay(q) && validTime(q) ? Math.floor(qsoUtcMillis(q) / WINDOW_MS) : null;
}

// Keep incomplete timestamps out of midnight's bucket. A complete record
// checks nearby times and the incomplete rows for its exact portable call.
// Incomplete queries need the full call history, never the entire log.
function reviewIndex() {
  const calls = new Map();
  function add(q, i) {
    const call = upper(q.CALL);
    const t = bucket(q);
    let entry = calls.get(call);
    if (!entry) {
      // Most calls occur only once. Allocate buckets only on a repeat.
      calls.set(call, { i, t });
      return;
    }
    if (!entry.buckets) entry.buckets = new Map([[entry.t, new Set([entry.i])]]);
    if (!entry.buckets.has(t)) entry.buckets.set(t, new Set());
    entry.buckets.get(t).add(i);
  }
  function* nearby(q) {
    const entry = calls.get(upper(q.CALL));
    if (!entry) return;
    const t = bucket(q);
    if (!entry.buckets) {
      if (t === null || entry.t === null || Math.abs(t - entry.t) <= 1) yield entry.i;
      return;
    }
    if (t === null) {
      for (const rows of entry.buckets.values()) yield* rows;
      return;
    }
    for (const k of [t - 1, t, t + 1, null]) yield* entry.buckets.get(k) || [];
  }
  function remove(q, i) {
    const call = upper(q.CALL);
    const entry = calls.get(call);
    if (entry?.buckets) entry.buckets.get(bucket(q))?.delete(i);
    else if (entry?.i === i) calls.delete(call);
  }
  return { add, nearby, remove };
}

function radio(q) {
  const freq = +q.FREQ;
  const stated = upper(q.BAND);
  const mode = modeKey(q);
  if (!Number.isFinite(freq) || freq <= 0) return { band: stated, mode };

  // 10125 MHz is valid on 3 cm. Only a recorded 30 m band supports
  // interpreting that value as 10125 kHz. Keep the raw MHz possibility
  // for a nearby microwave record even when the clock or mode is missing.
  const mhzBand = upper(freqToBand(freq));
  const khzBand = upper(freqToBand(freq / 1000));
  const khz = !!khzBand && (!mhzBand || stated === khzBand);
  const rawHz = Math.round(freq * HZ_PER_MHZ);
  return { band: stated || mhzBand || khzBand, mode, khz,
    hz: khz ? Math.round(freq * 1000) : rawHz, rawHz, mhzBand };
}

// Round each reading before subtraction so an exact 5 kHz difference
// cannot drift above the inclusive limit. Never change either ADIF record.
function distanceHz(x, y) {
  if (x.hz == null || y.hz == null) return null;
  const delta = Math.abs(x.hz - y.hz);
  if (x.mhzBand && x.mhzBand === y.mhzBand && x.khz !== y.khz) {
    return Math.min(delta, Math.abs(x.rawHz - y.rawHz));
  }
  return delta;
}

function possibleContact(a, b) {
  if (sameContact(a, b)) return true;
  if (!upper(a.CALL) || upper(a.CALL) !== upper(b.CALL)) return false;
  const x = radio(a), y = radio(b);
  const mode = x.mode && y.mode;
  if (mode && x.mode !== y.mode) return false;
  const delta = distanceHz(x, y);
  const frequency = delta !== null;
  const band = x.band && y.band;
  if (frequency ? delta > TOLERANCE_HZ : band && x.band !== y.band) return false;
  const day = validDay(a) && validDay(b);
  const time = validTime(a) && validTime(b);
  if (day && time) {
    if (Math.abs(qsoUtcMillis(a) - qsoUtcMillis(b)) > WINDOW_MS) return false;
  } else if (day) {
    if (a.QSO_DATE !== b.QSO_DATE || !(mode || band || frequency)) return false;
  } else {
    // Without a reliable date require both radio dimensions, and respect
    // any known clock times, including a contact straddling midnight.
    if (!mode || !(band || frequency)) return false;
    if (time) {
      const clock = q => qsoUtcMillis({ QSO_DATE: '20000101', TIME_ON: q.TIME_ON });
      const diff = Math.abs(clock(a) - clock(b));
      if (Math.min(diff, 86400000 - diff) > WINDOW_MS) return false;
    }
  }
  return !refsDiffer(a, b, '') && !refsDiffer(a, b, 'MY_');
}

function missingDetails(q) {
  const missing = [];
  if (!validDay(q)) missing.push('date');
  if (!validTime(q)) missing.push('start time');
  if (!modeKey(q)) missing.push('mode');
  if (!upper(q.BAND) && !(Number.isFinite(+q.FREQ) && +q.FREQ > 0)) missing.push('band or frequency');
  return missing;
}

// Describe only the selected pair. A UUID hit may disagree on every
// radio field, and a missing reference is never evidence of a shared park.
function explainPair(a, b, link) {
  const notes = [];
  const x = radio(a), y = b && radio(b);
  for (const [label, q, reading] of [['Backup', a, x], ['Active contact', b, y]]) {
    if (!q) continue;
    const missing = missingDetails(q);
    if (missing.length) notes.push(label + ' has missing or invalid ' + missing.join(', ') + '.');
    if (reading.khz) notes.push(label + ' frequency may be in kHz instead of MHz. ' +
      'Read as kHz, it equals ' + reading.hz / HZ_PER_MHZ + ' MHz.');
  }
  if (!b) return [...notes, 'No active candidate found.'];
  notes.unshift(link === 'uuid' ? 'Same contact UUID.' : link === 'alias' ? 'Linked through a merged UUID.' : 'No shared contact UUID.');
  const matches = [], differs = [];
  function compare(label, left, right) {
    if (left && right) (left === right ? matches : differs).push(label);
  }
  compare('callsign', upper(a.CALL), upper(b.CALL));
  if (validDay(a) && validDay(b)) compare('date', a.QSO_DATE, b.QSO_DATE);
  compare('mode family', x.mode, y.mode);
  compare('band', x.band, y.band);
  for (const [key, label] of [['OPERATOR', 'operator'], ['STATION_CALLSIGN', 'station'], ['OWNER_CALLSIGN', 'owner']]) {
    if (upper(a[key]) !== upper(b[key])) differs.push(label);
  }
  if (matches.length) notes.push('Matching ' + matches.join(', ') + '.');
  if (differs.length) notes.push('Different or missing ' + differs.join(', ') + '.');
  if (bucket(a) !== null && bucket(b) !== null) {
    notes.push('Start times are ' + Math.abs(qsoUtcMillis(a) - qsoUtcMillis(b)) / 1000 + ' s apart.');
  }
  const delta = distanceHz(x, y);
  if (delta !== null) notes.push('Frequencies are ' + delta + ' Hz apart.');
  if (refsDiffer(a, b, '') || refsDiffer(a, b, 'MY_')) notes.push('Award references differ.');
  else {
    const refs = ['POTA_REF', 'SOTA_REF', 'WWFF_REF', 'SIG_INFO', 'MY_POTA_REF', 'MY_SOTA_REF', 'MY_WWFF_REF', 'MY_SIG_INFO'];
    if (refs.some(k => !!upper(a[k]) !== !!upper(b[k]))) notes.push('A reference field is present on only one side.');
  }
  return notes;
}

module.exports = { reviewIndex, possibleContact, missingDetails, explainPair };
