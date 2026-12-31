'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { normalizeAdifFields } = require('./adif-normalize');
const { uuidOf } = require('./qso-log');
const { sameContact } = require('./qso-match');
const { ADIF_HEADER } = require('./adif-writer');
const { planMissing, reviewChanges, recoveryProfile, identities, bucket, key } = require('./logbook-recovery-plan');
const { logbookBackups } = require('./logbook-backup');

// Keep original ADIF bodies for export. Parse only the records needed for
// indexing, matching or displaying a page. Never skip a damaged record.
function fields(body) {
  const tags = /<(\w+):(\d+)(?::[^>]*)?>/gy;
  const record = {};
  let pos = 0;
  while (pos < body.length) {
    if (/\s/.test(body[pos])) { pos++; continue; }
    tags.lastIndex = pos;
    const m = tags.exec(body);
    if (!m) throw new Error('Unexpected text or incomplete ADIF field.');
    const name = m[1].toUpperCase();
    pos = tags.lastIndex + Number(m[2]);
    if (pos > body.length || Object.hasOwn(record, name)) throw new Error('Incomplete or repeated ADIF field ' + name);
    record[name] = body.slice(tags.lastIndex, pos);
  }
  const f = normalizeAdifFields(record);
  if (!f.CALL?.trim()) throw new Error('Missing ADIF call.');
  return f;
}

function bodyOf(raw, i) {
  const parts = raw.split(/<eoh>/i);
  if (raw.includes('\uFFFD')) throw new Error('Check the ADIF file encoding before comparing.');
  if (parts.length > (i ? 1 : 2) || (parts.length === 2 && /<CALL(?:SIGN)?:/i.test(parts[0]))) throw new Error('Unexpected ADIF header.');
  return parts.at(-1).trimStart();
}

function differences(a, b) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => {
    if (k === 'APP_POTACAT_VERSION') return false;
    if (k === 'APP_POTACAT_UUID') return a[k]?.toLowerCase() !== b[k]?.toLowerCase();
    return a[k] !== b[k];
  });
}

const upper = s => (s || '').trim().toUpperCase();
const PAGE = 25;

async function compare({ root, file, id, profile = recoveryProfile() }, progress = () => {}) {
  const live = [], backup = [];
  const byId = new Map(), byTime = new Map(), seen = new Set(), repeated = new Set();
  const groups = { missing: [], changed: [], review: [], merged: [], current: [], unchanged: [] };
  const backupAliases = new Set();
  const matches = [], reasons = [], ambiguous = new Map();
  const stage = (label, n) => { if (!(n % 5000)) progress(label, n); };
  stage('Verifying backup', 0);
  const version = await logbookBackups(root, file).verify(id, (raw, i) => {
    const body = bodyOf(raw, i);
    const f = fields(body);
    backup.push(body);
    const uuid = uuidOf(f)?.toLowerCase();
    if (f.APP_POTACAT_MERGED_UUIDS) {
      for (const alias of identities(f)) if (alias !== uuid) backupAliases.add(alias);
    }
    if (uuid && seen.has(uuid)) repeated.add(uuid);
    if (uuid) seen.add(uuid);
    stage('Verifying backup', i + 1);
  });
  seen.clear();
  const stat = () => fs.statSync(file, { bigint: true });
  const before = stat();
  if (!before.isFile()) throw new Error('Expected an ADIF logbook.');
  stage('Reading active logbook', 0);
  const hash = createHash('sha256');
  const parsed = createHash('sha256');
  let pending = '';
  for await (const chunk of fs.createReadStream(file, { encoding: 'utf8' })) {
    hash.update(chunk);
    const records = (pending + chunk).split(/<eor>/i);
    pending = records.pop();
    for (const raw of records) {
      const i = live.length;
      const body = bodyOf(raw, i);
      const f = fields(body);
      parsed.update(JSON.stringify(f));
      live.push(body);
      for (const uuid of identities(f)) {
        if (!byId.has(uuid)) byId.set(uuid, i);
        else {
          const prev = byId.get(uuid);
          if (Array.isArray(prev)) prev.push(i);
          else byId.set(uuid, [prev, i]);
        }
      }
      const k = key(f, bucket(f));
      if (!byTime.has(k)) byTime.set(k, []);
      byTime.get(k).push(i);
      stage('Reading active logbook', i + 1);
    }
  }
  if (!live.length && /<eoh>\s*$/i.test(pending)) pending = bodyOf(pending, 0);
  if (pending.trim()) throw new Error('Incomplete active ADIF logbook.');
  const represented = new Set();
  for (let i = 0; i < backup.length; i++) {
    stage('Comparing contacts', i);
    const a = fields(backup[i]);
    const uuid = uuidOf(a)?.toLowerCase();
    const candidates = new Set();
    for (const u of identities(a)) {
      const hit = byId.get(u);
      if (Array.isArray(hit)) for (const j of hit) candidates.add(j);
      else if (hit !== undefined) candidates.add(hit);
    }
    const linked = candidates.size > 0;
    if (!linked) {
      const t = bucket(a);
      for (const time of [t - 1, t, t + 1]) {
        for (const j of byTime.get(key(a, time)) || []) {
          if (sameContact(a, fields(live[j]))) candidates.add(j);
        }
      }
    }
    for (const j of candidates) represented.add(j);
    const [j] = candidates;
    const b = j === undefined ? null : fields(live[j]);
    matches[i] = j;
    if (candidates.size > 1) ambiguous.set(i, [...candidates]);
    let reason;
    if (repeated.has(uuid)) reason = 'Repeated backup UUID';
    else if (candidates.size > 1) reason = candidates.size + ' possible contacts in the active log';
    else if (b && ['STATION_CALLSIGN', 'OPERATOR', 'OWNER_CALLSIGN'].some(k => upper(a[k]) !== upper(b[k]))) {
      reason = 'Station or operator differs';
    } else if (linked && uuid && uuid === uuidOf(b)?.toLowerCase()) {
      groups[differences(a, b).length ? 'changed' : 'unchanged'].push(i);
      continue;
    } else if (linked) {
      groups.merged.push(i);
      continue;
    } else if (b) reason = 'Possible duplicate without a shared UUID';
    else if (!uuid) reason = 'Missing or invalid backup UUID';
    else {
      groups.missing.push(i);
      continue;
    }
    reasons[i] = reason;
    groups.review.push(i);
  }
  for (let j = 0; j < live.length; j++) if (!represented.has(j)) groups.current.push(j);
  const plan = planMissing({ missing: groups.missing, recordAt: i => fields(backup[i]),
    total: backup.length, liveCount: live.length, profile, progress });
  const after = stat();
  if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(k => before[k] !== after[k])) {
    throw new Error('The active logbook changed during comparison. Compare again.');
  }
  const counts = Object.fromEntries(Object.entries(groups).map(([k, rows]) => [k, rows.length]));
  function page(group, offset, candidate) {
    if (!Object.hasOwn(groups, group) || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid page.');
    // A candidate request fetches just one alternative for one review row.
    if (candidate !== undefined && (group !== 'review' || !Number.isSafeInteger(candidate) ||
        candidate < 0 || candidate >= (ambiguous.get(groups.review[offset])?.length || 0))) {
      throw new Error('Invalid candidate.');
    }
    return groups[group].slice(offset, offset + (candidate === undefined ? PAGE : 1)).map(i => {
      const current = group === 'current';
      const a = current ? null : fields(backup[i]);
      const options = group === 'review' ? ambiguous.get(i) : null;
      const j = current ? i : options ? options[candidate ?? 0] : matches[i];
      const b = j === undefined ? null : fields(live[j]);
      const changes = a && b ? differences(a, b) : [];
      const review = group === 'changed'
        ? reviewChanges(a, b, changes, profile, backupAliases.has(uuidOf(a).toLowerCase())) : undefined;
      return { index: current ? null : i, backup: a, live: b, reason: current ? '' : reasons[i],
        recovery: group === 'missing' ? { reason: plan.reason(i) || null } : undefined,
        candidates: options?.length, candidate: candidate ?? 0, changes, review };
    });
  }

  function fieldPlan(index, names, replace = false) {
    const offset = groups.changed.indexOf(index);
    if (offset < 0) throw new Error('Select a changed contact.');
    const row = page('changed', offset)[0];
    const edit = require('./logbook-field-recovery').selectFields(row, names, matches[index], replace);
    return { edit, call: row.live.CALL, date: row.live.QSO_DATE, time: row.live.TIME_ON };
  }

  async function exportSelected(indices, destination) {
    if (!Array.isArray(indices) || !indices.length || new Set(indices).size !== indices.length ||
        indices.some(i => !Number.isSafeInteger(i) || i < 0 || i >= backup.length)) throw new Error('Invalid backup selection.');
    if (path.resolve(destination) === path.resolve(file)) throw new Error('Choose a different file from the active logbook.');
    const handle = await fs.promises.open(destination, 'wx', 0o600);
    try {
      await pipeline(async function* () {
        yield ADIF_HEADER;
        for (const i of indices.slice().sort((a, b) => a - b)) yield backup[i] + '<EOR>\n';
      }, handle.createWriteStream({ flush: true }));
    } catch (err) {
      await handle.close();
      await fs.promises.unlink(destination);
      throw err;
    }
  }
  const baseline = { file, dir: logbookBackups(root, file).dir, id, backupHash: version.sha256,
    liveHash: hash.digest('hex'), parsedHash: parsed.digest('hex'), contacts: live.length };
  return { baseline, summary: { counts, localPlan: plan.summary, created: version.created, compared: Date.now(), contacts: live.length, pageSize: PAGE },
    page, fieldPlan, exportSelected, select: plan.select, recoveryRows: indices => plan.select(indices).indices.map(i => fields(backup[i])) };
}

module.exports = { compare };
