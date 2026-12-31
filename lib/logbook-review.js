'use strict';

// Recovery only. A possible match can withhold a write, never authorize one.
// Keep the normal matcher and its award reference rules authoritative.
const { sameContact, qsoUtcMillis, modeKey, refsDiffer, WINDOW_MS, FREQ_TOLERANCE_MHZ } = require('./qso-match');
const { freqToBand } = require('./bands');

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
  let freq = +q.FREQ;
  if (!Number.isFinite(freq) || freq <= 0) freq = null;
  const stated = upper(q.BAND);
  // Older exports sometimes contain kHz in a MHz field. Never rewrite it.
  const khz = freq && !freqToBand(freq) && freqToBand(freq / 1000);
  if (khz) freq /= 1000;
  return { freq, band: stated || upper(freqToBand(freq)), mode: modeKey(q), khz };
}

function possibleContact(a, b) {
  if (sameContact(a, b)) return true;
  if (!upper(a.CALL) || upper(a.CALL) !== upper(b.CALL)) return false;
  const x = radio(a), y = radio(b);
  const mode = x.mode && y.mode;
  if (mode && x.mode !== y.mode) return false;
  const frequency = x.freq && y.freq;
  const band = x.band && y.band;
  if (frequency ? Math.abs(x.freq - y.freq) > FREQ_TOLERANCE_MHZ : band && x.band !== y.band) return false;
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
  for (const [label, q] of [['Backup', a], ['Active contact', b]]) {
    if (!q) continue;
    const missing = missingDetails(q);
    if (missing.length) notes.push(label + ' has missing or invalid ' + missing.join(', ') + '.');
    if (radio(q).khz) notes.push(label + ' frequency may be in kHz instead of MHz.');
  }
  if (!b) return [...notes, 'No active candidate found.'];
  notes.unshift(link === 'uuid' ? 'Same contact UUID.' : link === 'alias' ? 'Linked through a merged UUID.' : 'No shared contact UUID.');
  const x = radio(a), y = radio(b);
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
  if (x.freq && y.freq) notes.push('Frequencies are ' + Math.round(Math.abs(x.freq - y.freq) * 1e6) + ' Hz apart.');
  if (refsDiffer(a, b, '') || refsDiffer(a, b, 'MY_')) notes.push('Award references differ.');
  else {
    const refs = ['POTA_REF', 'SOTA_REF', 'WWFF_REF', 'SIG_INFO', 'MY_POTA_REF', 'MY_SOTA_REF', 'MY_WWFF_REF', 'MY_SIG_INFO'];
    if (refs.some(k => !!upper(a[k]) !== !!upper(b[k]))) notes.push('A reference field is present on only one side.');
  }
  return notes;
}

module.exports = { reviewIndex, possibleContact, missingDetails, explainPair };
