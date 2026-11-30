#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// A QSO started by clicking a station's RR73 or report logs with the grid
// they said earlier on the air (Casey via the echocat session, 2026-11-02).
// Run: node test/heard-grids-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { HeardGrids, BADGE_TTL_MS, gridInMessage, enrichDecodeGrid } = require('../lib/heard-grids');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}

test('remembers the last grid a station said, case-folded, never RR73', () => {
  let t = 0;
  const h = new HeardGrids({ now: () => t });
  assert.ok(h.note('k1abc', 'fn42'));
  assert.strictEqual(h.get('K1ABC'), 'FN42');
  assert.ok(!h.note('K1ABC', 'RR73') && !h.note('K1ABC', '73') && !h.note('', 'FN42'));
  assert.strictEqual(h.get('K1ABC'), 'FN42', 'a non-grid never overwrites');
  h.note('K1ABC', 'FN31');
  assert.strictEqual(h.get('K1ABC'), 'FN31', 'the latest wins');
  assert.strictEqual(h.get('W9XYZ'), '');
});
test('the default memory is 30 minutes, for the log fill and the badge alike', () => {
  let t = 0;
  const h = new HeardGrids({ now: () => t });
  h.note('K1ABC', 'FN42');
  t = 30 * 60000;
  assert.strictEqual(h.get('K1ABC'), 'FN42');
  t = 30 * 60000 + 1;
  assert.strictEqual(h.get('K1ABC'), '', 'a rover is not logged with a grid older than 30 minutes');
  assert.strictEqual(BADGE_TTL_MS, 30 * 60000);
});
test('forgets after the TTL and caps its size', () => {
  let t = 0;
  const h = new HeardGrids({ now: () => t, ttlMs: 1000, max: 2 });
  h.note('A1A', 'FN42'); h.note('B1B', 'FN42'); h.note('C1C', 'FN42');
  assert.strictEqual(h.size, 2, 'oldest dropped');
  assert.strictEqual(h.get('A1A'), '');
  t = 1001;
  assert.strictEqual(h.get('C1C'), '');
});
test('main: every decoded grid is noted; both reply handlers and the auto-log fill a missing grid', () => {
  const main = readSrc(path.join(__dirname, '..', 'main.js'));
  assert.strictEqual((main.match(/enrichDecodeGrid\(r, uc, jtcatHeardGrids, rosterWorkedGrids\);/g) || []).length, 2, 'single-slice and multi-slice decode sites');
  assert.ok(!/r\.newGrid = !rosterWorkedGrids\.has/.test(main), 'no decode site sets the G flag by hand');
  assert.ok(/const theirGrid = data\.theirGrid \|\| data\.grid \|\| jtcatHeardGrids\.get\(call\) \|\| '';/.test(main), 'ECHOCAT reply');
  assert.ok(/if \(!data\.theirGrid && !data\.grid\) \{ const g = jtcatHeardGrids\.get\(data\.call\); if \(g\) data\.grid = g; \}/.test(main), 'JTCAT window reply');
  const al = main.slice(main.indexOf('async function jtcatAutoLog('), main.indexOf('async function jtcatAutoLog(') + 900);
  assert.ok(/if \(!q\.grid\) \{ const g = jtcatHeardGrids\.get\(q\.call\); if \(g\) \{ q\.grid = g;/.test(al), 'auto-log (covers the compressed-reply QSO too)');
});

// The G badge on an RR73, 73 or report (Casey 2026-11-30): the grid the
// station said in the last 30 minutes; a new grid replaces it; a CQ with no
// grid never borrows one (Hunt rule, docs/JTCAT.md).
const MIN = 60000;
function fixture() {
  let t = 0;
  const h = new HeardGrids({ now: () => t });
  return { h, at: (ms) => { t = ms; } };
}
test('the grid at the end of a message, never RR73', () => {
  assert.strictEqual(gridInMessage('CQ K1ABC FN42'), 'FN42');
  assert.strictEqual(gridInMessage('CQ POTA K1ABC fn42'), 'FN42');
  assert.strictEqual(gridInMessage('W9XYZ K1ABC FN42'), 'FN42');
  assert.strictEqual(gridInMessage('W9XYZ K1ABC RR73'), '');
  assert.strictEqual(gridInMessage('W9XYZ K1ABC -12'), '');
  assert.strictEqual(gridInMessage(''), '');
});
test('a CQ with a grid sets G and is remembered', () => {
  const { h } = fixture();
  const r = { text: 'CQ K1ABC FN42' };
  enrichDecodeGrid(r, 'K1ABC', h, new Set());
  assert.strictEqual(r.grid, 'FN42'); assert.strictEqual(r.newGrid, true);
  assert.strictEqual(r.gridFromMemory, undefined, 'said in this message');
  assert.strictEqual(h.get('K1ABC'), 'FN42');
  const w = { text: 'CQ K1ABC FN42' };
  enrichDecodeGrid(w, 'K1ABC', h, new Set(['FN42']));
  assert.strictEqual(w.newGrid, false, 'a worked grid is not new');
});
test('RR73, 73 and a report from the same station show its grid for 30 minutes', () => {
  const { h, at } = fixture();
  enrichDecodeGrid({ text: 'CQ K1ABC FN42' }, 'K1ABC', h, new Set());
  for (const text of ['W9XYZ K1ABC RR73', 'W9XYZ K1ABC 73', 'W9XYZ K1ABC R-07', 'W9XYZ K1ABC -12']) {
    at(12 * MIN + 30000);
    const r = { text };
    enrichDecodeGrid(r, 'K1ABC', h, new Set());
    assert.strictEqual(r.grid, 'FN42', text);
    assert.strictEqual(r.newGrid, true, text);
    assert.strictEqual(r.gridFromMemory, 12, text + ': whole minutes since it was heard');
  }
  at(BADGE_TTL_MS);
  const edge = { text: 'W9XYZ K1ABC RR73' };
  enrichDecodeGrid(edge, 'K1ABC', h, new Set());
  assert.strictEqual(edge.grid, 'FN42', 'still within 30 minutes');
  at(BADGE_TTL_MS + 1);
  const late = { text: 'W9XYZ K1ABC RR73' };
  enrichDecodeGrid(late, 'K1ABC', h, new Set());
  assert.strictEqual(late.grid, undefined, 'after 30 minutes no grid');
  assert.strictEqual(late.newGrid, undefined, 'and no G');
  assert.strictEqual(h.get('K1ABC'), '', 'the log fill forgets it too (30 minutes, Casey 2026-11-30)');
});
test('a rover: a newly decoded grid replaces the remembered one at once', () => {
  const { h, at } = fixture();
  enrichDecodeGrid({ text: 'CQ K1ABC FN42' }, 'K1ABC', h, new Set());
  at(5 * MIN);
  enrichDecodeGrid({ text: 'CQ K1ABC FN43' }, 'K1ABC', h, new Set());
  at(6 * MIN);
  const r = { text: 'W9XYZ K1ABC RR73' };
  enrichDecodeGrid(r, 'K1ABC', h, new Set(['FN42']));
  assert.strictEqual(r.grid, 'FN43');
  assert.strictEqual(r.newGrid, true);
  assert.strictEqual(r.gridFromMemory, 1);
});
test('a CQ with no grid, an unknown station or a worked grid shows no G', () => {
  const { h, at } = fixture();
  enrichDecodeGrid({ text: 'CQ K1ABC FN42' }, 'K1ABC', h, new Set());
  at(MIN);
  const cq = { text: 'CQ K1ABC' };
  enrichDecodeGrid(cq, 'K1ABC', h, new Set());
  assert.strictEqual(cq.grid, undefined, 'Hunt never answers a CQ on a borrowed grid');
  const other = { text: 'K1ABC W9XYZ RR73' };
  enrichDecodeGrid(other, 'W9XYZ', h, new Set());
  assert.strictEqual(other.grid, undefined, 'the grid belongs to the sender only');
  const worked = { text: 'W9XYZ K1ABC RR73' };
  enrichDecodeGrid(worked, 'K1ABC', h, new Set(['FN42']));
  assert.strictEqual(worked.grid, 'FN42');
  assert.strictEqual(worked.newGrid, false);
});
test('a hashed sender <K1ABC> finds the grid K1ABC said', () => {
  const { h } = fixture();
  enrichDecodeGrid({ text: 'CQ K1ABC FN42' }, 'K1ABC', h, new Set());
  const r = { text: 'W9XYZ <K1ABC> RR73' };
  enrichDecodeGrid(r, '<K1ABC>', h, new Set());
  assert.strictEqual(r.grid, 'FN42');
});
test('both badge views say when the grid came from an earlier message', () => {
  const pop = readSrc(path.join(__dirname, '..', 'renderer', 'jtcat-popout.js'));
  const web = readSrc(path.join(__dirname, '..', 'renderer', 'remote.js'));
  assert.ok(/jp-badge-grid[^\n]*d\.gridFromMemory/.test(pop), 'JTCAT window');
  assert.ok(/ft8-badge-grid[^\n]*d\.gridFromMemory/.test(web), 'ECHOCAT Web');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
