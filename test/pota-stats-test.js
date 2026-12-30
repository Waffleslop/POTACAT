'use strict';
// #1268: the POTA Stats panel follows the band and mode filters, with an
// "All contacts" choice that keeps the old counts.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { readSrc } = require('./_src');
const S = require('../lib/pota-stats');
const { matches: modeMatches } = require('../lib/spot-mode-filter');

const parksData = new Map([
  ['US-0001', { qsoCount: 5, location: 'US-PA' }],
  ['US-0002', { qsoCount: 2, location: 'US-PA' }],
  ['US-0003', { qsoCount: 1, location: 'US-OH' }],
  ['CA-0001', { reference: 'CA-0001' }], // found in the log only: no CSV count, no location
]);
const isPark = (r) => parksData.has(r);
const worked = new Map([
  ['K1ABC', [{ ref: 'US-0001', band: '20M', mode: 'SSB' }, { ref: 'US-0001', band: '40M', mode: 'CW' }]],
  ['W2DEF', [{ ref: 'US-0002,US-0003', band: '20M', mode: 'CW' }]], // a two-fer
  ['VE3GHI', [{ ref: 'CA-0001', band: '20M', mode: 'FT8' }]],
  ['N4JKL', [{ ref: '', band: '20M', mode: 'SSB' }, { ref: 'W4C/CM-001', band: '20M', mode: 'SSB' }]], // no park; a SOTA ref
]);

test('scope: a stored value is read safely; anything unknown follows the filters', () => {
  assert.strictEqual(S.normScope('all'), 'all');
  assert.strictEqual(S.normScope('filters'), 'filters');
  assert.strictEqual(S.normScope(undefined), 'filters');
  assert.strictEqual(S.normScope('bogus'), 'filters');
});

test('the counts follow the filters only when a band or mode filter is set', () => {
  assert.strictEqual(S.followsFilters('filters', null, null), false, 'no filter: all contacts');
  assert.strictEqual(S.followsFilters('filters', new Set(['20m']), null), true);
  assert.strictEqual(S.followsFilters('filters', null, new Set(['CW'])), true);
  assert.strictEqual(S.followsFilters('all', new Set(['20m']), new Set(['CW'])), false, 'All contacts wins');
});

test('All contacts: the park list and the CSV counts, as before', () => {
  assert.deepStrictEqual(S.allStats(parksData), { parks: 4, qsos: 8, locations: 2 });
});

test('#1277 All contacts: parks the CSV does not cover count their QSOs from the log', () => {
  // CSV covers US-0001..3 (8 QSOs); CA-0001 is log-only: its one log QSO is added.
  assert.deepStrictEqual(S.allStats(parksData, { workedQsos: worked, isPark }), { parks: 4, qsos: 9, locations: 2 });
});

test('#1277 no CSV loaded: Park QSOs comes from the log, not 0', () => {
  const logOnly = new Map([['US-0001', { reference: 'US-0001' }], ['US-0002', { reference: 'US-0002' }], ['US-0003', { reference: 'US-0003' }], ['CA-0001', { reference: 'CA-0001' }]]);
  const isP = (r) => logOnly.has(r);
  assert.deepStrictEqual(S.allStats(logOnly), { parks: 4, qsos: 0, locations: 0 }, 'without the log, as before');
  // K1ABC 2, the W2DEF two-fer once, VE3GHI 1; N4JKL has no park.
  assert.deepStrictEqual(S.allStats(logOnly, { workedQsos: worked, isPark: isP }), { parks: 4, qsos: 4, locations: 0 });
});

test('#1277 a two-fer with one CSV park and one log-only park counts once', () => {
  const mixed = new Map([['US-0002', { qsoCount: 3, location: 'US-PA' }], ['US-0003', { reference: 'US-0003' }]]);
  const w = new Map([['W2DEF', [{ ref: 'US-0002,US-0003', band: '20M', mode: 'CW' }]], ['K1ABC', [{ ref: 'US-0002', band: '40M', mode: 'CW' }]]]);
  assert.deepStrictEqual(S.allStats(mixed, { workedQsos: w, isPark: (r) => mixed.has(r) }), { parks: 2, qsos: 4, locations: 1 },
    'CSV 3, plus the two-fer once; the US-0002-only QSO is already in the CSV count');
});

test('the renderer hands the log to allStats', () => {
  const app = readSrc(path.join(__dirname, '..', 'renderer', 'app.js'));
  assert.ok(/PotaStats\.allStats\(workedParksData,\s*\{\s*workedQsos/.test(app));
});

test('a band filter counts the log QSOs and parks on that band', () => {
  const st = S.filteredStats({ workedQsos: worked, isPark, workedParksData: parksData, bands: new Set(['20m']), modes: null, modeMatches });
  assert.deepStrictEqual(st, { parks: 4, qsos: 3, locations: 2 }, 'US-0001 SSB, the two-fer (one QSO, two parks), CA-0001 FT8');
});

test('band and mode filters together', () => {
  const st = S.filteredStats({ workedQsos: worked, isPark, workedParksData: parksData, bands: new Set(['20m']), modes: new Set(['CW']), modeMatches });
  assert.deepStrictEqual(st, { parks: 2, qsos: 1, locations: 2 });
  const cw = S.filteredStats({ workedQsos: worked, isPark, workedParksData: parksData, bands: null, modes: new Set(['CW']), modeMatches });
  assert.deepStrictEqual(cw, { parks: 3, qsos: 2, locations: 2 });
});

test('the mode filter uses the spot filter rule: SSB takes USB and LSB', () => {
  const w = new Map([['K1ABC', [{ ref: 'US-0001', band: '20M', mode: 'USB' }]]]);
  const st = S.filteredStats({ workedQsos: w, isPark, workedParksData: parksData, bands: null, modes: new Set(['SSB']), modeMatches });
  assert.strictEqual(st.qsos, 1);
});

test('nothing on the chosen band: zeros, not the whole log', () => {
  const st = S.filteredStats({ workedQsos: worked, isPark, workedParksData: parksData, bands: new Set(['6m']), modes: null, modeMatches });
  assert.deepStrictEqual(st, { parks: 0, qsos: 0, locations: 0 });
});

test('New on Air Now: one per park, on the filtered bands and modes when following', () => {
  const spots = [
    { source: 'pota', reference: 'US-0009', band: '20m', mode: 'CW' },
    { source: 'pota', reference: 'US-0009', band: '40m', mode: 'CW' },
    { source: 'pota', reference: 'US-0008', band: '40m', mode: 'SSB' },
    { source: 'pota', reference: 'US-0001', band: '20m', mode: 'SSB' }, // worked: not new
    { source: 'sota', reference: 'W4C/CM-001', band: '20m', mode: 'CW' },
  ];
  const isAtno = (r) => !parksData.has(r);
  assert.strictEqual(S.newOnAir(spots, { isAtno, bands: null, modes: null, modeMatches }), 2);
  assert.strictEqual(S.newOnAir(spots, { isAtno, bands: new Set(['20m']), modes: null, modeMatches }), 1);
  assert.strictEqual(S.newOnAir(spots, { isAtno, bands: new Set(['40m']), modes: new Set(['SSB']), modeMatches }), 1);
});

test('the panel offers the choice and the main window uses the module', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
  const app = readSrc(path.join(root, 'renderer', 'app.js'));
  assert.ok(/<select id="parks-stats-scope"[\s\S]*?<option value="filters">Band and mode filters<\/option>[\s\S]*?<option value="all">All contacts<\/option>/.test(html));
  assert.ok(html.indexOf('../lib/pota-stats.js') > 0 && html.indexOf('../lib/pota-stats.js') < html.indexOf('src="app.js"'), 'loaded before app.js');
  assert.ok(/PotaStats\.followsFilters\(potaStatsScope, bands, modes\)/.test(app));
  assert.ok(/saveSettings\(\{ potaStatsScope \}\)/.test(app), 'the choice is remembered');
});
