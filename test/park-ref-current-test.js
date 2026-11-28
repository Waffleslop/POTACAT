#!/usr/bin/env node
'use strict';
/**
 * Old POTA park references count as today's (AE5JE): a log from before POTA's
 * 2024 move to ISO codes says K-1234 / VE-1234, spots say US-1234 / CA-1234,
 * and exact-text matching never counted those parks as worked. Also, a logged
 * K- ref made the park loader ask POTA for program "K" ("POTA has no parks for
 * program K").
 *
 * The tables in lib/park-ref-current.js come from scripts/build-old-park-refs.js
 * (POTA's park export of 2024-01-08 against today's, plus POTA's own US
 * territory table, https://docs.pota.app/docs/changes/2024-03-20-united-states.html).
 *
 * Run: node test/park-ref-current-test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readSrc } = require('./_src');
const R = require('../lib/park-ref-current');
const P = require('../lib/pota-parks-db');
const WorkedEntry = require('../lib/worked-entry');
const { parseWorkedQsos } = require('../lib/adif');
const { decideWorkedBefore } = require('../lib/worked-before');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}

const OLD = '20230615'; // a QSO from before the change
const PROGRAMS = new Set(require('./fixtures/pota-programs.json').programs.map((p) => p.prefix));

test('old prefixes map to today\'s program with the same number (4 and 5 digits)', () => {
  const cases = {
    'K-1234': 'US-1234', 'K-0001': 'US-0001', 'K-11099': 'US-11099', 'k-1234': 'US-1234', ' K-1234 ': 'US-1234',
    'VE-1481': 'CA-1481', 'G-0001': 'GB-0001', 'OH-0235': 'FI-0235', 'F-0175': 'FR-0175', 'I-0299': 'IT-0299',
    'VK-0761': 'AU-0761', 'ZL-0001': 'NZ-0001', 'DA-0001': 'DE-0001', 'EA-1661': 'ES-1661', 'JA-0001': 'JP-0001',
    'SP-1760': 'PL-1760', 'ON-0083': 'BE-0083', 'XE-0001': 'MX-0001', 'HL-0031': 'KR-0031', 'EI-0037': 'IE-0037',
    'CE9-0001': 'AQ-0001', 'HB0-0001': 'LI-0001', 'S5-0001': 'SI-0001', '9A-0001': 'HR-0001',
  };
  for (const [from, to] of Object.entries(cases)) assert.strictEqual(R.currentParkRef(from, OLD), to, from);
});

test('every program the table maps to is a live POTA program', () => {
  const src = readSrc(path.join(__dirname, '..', 'lib', 'park-ref-current.js'));
  const block = src.slice(src.indexOf('var OLD_PROGRAMS'), src.indexOf('var REUSED'));
  const targets = [...block.matchAll(/'[A-Z0-9]+':'([A-Z0-9]+)'/g)].map((m) => m[1]);
  assert.ok(targets.length > 50, 'table filled');
  assert.deepStrictEqual([...new Set(targets)].filter((t) => !PROGRAMS.has(t)), []);
});

test('renumbered parks go to their new reference (POTA\'s US territory table)', () => {
  assert.strictEqual(R.currentParkRef('K-0110'), 'GU-0001');   // Guam
  assert.strictEqual(R.currentParkRef('K-0103'), 'PR-0001');   // El Yunque
  assert.strictEqual(R.currentParkRef('K-0066'), 'VI-0001');   // Virgin Islands
  assert.strictEqual(R.currentParkRef('K-0394'), 'UM-0009');   // Wake Island
  assert.strictEqual(R.currentParkRef('K-0053'), 'AS-0001');   // American Samoa
  assert.strictEqual(R.currentParkRef('GM-0001', OLD), 'GB-0806'); // Abernethy (Scotland folded into GB)
});

test('current refs, test refs and non-park strings come back unchanged', () => {
  for (const v of ['US-1234', 'CA-0001', 'GB-0001', 'FI-0003', 'US-11099', 'K-TEST', 'US-TEST', 'NA-001', 'KFF-1234',
    'W7W/LC-001', 'US-123', 'K-123456', 'hello', '']) {
    assert.strictEqual(R.currentParkRef(v), v, v);
    assert.strictEqual(R.currentParkRef(v, '20260101'), v, v);
  }
  // On a QSO from before the change, CA- was Chile (Canada was VE-).
  assert.strictEqual(R.currentParkRef('CA-0001', OLD), 'CL-0001');
  assert.strictEqual(R.currentParkRef(null), null);
  assert.strictEqual(R.currentParkRef(undefined), undefined);
});

test('a prefix that is another country today maps only on a QSO dated before the change', () => {
  // VE is Venezuela now, Canada before; SM San Marino now, Sweden before.
  assert.strictEqual(R.currentParkRef('VE-1481', '20230615'), 'CA-1481');
  assert.strictEqual(R.currentParkRef('VE-1481', '2023-06-15'), 'CA-1481');
  assert.strictEqual(R.currentParkRef('VE-1481', '20250101'), 'VE-1481');
  assert.strictEqual(R.currentParkRef('VE-1481'), 'VE-1481');
  assert.strictEqual(R.currentParkRef('SM-0307', '20231201'), 'SE-0307');
  assert.strictEqual(R.currentParkRef('SM-0307', '20260101'), 'SM-0307');
  // K was never another program: no date needed.
  assert.strictEqual(R.currentParkRef('K-1234', '20260101'), 'US-1234');
});

test('a field with several refs maps each and keeps the separators', () => {
  assert.strictEqual(R.currentParkRefs('K-1234,K-5678'), 'US-1234,US-5678');
  assert.strictEqual(R.currentParkRefs('K-1234, US-0001'), 'US-1234, US-0001');
  assert.strictEqual(R.currentParkRefs('XK-1234'), 'XK-1234');
  assert.strictEqual(R.currentParkRefs(''), '');
});

test('currentProgram and the parks DB loader program: K asks for US, not K', () => {
  assert.strictEqual(R.currentProgram('K'), 'US');
  assert.strictEqual(R.currentProgram('oh'), 'FI');
  assert.strictEqual(R.currentProgram('US'), 'US');
  assert.strictEqual(R.currentProgram('VE'), 'VE');
  assert.strictEqual(P.currentProgramOfRef('K-1234'), 'US');
  assert.strictEqual(P.currentProgramOfRef('K-0110'), 'GU');
  assert.strictEqual(P.currentProgramOfRef('K-0'), 'US'); // the search box's "K-" probe
  assert.strictEqual(P.currentProgramOfRef('FI-0003'), 'FI');
  assert.strictEqual(P.currentProgramOfRef('nonsense'), '');
  assert.strictEqual(P.currentParkRef, R.currentParkRef);
});

const MAIN = readSrc(path.join(__dirname, '..', 'main.js'));
function body(marker, len) { const at = MAIN.indexOf(marker); assert.ok(at >= 0, marker); return MAIN.slice(at, at + (len || 900)); }

test('the park loader resolves the program through the old-prefix map', () => {
  assert.ok(/const program = ParksDb\.currentProgramOfRef\(ref\);/.test(body('async function ensureParksForRef(')));
  assert.ok(/const program = ParksDb\.currentProgramOfRef\(ref\);/.test(body('function parksListForRef(')));
  assert.ok(/ParksDb\.currentParkRef\(/.test(body('function parkInfoFor(')));
});

test('worked parks are keyed by today\'s form (log harvest, local list, hunter CSV, live log)', () => {
  assert.ok(/ParksDb\.currentParkRef\(r, q\.QSO_DATE\)/.test(body('function harvestParksFromLog(', 1400)));
  const load = body('function loadWorkedParks(', 2600);
  assert.ok(/ParksDb\.currentParkRef\(ref\)/.test(load), 'hunter CSV keys');
  assert.ok(/ParksDb\.currentParkRef\(raw\)/.test(load), 'local list');
  assert.ok(/const loggedParkRef = ParksDb\.currentParkRefs\(/.test(MAIN), 'live log');
});

test('a logged K-1234 reads as US-1234 in the worked list; the record is untouched', () => {
  const rec = { CALL: 'W1AW', QSO_DATE: OLD, BAND: '20M', MODE: 'SSB', SIG: 'POTA', SIG_INFO: 'K-1234' };
  const r = WorkedEntry.fromRecord(rec);
  assert.strictEqual(r.entry.ref, 'US-1234');
  assert.strictEqual(rec.SIG_INFO, 'K-1234');
  assert.strictEqual(WorkedEntry.fromRecord({ CALL: 'W1AW', POTA_REF: 'K-1234,K-0110' }).entry.ref, 'US-1234,GU-0001');
  assert.strictEqual(WorkedEntry.fromRecord({ CALL: 'W1AW', MY_SIG: 'POTA', MY_SIG_INFO: 'K-0001' }).entry.myRef, 'US-0001');
  // Another program's SIG_INFO is not a POTA ref.
  assert.strictEqual(WorkedEntry.fromRecord({ CALL: 'W1AW', SIG: 'WWFF', SIG_INFO: 'K-1234' }).entry.ref, 'K-1234');
});

test('a log with K-1234 marks the US-1234 spot as worked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-oldref-'));
  const file = path.join(dir, 'log.adi');
  fs.writeFileSync(file, '<EOH>\n<CALL:4>W1AW <QSO_DATE:8>' + OLD + ' <BAND:3>20M <MODE:3>SSB <SIG:4>POTA <SIG_INFO:6>K-1234 <EOR>\n');
  try {
    const worked = parseWorkedQsos(file);
    const entries = worked.get('W1AW');
    assert.strictEqual(entries[0].ref, 'US-1234');
    // Same call, same park, same day, same band and mode: already worked.
    const d = decideWorkedBefore(entries, { band: '20M', mode: 'SSB', activatorRefs: ['US-1234'], todayUtc: OLD });
    assert.strictEqual(d.reason, 'park-today');
    assert.strictEqual(fs.readFileSync(file, 'utf8').includes('K-1234'), true, 'log file unchanged');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ECHOCAT Web gets the same mapping (inlined before worked-entry)', () => {
  const html = readSrc(path.join(__dirname, '..', 'renderer', 'remote.html'));
  const a = html.indexOf('<!-- park-ref-current-js -->'), b = html.indexOf('<!-- worked-entry-js -->');
  assert.ok(a >= 0 && a < b, 'park-ref-current before worked-entry');
  const rs = readSrc(path.join(__dirname, '..', 'lib', 'remote-server.js'));
  assert.ok(rs.includes("['park-ref-current-js', 'park-ref-current.js']"));
  // The page build: window.ParkRefCurrent, then window.WorkedEntry uses it.
  const win = {};
  const load = (f) => new Function('self', readSrc(path.join(__dirname, '..', 'lib', f)))(win);
  load('adif-mode.js'); load('park-ref-current.js'); load('worked-entry.js');
  assert.strictEqual(win.WorkedEntry.fromRecord({ CALL: 'W1AW', SIG_INFO: 'K-1234' }).entry.ref, 'US-1234');
});

test('isPotaRef knows old program prefixes the callsign table lacks', () => {
  for (const v of ['CE9-0001', 'GM-0001', 'HB0-0001']) assert.ok(P.isPotaRef(v), v);
});

console.log(`\nOld park refs: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
