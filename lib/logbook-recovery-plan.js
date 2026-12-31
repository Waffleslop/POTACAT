'use strict';

const { parseRawAdifText } = require('./adif');
const { serializeAdifFields } = require('./adif-writer');
const { uuidOf, isValidUuid } = require('./qso-log');
const { possibleContact, reviewIndex, missingDetails } = require('./logbook-review');

const upper = value => String(value || '').trim().toUpperCase();

// A whitespace-only merge field is ambiguous. Never trim it away to
// authorize recovery. The planner and transaction must agree.
function hasMergeHistory(q) {
  return !!q.APP_POTACAT_MERGED_UUIDS;
}

function identities(f) {
  const ids = [uuidOf(f)?.toLowerCase()].filter(Boolean);
  for (const value of (f.APP_POTACAT_MERGED_UUIDS || '').split(',')) {
    const id = value.trim().toLowerCase();
    if (isValidUuid(id)) ids.push(id);
  }
  return ids;
}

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
  if (hasMergeHistory(q)) return 'Contact has merge history';
  const issue = ownershipIssue(q, profile);
  if (issue) return issue;
  const missing = missingDetails(q);
  if (missing.includes('date') || missing.includes('start time')) return 'Check contact date and time';
  if (!upper(q.CALL) || missing.length) {
    return 'Insufficient contact details for duplicate check';
  }
  return null;
}

// Read-only guidance for a unique shared UUID in the Changed group.
// A blank may have been intentional. Never construct a replacement record.
const { descriptive } = require('./logbook-field-recovery');
const contactKeys = new Set(['CALL', 'QSO_DATE', 'TIME_ON', 'BAND', 'FREQ', 'MODE', 'SUBMODE',
  'STATION_CALLSIGN', 'OPERATOR', 'OWNER_CALLSIGN', 'MY_POTA_REF', 'POTA_REF', 'SIG', 'SIG_INFO',
  'MY_SIG', 'MY_SIG_INFO', 'SOTA_REF', 'MY_SOTA_REF', 'WWFF_REF', 'MY_WWFF_REF']);

function reviewChanges(backup, live, changes, profile, sharedAlias, activeIssue) {
  const reason = activeIssue || recordIssue(backup, profile) || recordIssue(live, profile) ||
    (sharedAlias && 'Contact ID appears in another backup record') ||
    (changes.some(name => contactKeys.has(name)) && 'Contact details differ') || null;
  const fields = changes.map(name => {
    if (reason || !descriptive.has(name) || backup[name + '_INTL'] != null || live[name + '_INTL'] != null) {
      return 'protected';
    }
    if (!backup[name]?.trim()) return 'keep';
    if (live[name]?.trim()) return 'conflict';
    return 'blank';
  });
  return { reason, fields, blanks: fields.filter(kind => kind === 'blank').length };
}

// Compare the original active record or a proposed serialized addition
// with the same reader and field comparison used by the transaction.
function readerAgrees(text, record) {
  const rows = parseRawAdifText(text);
  return rows.length === 1 && JSON.stringify(rows[0]) === JSON.stringify(record);
}

function additionIssue(q) {
  if (readerAgrees(serializeAdifFields(q), q)) return null;
  const empty = Object.keys(q).find(name => q[name] === '');
  return empty ? 'Recovery would drop the empty field ' + empty :
    'Recovery cannot preserve all ADIF fields when reading this contact back';
}

// Only verified comparison rows with no live UUID, alias or likely match
// can enter this plan. Check against the entire backup, including records
// outside the selection. Never pick a winner by file order.
function planMissing({ missing, recordAt, total, profile, liveCount, progress, activeIssue }) {
  const excluded = new Map();
  const byId = new Map(), index = reviewIndex();
  for (const i of missing) {
    if (activeIssue) { excluded.set(i, activeIssue); continue; }
    const q = recordAt(i);
    const issue = recordIssue(q, profile) || additionIssue(q);
    if (issue) { excluded.set(i, issue); continue; }
    const id = uuidOf(q).toLowerCase();
    if (byId.has(id)) {
      excluded.set(i, 'Repeated backup UUID');
      excluded.set(byId.get(id), 'Repeated backup UUID');
      continue;
    }
    byId.set(id, i);
    index.add(q, i);
  }
  for (let i = 0; byId.size && i < total; i++) {
    if (i % 5000 === 0) progress?.('Checking backup duplicates', i);
    const q = recordAt(i);
    for (const id of identities(q)) {
      const j = byId.get(id);
      if (j !== undefined && j !== i) excluded.set(j, 'Contact ID also appears in another backup record');
    }
    for (const j of index.nearby(q)) {
      // Every row remains a witness, even when already excluded itself.
      if (i === j) continue;
      const candidate = recordAt(j);
      if (!excluded.has(j) && possibleContact(q, candidate)) {
        excluded.set(j, 'Possible duplicate in this backup (contact #' + (i + 1) + ')');
      }
      if (excluded.has(j)) index.remove(candidate, j);
    }
  }

  const eligible = new Set(missing.filter(i => !excluded.has(i)));
  // Explicit indices or all candidates across every page. Return only
  // indices into the verified snapshot. A plan never authorizes a write.
  function select(indices) {
    if (activeIssue) throw new Error(activeIssue);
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

module.exports = { recoveryProfile, reviewChanges, planMissing, identities, hasMergeHistory, readerAgrees };
