'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { recoveryProfile, planMissing } = require('../lib/logbook-recovery-plan');
const { logbookBackups } = require('../lib/logbook-backup');
const { startComparison } = require('../lib/logbook-compare-session');
const { compare } = require('../lib/logbook-compare');
const { ADIF_HEADER, serializeAdifFields } = require('../lib/adif-writer');

const profile = recoveryProfile({ activeProfile: ' k1abc ', myCallsign: 'K1ABC', ownerCallsign: 'K1CLB',
  activatorOnAirCallsign: 'W1X', cloudAccessToken: 'never copy settings into the worker' });
const uuid = n => 'abcdef01-1234-1234-1234-' + String(n).padStart(12, '0');
const q = (n, extra) => ({ CALL: 'W' + n + 'ABC', OPERATOR: 'K1ABC', STATION_CALLSIGN: 'K1ABC',
  QSO_DATE: '20261231', TIME_ON: '235900', BAND: '20m', MODE: 'USB', APP_POTACAT_UUID: uuid(n), ...extra });
function plan(records, options = {}) {
  return planMissing({ profile, missing: records.map((_, i) => i), total: records.length,
    recordAt: i => records[i], liveCount: 12, ...options });
}

test('operator, on-air station and owner are distinct, with uncertain ownership excluded', () => {
  assert.deepEqual(profile, { active: 'K1ABC', operator: 'K1ABC', owner: 'K1CLB', onAir: 'W1X' });
  const rows = [
    q(1, { OPERATOR: ' k1abc ', STATION_CALLSIGN: 'W1X', OWNER_CALLSIGN: 'k1clb' }),
    q(2, { STATION_CALLSIGN: 'K1ABC/P' }), q(3, { STATION_CALLSIGN: 'K1ABC/3' }),
    q(4, { OPERATOR: 'W2XYZ' }), q(5, { OPERATOR: '' }), q(6, { STATION_CALLSIGN: '' }),
    q(7, { STATION_CALLSIGN: 'K1ABC/W2XYZ' }), q(8, { OWNER_CALLSIGN: 'K9XYZ' }),
    q(9, { APP_POTACAT_GUEST_PASS: '1' }),
  ];
  const original = structuredClone(rows);
  const result = plan(rows);
  assert.deepEqual(result.select('all').indices, [0, 1, 2]);
  assert.deepEqual(result.summary, { eligible: 3, excluded: 6 });
  assert.match(result.reason(3), /Different operator/);
  assert.match(result.reason(7), /owner/);
  assert.deepEqual(rows, original);
  for (const p of [recoveryProfile(), { ...profile, active: 'W2XYZ' }]) {
    assert.equal(plan(rows, { profile: p }).summary.eligible, 0);
  }
});

test('missing or ambiguous identity, merge aliases and incomplete contact details are export only', () => {
  const rows = [q(1, { APP_POTACAT_UUID: undefined }), q(2, { APP_POTACAT_UUID: 'bad' }),
    q(3), q(4, { APP_POTACAT_UUID: uuid(3).toUpperCase() }), q(5),
    q(6, { APP_POTACAT_MERGED_UUIDS: uuid(7) + ', ' + uuid(5).toUpperCase() }),
    q(8, { QSO_DATE: '20260230' }), q(9, { TIME_ON: '240000' }), q(10, { MODE: '' }),
    q(11, { BAND: '', FREQ: 'NaN' })];
  assert.equal(plan(rows).summary.eligible, 0);
  assert.equal(plan(rows, { missing: [4] }).summary.eligible, 0);
});

test('duplicate rules apply across midnight and through chains without picking a winner', () => {
  const rows = [q(1), q(2, { CALL: 'w1abc', MODE: 'SSB', TIME_ON: '0002', QSO_DATE: '20270101' }),
    q(3, { CALL: 'W1ABC', TIME_ON: '0005', QSO_DATE: '20270101' }),
    q(4, { CALL: 'W1ABC/P' }), q(5, { POTA_REF: 'US-1001' }), q(6, { CALL: 'W5ABC', POTA_REF: 'US-1002' }),
    q(7, { MY_POTA_REF: 'US-1001' }), q(8, { CALL: 'W7ABC', MY_POTA_REF: 'US-1002' })];
  assert.deepEqual(plan(rows).select('all').indices, [3, 4, 5, 6, 7]);
  assert.match(plan(rows, { missing: [0] }).reason(0), /duplicate/);
  assert.deepEqual(plan(rows.reverse()).select('all').indices, [0, 1, 2, 3, 4]);
});

test('selection spans pages, retains file order and rejects invalid or ineligible indices as a batch', () => {
  const result = plan(Array.from({ length: 10000 }, (_, i) => q(i + 1, i ? {} : { OPERATOR: '' })));
  assert.equal(result.select('all').selected, 9999);
  assert.deepEqual(result.select([9999, 1]), { indices: [1, 9999], current: 12, selected: 2, expected: 14 });
  for (const bad of [undefined, [], [1, 0], [1, 1], ['1'], [-1], [10000], [1.1], Array(1), [{ index: 1 }]]) {
    assert.throws(() => result.select(bad));
  }
});

test('verified comparison and worker expose a read-only plan limited to missing rows', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-plan-'));
  const file = path.join(root, 'log.adi');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = rows => fs.writeFileSync(file, ADIF_HEADER + rows.map(serializeAdifFields).join('\n'));
  write([q(1), q(2), q(3), q(4), q(5), q(6, { OPERATOR: 'K4ABC' }), q(7, { APP_POTACAT_UUID: '' })]);
  const store = logbookBackups(root, file);
  const { version } = await store.create();
  write([q(1), q(2, { COMMENT: 'new' }), q(8, { APP_POTACAT_MERGED_UUIDS: uuid(3) }), q(9, { CALL: 'W4ABC' })]);
  const before = fs.readFileSync(file);
  const input = { root, file, id: version.id, profile };
  const result = await compare(input);
  assert.deepEqual(result.summary.localPlan, { eligible: 1, excluded: 1 });
  assert.deepEqual(result.page('missing', 0).map(r => r.recovery.reason), [null, 'Different operator']);
  assert.deepEqual(result.select('all').indices, [4]);
  for (const i of [0, 1, 2, 3, 5, 6]) assert.throws(() => result.select([i]));
  const worker = startComparison(input, {});
  t.after(() => worker.close());
  for (let i = 0; worker.status().stage && i < 200; i++) await new Promise(r => setTimeout(r, 25));
  assert.deepEqual((await worker.request({ selection: 'all' })).plan, result.select('all'));
  assert.match((await worker.request({ selection: [5] })).error, /candidate/);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal((await store.list()).length, 1);
});

test('the synthetic desktop profile previews changed fields without giving them recovery authority', async t => {
  const demo = await require('../scripts/demo-logbook-recovery').createDemo();
  t.after(() => fs.rmSync(demo.profile, { recursive: true, force: true }));
  const before = fs.readFileSync(demo.file);
  const result = await compare({ root: demo.root, file: demo.file, id: demo.id, profile: recoveryProfile(demo.settings) });
  assert.deepEqual(result.summary.counts, { missing: 1, changed: 2, unchanged: 1, current: 1, merged: 0, review: 0 });
  const [edited, retimed] = result.page('changed', 0);
  assert.equal(edited.review.blanks, 2);
  assert.deepEqual(Object.fromEntries(edited.changes.map((key, i) => [key, edited.review.fields[i]])),
    { NAME: 'blank', QTH: 'blank', COMMENT: 'conflict', LOTW_QSL_RCVD: 'protected' });
  assert.equal(edited.live.LOTW_QSL_RCVD, 'Y');
  assert.equal(retimed.review.blanks, 0);
  assert.match(retimed.review.reason, /details differ/);
  assert.deepEqual(result.select('all').indices, [0]);
  assert.throws(() => result.recoveryRows([edited.index]), /candidates/);
  assert.throws(() => result.recoveryRows([0, retimed.index]), /candidates/);
  assert.deepEqual(fs.readFileSync(demo.file), before);
});

test('changed field guidance respects ownership, aliases, international fields and unknown tags', () => {
  const { reviewChanges } = require('../lib/logbook-recovery-plan');
  const old = q(1, { COMMENT: 'Earlier', NAME: 'Name', NOTES: '  ', QTH: 'Old', APP_OTHER: 'custom' });
  const current = q(1, { COMMENT: '  ', NAME_INTL: 'Name', NOTES: 'New', QTH: 'New' });
  const changes = ['COMMENT', 'NAME', 'NOTES', 'QTH', 'APP_OTHER'];
  assert.deepEqual(reviewChanges(old, current, changes, profile, false).fields,
    ['blank', 'protected', 'keep', 'conflict', 'protected']);
  for (const patch of [{ APP_POTACAT_GUEST_PASS: '1' }, { OPERATOR: 'K2XYZ' }, { APP_POTACAT_MERGED_UUIDS: uuid(2) }]) {
    for (const [a, b] of [[{ ...old, ...patch }, current], [old, { ...current, ...patch }]]) {
      assert.equal(reviewChanges(a, b, changes, profile, false).blanks, 0);
    }
  }
  assert.equal(reviewChanges(old, current, changes, profile, true).blanks, 0);
});

test('field edits preserve typed tag spelling and skip field-shaped text inside a value', () => {
  const { patch, validate } = require('../lib/logbook-field-recovery');
  const edit = { index: 0, uuid: uuid(1), values: { QTH: 'Hilo', NOTES: 'New' } };
  const original = Buffer.from('Header\r\n<eoh>\r\n<CALL:4>W1AW <APP_OTHER:7><QTH:0> <qth:0:S> <eor>\r\n');
  const result = patch(original, edit, { APP_POTACAT_VERSION: '2' });
  assert.equal(result.toString(), 'Header\r\n<eoh>\r\n<CALL:4>W1AW <APP_OTHER:7><QTH:0> <qth:4:S>Hilo <NOTES:3>New <APP_POTACAT_VERSION:1>2 <eor>\r\n');
  assert.doesNotThrow(() => validate(q(1), edit));
  for (const extra of [{ QTH: 'Existing' }, { NOTES_INTL: 'Existing' }, { APP_POTACAT_VERSION: 'x' },
    { APP_POTACAT_VERSION: '9007199254740991' }, { APP_POTACAT_UUID: uuid(2) }]) {
    assert.throws(() => validate(q(1, extra), edit));
  }
  for (const values of [{ CALL: 'K1ABC' }, { NAME: ' ' }, { COMMENT: '<EOR>' }, { NOTES: '<CALL:3>XYZ' }]) {
    assert.throws(() => validate(q(1), { ...edit, values }));
  }
});

test('replacement binds one exact previous value and excludes conflicts on uncertain records', () => {
  const { reviewChanges } = require('../lib/logbook-recovery-plan');
  const { selectFields, validate } = require('../lib/logbook-field-recovery');
  const changes = ['NAME', 'QTH', 'COMMENT', 'NOTES'];
  const backup = q(1, { NAME: 'Pat', QTH: 'Home', COMMENT: 'Old', NOTES: 'Line one\nLine two' });
  const live = q(1, { NAME: 'Patricia', QTH: 'Portable', COMMENT: 'Current', NOTES: 'New' });
  const review = reviewChanges(backup, live, changes, profile, false);
  const row = { backup, live, changes, review };
  for (const name of changes) {
    const edit = selectFields(row, [name], 0, true);
    assert.deepEqual(edit.values, { [name]: backup[name] });
    assert.deepEqual(edit.replace, { name, previous: live[name] });
    assert.throws(() => validate({ ...live, [name]: live[name] + ' ' }, edit));
    assert.throws(() => validate(live, { ...edit, values: { [name]: '' } }));
    assert.throws(() => validate(live, { ...edit, values: { ...edit.values, NAME: 'A', QTH: 'B' } }));
    assert.throws(() => selectFields(row, [name], 0));
  }
  assert.throws(() => selectFields(row, ['NAME', 'QTH'], 0, true));
  for (const unsafe of [reviewChanges(backup, live, changes, profile, true),
    reviewChanges(backup, live, [...changes, 'TIME_ON'], profile, false),
    reviewChanges(backup, live, changes, { ...profile, operator: 'K2XYZ' }, false)]) {
    assert.ok(!unsafe.fields.includes('conflict'));
    assert.throws(() => selectFields({ ...row, review: unsafe }, ['NAME'], 0, true));
  }
});

test('an export-only contact still counts as a duplicate when planning recovery', () => {
  const result = plan([q(1, { NAME: '' }), q(2, { CALL: 'W1ABC' }), q(3)]);
  assert.match(result.reason(1), /duplicate/);
  assert.deepEqual(result.select('all').indices, [2]);
});
