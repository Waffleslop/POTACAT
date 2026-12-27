'use strict';

const fs = require('fs');
const { usStateZones, usAreaZones, usAreaState } = require('./us-state-zones');

/**
 * Parse a cty.dat file into a database of DXCC entities and prefix mappings.
 *
 * cty.dat format (per entity block):
 *   Line 1: Name: CQ-Zone: ITU-Zone: Continent: Lat: Lon: UTC-offset: Primary-Prefix:
 *   Line 2+: Comma-separated prefix list ending with semicolon
 *   Prefixes starting with '=' are exact-match callsigns
 *   Prefixes may have modifiers in parentheses/brackets (ignored here)
 */
function loadCtyDat(filePath) {
  const content = fs.readFileSync(filePath, 'utf-8');
  // Split on any newline variant — AD1C distributes cty.dat with LF, but
  // unzipped through Windows tools it can arrive with CRLF. A bare \n
  // split leaves a trailing \r on every line, which then sneaks into
  // prefix-block keys (e.g. ";\r" at end of block → "TX9W;" ending up
  // as the key, breaking TX9W lookups for Marquesas). (S50U 2026-04)
  const lines = content.split(/\r?\n/);

  const entities = [];
  const prefixMap = {};  // prefix -> entity number
  const exactMap = {};   // exact callsign -> entity number
  // Per-prefix / per-call zone overrides: cty.dat writes "(n)" for a CQ zone
  // and "[n]" for an ITU zone after any prefix that differs from its
  // entity's (a Canadian or Russian district, say). Stored only when present.
  const prefixZones = {};
  const exactZones = {};

  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trimEnd();
    // Entity header lines start in column 1 (not whitespace)
    if (!line || line.startsWith(' ') || line.startsWith('\t')) {
      i++;
      continue;
    }

    // Parse entity header: fields separated by colons
    const parts = line.split(':').map((s) => s.trim());
    if (parts.length < 8) {
      i++;
      continue;
    }

    const entity = {
      name: parts[0],
      cqZone: parseInt(parts[1], 10),
      ituZone: parseInt(parts[2], 10),
      continent: parts[3],
      lat: parseFloat(parts[4]),
      lon: -parseFloat(parts[5]),  // cty.dat stores West longitude as positive
      utcOffset: parseFloat(parts[6]),
      prefix: parts[7].replace('*', ''),  // primary prefix, strip * marker
    };

    // Entity number = index in array (we'll assign DXCC numbers from prefix lookups)
    const entIdx = entities.length;
    entities.push(entity);

    // Primary prefix maps to this entity
    prefixMap[entity.prefix.toUpperCase()] = entIdx;

    // Collect prefix lines (indented, ending with semicolon)
    i++;
    let prefixBlock = '';
    while (i < lines.length) {
      const pl = lines[i];
      if (!pl.startsWith(' ') && !pl.startsWith('\t') && pl.trim().length > 0 && !pl.trim().startsWith(',')) {
        break;
      }
      prefixBlock += pl;
      const done = pl.trimEnd().endsWith(';');
      i++;
      if (done) break;
    }

    // Parse prefix list. Strip the trailing ";" and any trailing whitespace
    // (belt-and-suspenders in case file has CR remnants or trailing blanks).
    prefixBlock = prefixBlock.replace(/[;\s]+$/, '');
    const prefixes = prefixBlock.split(',').map((p) => p.trim()).filter(Boolean);

    for (const raw of prefixes) {
      // Strip modifiers in parentheses and brackets: (CQ-zone), [ITU-zone], etc.
      let clean = raw.replace(/\([^)]*\)/g, '').replace(/\[[^\]]*\]/g, '').replace(/\{[^}]*\}/g, '').trim();
      if (!clean) continue;
      const cq = raw.match(/\((\d+)\)/);
      const itu = raw.match(/\[(\d+)\]/);
      const zones = (cq || itu)
        ? { cqZone: cq ? parseInt(cq[1], 10) : null, ituZone: itu ? parseInt(itu[1], 10) : null }
        : null;

      if (clean.startsWith('=')) {
        // Exact match callsign
        const key = clean.substring(1).toUpperCase();
        exactMap[key] = entIdx;
        if (zones) exactZones[key] = zones;
      } else {
        prefixMap[clean.toUpperCase()] = entIdx;
        if (zones) prefixZones[clean.toUpperCase()] = zones;
      }
    }
  }

  return { entities, prefixMap, exactMap, prefixZones, exactZones };
}

// KG4 + exactly two letters (KG4AA..KG4ZZ) is Guantanamo Bay; KG4 with a
// one- or three-letter suffix is an ordinary US call (KG4OLE, Virginia, #342).
// cty.dat lists KG4 as Guantanamo, so such calls are looked up as K instead.
// Exact calls from cty.dat are checked before this.
function usKg4Key(uc) {
  return /^KG4([A-Z]|[A-Z]{3})$/.test(uc) ? 'K' : uc;
}

/**
 * Resolve a callsign to a DXCC entity index using the cty.dat database.
 * Returns the entity object or null.
 */
function resolveCallsign(call, db) {
  if (!call || !db) return null;
  const uc = call.toUpperCase().replace(/\/P$|\/M$|\/QRP$|\/MM$|\/AM$/i, '');

  // Check exact match first
  if (db.exactMap[uc] != null) {
    return db.entities[db.exactMap[uc]];
  }

  const key = usKg4Key(uc);
  // Longest prefix match
  let best = null;
  let bestLen = 0;
  for (let len = key.length; len >= 1; len--) {
    const prefix = key.substring(0, len);
    if (db.prefixMap[prefix] != null) {
      if (len > bestLen) {
        bestLen = len;
        best = db.prefixMap[prefix];
      }
      break;  // Since we're going from longest to shortest, first match wins
    }
  }

  return best != null ? db.entities[best] : null;
}

// Suffixes that say how a station operates, not where (dropped before the
// prefix/base decision). "A" is not here: in some countries it names a
// second location, in others nothing.
const OPERATING_MODIFIERS = new Set(['P', 'M', 'MM', 'AM', 'QRP', 'QRPP', 'LH']);

// A US-issued call: A[A-L], K, N or W. A call-area digit after one keeps the
// home entity (W1AW/7; KH6XX/1 is not Baker Howland, which cty.dat lists as KH1).
const US_ISSUED = /^(A[A-L]|[KNW])/;
/** Entities that are one US state: W1AW/KL7 is in Alaska. */
const ONE_STATE_ENTITY = { Alaska: 'AK', Hawaii: 'HI' };

/**
 * BASE/D, a single call-area digit (#522). The digit names the call area,
 * not the entity: W1AW/7 is the United States, JA1ABC/0 Japan. Where
 * cty.dat gives the new area its own entity, cty.dat decides: UA3ABC/9 is
 * Asiatic Russia, UA9ABC/3 European Russia. US-issued calls keep their home
 * entity, and so does a base call cty.dat lists as an exact call.
 */
function callAreaEntity(base, digit, db) {
  const home = resolveCallsign(base, db);
  const keep = { entity: home, home, away: false, at: base };
  // W1AW/7: somewhere in call area 7, so not the home call's zones (#1366).
  if (home && US_ISSUED.test(base) && home === resolveCallsign('K', db)) return { ...keep, zones: usAreaZones(digit), usArea: digit };
  if (!home || US_ISSUED.test(base) || db.exactMap[base] != null) return keep;
  const m = base.match(/^(.*?)(\d)([A-Z]*)$/);
  if (!m || m[2] === digit) return keep;
  const there = resolveCallsign(m[1] + digit, db);
  if (!there || there === home) return keep;
  return { entity: there, home, away: true, at: m[1] + digit };
}

/**
 * The DXCC entity a station is OPERATING from, slash-aware. A prefix or
 * suffix naming another entity wins over the home call: 6W/IK2HKT and
 * IK2HKT/6W are both Senegal, VP2V/GU4YOX is the British Virgin Islands,
 * W1AW/KH6 is Hawaii. A single call-area digit (W1AW/4) keeps the home
 * entity unless cty.dat gives that area its own (callAreaEntity), a US call
 * area with its state (W1AW/7OR) is the United States (usAreaState), and
 * operating modifiers (/P, /M, /QRP) always keep the home entity. The shorter
 * part of A/B is the location, as every logger reads it.
 * Returns { entity, home, away, at, zones?, state?, usArea? } (entity/home may
 * be null), or null for no call or no database. `at` is the part that named the
 * entity; `zones` is set when the call names a US state or call area (see
 * resolveZones), `state` when it names the state, `usArea` when it names only a
 * US call area (W1AW/7).
 */
function resolveOperatingCall(call, db) {
  if (!call || !db) return null;
  const uc = String(call).trim().toUpperCase();
  if (!uc) return null;
  if (db.exactMap[uc] != null) {
    const e = db.entities[db.exactMap[uc]];
    return { entity: e, home: e, away: false, at: uc };
  }
  const parts = uc.split('/').filter((p) => p && !OPERATING_MODIFIERS.has(p));
  if (parts.length === 0) return { entity: null, home: null, away: false, at: '' };
  if (parts.length === 1) {
    const e = resolveCallsign(parts[0], db);
    return { entity: e, home: e, away: false, at: parts[0] };
  }
  // A/B (a third part after the modifiers is rare and ignored).
  let [a, b] = parts;
  if (/^\d$/.test(b)) return callAreaEntity(a, b, db);
  if (/^\d$/.test(a)) return callAreaEntity(b, a, db);
  const [loc, base] = a.length <= b.length ? [a, b] : [b, a];
  const home = resolveCallsign(base, db);
  // W1AW/7OR: a US-issued call in Oregon. The United States, but away: the call
  // names the state, so QRZ's home state and grid (W1AW's are CT, FN31) must not
  // be logged for it.
  const state = US_ISSUED.test(base) ? usAreaState(loc) : '';
  if (state) return { entity: resolveCallsign('K', db), home, away: true, at: loc, zones: usStateZones(state), state };
  const there = resolveCallsign(loc, db);
  if (!there) return { entity: home, home, away: false, at: base };
  const away = !!(home && there !== home) || (!home && !!there);
  const only = away ? ONE_STATE_ENTITY[there.name] : '';
  return { entity: there, home, away, at: loc, ...(only ? { state: only } : {}) };
}

/** Zones of one key (a call or a prefix): cty.dat's override, else its entity's. */
function zonesOfKey(uc, db) {
  let entity = null;
  let over = null;
  if (db.exactMap[uc] != null) {
    entity = db.entities[db.exactMap[uc]];
    over = db.exactZones ? db.exactZones[uc] : null;
  } else {
    const key = usKg4Key(uc);
    for (let len = key.length; len >= 1; len--) {
      const prefix = key.substring(0, len);
      if (db.prefixMap[prefix] != null) {
        entity = db.entities[db.prefixMap[prefix]];
        over = db.prefixZones ? db.prefixZones[prefix] : null;
        break;
      }
    }
  }
  if (!entity) return null;
  const cqZone = over && over.cqZone != null ? over.cqZone : entity.cqZone;
  const ituZone = over && over.ituZone != null ? over.ituZone : entity.ituZone;
  return {
    cqZone: Number.isFinite(cqZone) ? cqZone : null,
    ituZone: Number.isFinite(ituZone) ? ituZone : null,
  };
}

/**
 * CQ and ITU zones of where a callsign is OPERATING (resolveOperatingCall): the
 * override cty.dat gives the matching exact call or prefix, else its entity's.
 * This is what cty.dat KNOWS — a country spanning several zones (W/K, VE, UA9)
 * is only exact where cty.dat lists an override, so a QSO record's own
 * CQZ/ITUZ always wins over this. A US call that names its state or call area
 * (W1AW/7OR, W1AW/7) gets that place's zones (lib/us-state-zones.js, #1366).
 * Returns { cqZone, ituZone } (numbers, or null for "the call does not say":
 * leave it blank, never fall back to the entity's), or null for no entity.
 */
function resolveZones(call, db) {
  const op = resolveOperatingCall(call, db);
  if (!op || !op.entity) return null;
  return op.zones || zonesOfKey(op.at, db);
}

/**
 * Get all entities sorted by name.
 */
function getAllEntities(db) {
  return db.entities.slice().sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = { loadCtyDat, resolveCallsign, resolveOperatingCall, resolveZones, getAllEntities };
