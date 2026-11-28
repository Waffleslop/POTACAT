#!/usr/bin/env node
'use strict';
/**
 * Rebuilds the generated tables in lib/park-ref-current.js: which old POTA
 * park references (K-1234, VE-1234, OH-0012 ...) are which park today.
 *
 * POTA moved every program to ISO 3166 codes in February-March 2024
 * (https://docs.pota.app/docs/changes.html). Most parks kept their number
 * (K-0001 -> US-0001); some were renumbered (US territories, Scotland, Wales,
 * Northern Ireland, part of Italy ...). This script compares POTA's own park
 * export from before the change with today's and writes:
 *   OLD_PROGRAMS  old prefix -> program, where most parks kept their number
 *   REUSED        old prefixes that are now another country's program code
 *   MOVED         old ref -> new ref where the number did NOT carry over
 *                 ('' = no confident counterpart: the ref is left as written)
 *
 * Inputs (download them first, then pass the paths):
 *   old.csv       https://web.archive.org/web/20240108142229id_/https://pota.app/all_parks_ext.csv
 *                 (gzip-encoded as served; gunzip it if it does not start with "reference")
 *   current.csv   https://pota.app/all_parks_ext.csv
 *   programs.json https://api.pota.app/programs
 *   us.html       https://docs.pota.app/docs/changes/2024-03-20-united-states.html
 *                 (POTA's own K- -> AS/GU/MP/UM/PR/VI table; it wins over the comparison)
 *
 *   node scripts/build-old-park-refs.js old.csv current.csv programs.json us.html
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const [oldPath, curPath, progPath, usPath] = process.argv.slice(2);
if (!usPath) {
  console.error('usage: node scripts/build-old-park-refs.js old.csv current.csv programs.json us.html');
  process.exit(2);
}

function readText(p) {
  const buf = fs.readFileSync(p);
  return (buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf).toString('utf8');
}
function csvRow(l) {
  const out = []; let i = 0;
  while (i < l.length) {
    if (l[i] === '"') {
      let v = ''; i++;
      while (i < l.length) {
        if (l[i] === '"') { if (l[i + 1] === '"') { v += '"'; i += 2; continue; } i++; break; }
        v += l[i++];
      }
      out.push(v); if (l[i] === ',') i++;
    } else {
      let j = l.indexOf(',', i); if (j < 0) j = l.length;
      out.push(l.slice(i, j)); i = j + 1;
    }
  }
  return out;
}
function parseParks(p) {
  return readText(p).split(/\r?\n/).slice(1).filter(Boolean).map((l) => {
    const c = csvRow(l);
    return { ref: c[0].toUpperCase(), name: c[1] || '', lat: +c[5] || 0, lon: +c[6] || 0 };
  });
}

const old = parseParks(oldPath);
const cur = parseParks(curPath);
const programs = new Set(JSON.parse(readText(progPath)).map((p) => String(p.programPrefix).toUpperCase()));
const curBy = new Map(cur.map((p) => [p.ref, p]));

const STOP = new Set(('national park state provincial nature reserve natura 2000 wildlife management area forest '
  + 'recreation conservation protected site historic historical regional county and the del de la des du di le les '
  + 'der und von reserva parque natural area areal refuge sanctuary monument').split(' '));
const fold = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const flat = (s) => fold(s).replace(/[^a-z0-9]/g, '');
const words = (s) => new Set(fold(s).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length >= 3 && !STOP.has(w)));
// How sure two names are the same park: 3 identical, 2 one contains the
// other, 1 most distinctive words shared, 0 not the same.
function nameScore(a, b) {
  const A = flat(a), B = flat(b);
  if (!A || !B) return 0;
  if (A === B) return 3;
  if (Math.min(A.length, B.length) >= 6 && (A.includes(B) || B.includes(A))) return 2;
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return 0;
  let n = 0; for (const w of x) if (y.has(w)) n++;
  const need = Math.min(x.size, y.size) === 1 ? 1 : 2;
  return n >= need && n / Math.max(x.size, y.size) >= 0.75 ? 1 : 0;
}
const sameName = (a, b) => nameScore(a, b) > 0;
function km(a, b) {
  const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}
const cellOf = (lat, lon) => Math.floor(lat * 10) + ',' + Math.floor(lon * 10);
const grid = new Map();
for (const p of cur) { const k = cellOf(p.lat, p.lon); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(p); }
function near(o, maxKm) {
  const out = [], la = Math.floor(o.lat * 10), lo = Math.floor(o.lon * 10);
  const span = Math.ceil(maxKm / 11) + 1, spanLon = Math.min(36, Math.ceil(span / Math.max(0.1, Math.cos(o.lat * Math.PI / 180))));
  for (let i = -span; i <= span; i++) for (let j = -spanLon; j <= spanLon; j++) {
    for (const p of grid.get((la + i) + ',' + (lo + j)) || []) { const d = km(o, p); if (d <= maxKm) out.push([p, d]); }
  }
  return out.sort((a, b) => a[1] - b[1]);
}
const placeholder = (o) => /^DELETED ENTRY/i.test(o.name) || (!o.lat && !o.lon);
const isTest = (ref) => /-TEST$/.test(ref);

const byPrefix = new Map();
for (const o of old) {
  if (isTest(o.ref)) continue;
  const pre = o.ref.split('-')[0];
  if (!byPrefix.has(pre)) byPrefix.set(pre, []);
  byPrefix.get(pre).push(o);
}

const OLD_PROGRAMS = {}, MOVED = {}, MOVE_RANK = {}, REUSED = new Set(), report = [];
for (const [pre, list] of [...byPrefix.entries()].sort()) {
  // Where did refs go with their number intact?
  const count = {};
  for (const o of list) {
    const num = o.ref.split('-')[1];
    const hit = near(o, 1).find(([p]) => p.ref.split('-')[1] === num && sameName(o.name, p.name));
    if (hit) { const d = hit[0].ref.split('-')[0]; count[d] = (count[d] || 0) + 1; }
  }
  const best = Object.entries(count).sort((a, b) => b[1] - a[1])[0];
  if (best && best[0] === pre) { report.push(`${pre}: unchanged program`); continue; }
  const share = best ? best[1] / list.length : 0;
  const main = best && share >= 0.5 ? best[0] : '';
  if (main) OLD_PROGRAMS[pre] = main;
  if (programs.has(pre)) REUSED.add(pre);
  let moved = 0, gone = 0;
  for (const o of list) {
    const num = o.ref.split('-')[1];
    const c = main ? curBy.get(main + '-' + num) : null;
    if (c && sameName(o.name, c.name)) continue;                 // kept its number
    if (placeholder(o)) { if (c) { MOVED[o.ref] = ''; gone++; } continue; }
    // The best-named park within 30 km (an exact name may have moved a few
    // km when POTA cleaned up coordinates), nearest first among equals.
    const to = near(o, 30).map(([p, dist]) => [p, dist, nameScore(o.name, p.name)])
      .filter(([, dist, sc]) => sc >= 2 || (sc === 1 && dist <= 5))
      .sort((x, y) => y[2] - x[2] || x[1] - y[1])[0];
    if (to && (!main || to[0].ref !== main + '-' + num)) { MOVED[o.ref] = to[0].ref; MOVE_RANK[o.ref] = [to[2], to[1]]; moved++; continue; }
    if (c && km(o, c) < 1) continue;                             // renamed in place
    if (main) { MOVED[o.ref] = ''; gone++; }                     // no confident counterpart
  }
  report.push(`${pre}: ${main ? '-> ' + main + ' (' + (share * 100).toFixed(1) + '% kept the number)' : 'no prefix rule ('
    + (share * 100).toFixed(0) + '% kept)'}, ${list.length} refs, ${moved} moved, ${gone} left as written${REUSED.has(pre) ? ', prefix reused' : ''}`);
}

// One park today is one park then: when several old refs landed on the same
// new ref (similar names side by side), only the best-named, nearest keeps it.
const byTarget = new Map();
for (const [k, v] of Object.entries(MOVED)) if (v) { if (!byTarget.has(v)) byTarget.set(v, []); byTarget.get(v).push(k); }
let dropped = 0;
for (const [, keys] of byTarget) {
  if (keys.length < 2) continue;
  keys.sort((a, b) => MOVE_RANK[b][0] - MOVE_RANK[a][0] || MOVE_RANK[a][1] - MOVE_RANK[b][1]);
  const [r0, r1] = [MOVE_RANK[keys[0]], MOVE_RANK[keys[1]]];
  const tie = r0[0] === r1[0] && Math.abs(r0[1] - r1[1]) < 0.01;
  for (const k of keys.slice(tie ? 0 : 1)) { MOVED[k] = ''; dropped++; }
}
report.push(`many-to-one moves dropped: ${dropped}`);

// POTA's own US-territory table wins.
const us = readText(usPath).replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const usBody = us.slice(us.indexOf('American Samoa (AS)'));
const pairRe = /(K-\d{4,5}) .+? ((?:AS|GU|MP|UM|PR|VI)-\d{4})/g;
let m, usPairs = 0;
while ((m = pairRe.exec(usBody))) { MOVED[m[1]] = m[2]; usPairs++; }
report.push(`US territories from POTA's table: ${usPairs}`);

// Drop MOVED entries for prefixes that are neither a prefix rule nor moved anywhere useful.
for (const [k, v] of Object.entries(MOVED)) if (!v && !OLD_PROGRAMS[k.split('-')[0]]) delete MOVED[k];

const sortRef = (a, b) => { const [pa, na] = a.split('-'), [pb, nb] = b.split('-'); return pa < pb ? -1 : pa > pb ? 1 : (+na) - (+nb); };
const oldProgLines = Object.keys(OLD_PROGRAMS).sort().map((k) => `'${k}':'${OLD_PROGRAMS[k]}'`);
const movedLines = Object.keys(MOVED).sort(sortRef).map((k) => `'${k}':'${MOVED[k]}'`);
const wrap = (items, per) => { const rows = []; for (let i = 0; i < items.length; i += per) rows.push('    ' + items.slice(i, i + per).join(',') + ','); return rows.join('\n'); };
const block = [
  '  // BEGIN GENERATED by scripts/build-old-park-refs.js (do not edit by hand)',
  '  var OLD_PROGRAMS = {',
  wrap(oldProgLines, 10),
  '  };',
  `  var REUSED = '${[...REUSED].sort().join(' ')}'.split(' ');`,
  '  var MOVED = {',
  wrap(movedLines, 6),
  '  };',
  '  // END GENERATED',
].join('\n');

const target = path.join(__dirname, '..', 'lib', 'park-ref-current.js');
const src = fs.readFileSync(target, 'utf8');
const re = /  \/\/ BEGIN GENERATED[\s\S]*?\/\/ END GENERATED/;
if (!re.test(src)) { console.error('markers not found in ' + target); process.exit(1); }
const eol = src.includes('\r\n') ? '\r\n' : '\n';
fs.writeFileSync(target, src.replace(re, () => block.split('\n').join(eol)));
console.log(report.join('\n'));
console.log(`OLD_PROGRAMS ${Object.keys(OLD_PROGRAMS).length}, REUSED ${REUSED.size}, MOVED ${Object.keys(MOVED).length}`);
