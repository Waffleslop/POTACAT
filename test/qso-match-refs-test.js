'use strict';
// lib/qso-match.js: two records that carry different park / summit / WWFF
// references are not the same contact. A two-fer hunt logs the same station,
// same minute, same frequency twice, one record per park; the cloud pull
// merge, ADIF/QRZ import and Find Duplicates used to treat the second record
// as a duplicate of the first.

const assert = require('assert');
const { sameContact, planImport, findDuplicateGroups } = require('../lib/qso-match');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
}

const base = { CALL: 'K0TST', MODE: 'SSB', FREQ: '14.2850', BAND: '20m', QSO_DATE: '20261128', TIME_ON: '153000' };
const rec = (extra) => ({ ...base, ...extra });

test('two-fer hunt: same call/time/freq, different parks are two contacts', () => {
  const a = rec({ SIG: 'POTA', SIG_INFO: 'US-0001', POTA_REF: 'US-0001' });
  const b = rec({ SIG: 'POTA', SIG_INFO: 'US-0002', POTA_REF: 'US-0002', TIME_ON: '153040' });
  assert.ok(!sameContact(a, b));
  assert.ok(!sameContact(b, a));
});

test('same park in POTA_REF on one side and SIG_INFO on the other still matches', () => {
  assert.ok(sameContact(rec({ POTA_REF: 'US-0001' }), rec({ SIG: 'POTA', SIG_INFO: 'US-0001' })));
  // SIG left empty: a SIG_INFO shaped like a park ref still counts
  assert.ok(sameContact(rec({ POTA_REF: 'US-0001' }), rec({ SIG_INFO: 'us-0001' })));
  assert.ok(!sameContact(rec({ POTA_REF: 'US-0001' }), rec({ SIG_INFO: 'US-0002' })));
});

test('old K- park prefix reads as US-', () => {
  assert.ok(sameContact(rec({ POTA_REF: 'K-1234' }), rec({ POTA_REF: 'US-1234' })));
  assert.ok(sameContact(rec({ SIG: 'POTA', SIG_INFO: 'K-1234' }), rec({ POTA_REF: 'US-1234' })));
});

test('one side without references does not block the match', () => {
  assert.ok(sameContact(rec({ POTA_REF: 'US-0001' }), rec({})));
  assert.ok(sameContact(rec({}), rec({ SIG: 'POTA', SIG_INFO: 'US-0001' })));
  assert.ok(sameContact(rec({ MY_POTA_REF: 'US-0009' }), rec({})));
});

test('a different kind of reference on one side does not block the match', () => {
  // one logger kept the WWFF ref too, the other only the POTA ref
  assert.ok(sameContact(rec({ POTA_REF: 'US-0001', WWFF_REF: 'KFF-0001' }), rec({ POTA_REF: 'US-0001' })));
  assert.ok(!sameContact(rec({ WWFF_REF: 'KFF-0001' }), rec({ WWFF_REF: 'KFF-0002' })));
  assert.ok(!sameContact(rec({ SOTA_REF: 'W0X/AA-001' }), rec({ SOTA_REF: 'W0X/AA-002' })));
  assert.ok(sameContact(rec({ SOTA_REF: 'w0x/aa-001' }), rec({ SIG: 'SOTA', SIG_INFO: 'W0X/AA-001' })));
});

test('a SIG that is not POTA/SOTA/WWFF does not count as a reference', () => {
  assert.ok(sameContact(rec({ POTA_REF: 'US-0001' }), rec({ SIG: 'IOTA', SIG_INFO: 'NA-001' })));
});

test('multi-park field: order and spacing do not matter', () => {
  assert.ok(sameContact(rec({ POTA_REF: 'US-0001,US-0002' }), rec({ POTA_REF: 'US-0002, US-0001' })));
  assert.ok(!sameContact(rec({ POTA_REF: 'US-0001,US-0002' }), rec({ POTA_REF: 'US-0001,US-0003' })));
});

test('activator two-fer: different MY_POTA_REF are two contacts', () => {
  const a = rec({ MY_SIG: 'POTA', MY_SIG_INFO: 'US-0005', MY_POTA_REF: 'US-0005' });
  const b = rec({ MY_SIG: 'POTA', MY_SIG_INFO: 'US-0006', MY_POTA_REF: 'US-0006' });
  assert.ok(!sameContact(a, b));
  assert.ok(sameContact(rec({ MY_POTA_REF: 'K-0005' }), rec({ MY_SIG: 'POTA', MY_SIG_INFO: 'US-0005' })));
});

test('planImport keeps both records of a two-fer hunt', () => {
  const a = rec({ POTA_REF: 'US-0001' });
  const b = rec({ POTA_REF: 'US-0002' });
  const r = planImport([], [a, b]);
  assert.strictEqual(r.fresh.length, 2);
  assert.strictEqual(r.skipped, 0);
  const again = planImport([a, b], [rec({ POTA_REF: 'US-0002' })]);
  assert.strictEqual(again.skipped, 1, 'the same park re-imported is still a duplicate');
});

test('Find Duplicates does not offer a two-fer record for deletion', () => {
  const log = [rec({ POTA_REF: 'US-0001' }), rec({ POTA_REF: 'US-0002' }), rec({ POTA_REF: 'US-0001', TIME_ON: '153100' })];
  const groups = findDuplicateGroups(log);
  assert.deepStrictEqual(groups.map((g) => g.members), [[0, 2]]);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
