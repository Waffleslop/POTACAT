'use strict';

const { uuidOf, isValidUuid } = require('./qso-log');
const { sameContact, qsoUtcMillis, modeKey } = require('./qso-match');

const upper = value => String(value || '').trim().toUpperCase();

function identities(f) {
  const ids = [uuidOf(f)?.toLowerCase()].filter(Boolean);
  for (const value of (f.APP_POTACAT_MERGED_UUIDS || '').split(',')) {
    const id = value.trim().toLowerCase();
    if (isValidUuid(id)) ids.push(id);
  }
  return ids;
}

const bucket = f => Math.floor(qsoUtcMillis(f) / 180000);
const key = (f, time) => upper(f.CALL) + '|' + time;

// Only these local station settings leave the main process. A renderer
// selection can never provide operator identity or contact fields.
function recoveryProfile(settings = {}) {
  return {
    active: upper(settings.activeProfile),
    operator: upper(settings.myCallsign),
    onAir: upper(settings.activatorOnAirCallsign),
    owner: upper(settings.ownerCallsign),
  };
}

function ownershipIssue(q, profile) {
  const { active, operator, onAir, owner } = profile;
  if (!operator || active !== operator || !/^[A-Z0-9]+(?:\/[A-Z0-9]+)*$/.test(operator)) return 'Active operator is uncertain';
  if (upper(q.APP_POTACAT_GUEST_PASS)) return 'Guest Pass contact';
  if (!upper(q.OPERATOR)) return 'No operator recorded';
  if (upper(q.OPERATOR) !== operator) return 'Different operator';

  // OPERATOR identifies the person. The on-air and owner calls can both
  // differ, e.g. a club activation. Never strip arbitrary slash components.
  const station = upper(q.STATION_CALLSIGN);
  const portable = station.replace(/\/(P|M|MM|AM|QRP|[0-9])$/, '');
  if (!station || (station !== operator && station !== onAir && portable !== operator)) {
    return 'Unrecognized station callsign';
  }
  const recordedOwner = upper(q.OWNER_CALLSIGN);
  if (recordedOwner && recordedOwner !== (owner || operator)) return 'Different station owner';
  return null;
}

function recordIssue(q, profile) {
  if (!uuidOf(q)) return 'Missing or invalid contact ID';
  if (upper(q.APP_POTACAT_MERGED_UUIDS)) return 'Contact has merge history';
  const issue = ownershipIssue(q, profile);
  if (issue) return issue;
  const time = qsoUtcMillis(q);
  if (!/^\d{8}$/.test(q.QSO_DATE) || !/^([01]\d|2[0-3])[0-5]\d([0-5]\d)?$/.test(q.TIME_ON) ||
      !Number.isFinite(time) || new Date(time).toISOString().slice(0, 10).replaceAll('-', '') !== q.QSO_DATE) {
    return 'Check contact date and time';
  }
  if (!upper(q.CALL) || !modeKey(q) || (!upper(q.BAND) && !(Number.isFinite(+q.FREQ) && +q.FREQ > 0))) {
    return 'Insufficient contact details for duplicate check';
  }
  return null;
}

// Read-only guidance for a unique shared UUID in the Changed group.
// A blank may have been intentional. Never construct a replacement record.
const descriptive = new Set(['NAME', 'QTH', 'COMMENT', 'NOTES']);
const contactKeys = new Set(['CALL', 'QSO_DATE', 'TIME_ON', 'BAND', 'FREQ', 'MODE', 'SUBMODE',
  'STATION_CALLSIGN', 'OPERATOR', 'OWNER_CALLSIGN', 'MY_POTA_REF', 'POTA_REF', 'SIG', 'SIG_INFO',
  'MY_SIG', 'MY_SIG_INFO', 'SOTA_REF', 'MY_SOTA_REF', 'WWFF_REF', 'MY_WWFF_REF']);

function reviewChanges(backup, live, changes, profile, sharedAlias) {
  const reason = recordIssue(backup, profile) || recordIssue(live, profile) ||
    (sharedAlias && 'Contact ID appears in another backup record') ||
    (changes.some(name => contactKeys.has(name)) && 'Contact details differ') || null;
  const fields = changes.map(name => {
    if (!descriptive.has(name) || backup[name + '_INTL'] != null || live[name + '_INTL'] != null) {
      return 'protected';
    }
    if (!backup[name]?.trim()) return 'keep';
    if (live[name]?.trim()) return 'conflict';
    return reason ? 'protected' : 'blank';
  });
  return { reason, fields, blanks: fields.filter(kind => kind === 'blank').length };
}

// Only verified comparison rows with no live UUID, alias or likely match
// can enter this plan. Check against the entire backup, including records
// outside the selection. Never pick a winner by file order.
function planMissing({ missing, recordAt, total, profile, liveCount, progress }) {
  const excluded = new Map();
  const byId = new Map(), byTime = new Map();
  for (const i of missing) {
    const q = recordAt(i);
    const issue = recordIssue(q, profile);
    if (issue) { excluded.set(i, issue); continue; }
    const id = uuidOf(q).toLowerCase();
    if (byId.has(id)) {
      excluded.set(i, 'Repeated backup UUID');
      excluded.set(byId.get(id), 'Repeated backup UUID');
      continue;
    }
    byId.set(id, i);
    const k = key(q, bucket(q));
    if (!byTime.has(k)) byTime.set(k, new Set());
    byTime.get(k).add(i);
  }
  for (let i = 0; byId.size && i < total; i++) {
    if (i % 5000 === 0) progress?.('Checking backup duplicates', i);
    const q = recordAt(i);
    for (const id of identities(q)) {
      const j = byId.get(id);
      if (j !== undefined && j !== i) excluded.set(j, 'Contact ID also appears in another backup record');
    }
    const t = bucket(q);
    for (const time of [t - 1, t, t + 1]) {
      const pending = byTime.get(key(q, time));
      if (!pending) continue;
      for (const j of pending) {
        if (i !== j && sameContact(q, recordAt(j))) {
          if (!excluded.has(j)) excluded.set(j, 'Possible duplicate in this backup');
          // Still visit this record as a witness later, even after excluding it.
          pending.delete(j);
        }
      }
    }
  }

  const eligible = new Set(missing.filter(i => !excluded.has(i)));
  // Explicit indices or all candidates across every page. Return only
  // indices into the verified snapshot. A plan never authorizes a write.
  function select(indices) {
    if (indices === 'all') indices = [...eligible];
    if (!Array.isArray(indices) || !indices.length || indices.length > eligible.size ||
        new Set(indices).size !== indices.length || ![...indices].every(i => eligible.has(i))) {
      throw new Error('Select only distinct local recovery candidates from this comparison.');
    }
    return { indices: [...indices].sort((a, b) => a - b), current: liveCount,
      selected: indices.length, expected: liveCount + indices.length };
  }

  return {
    summary: { eligible: eligible.size, excluded: excluded.size },
    reason: index => excluded.get(index),
    select,
  };
}

module.exports = { recoveryProfile, reviewChanges, planMissing, identities, bucket, key };
