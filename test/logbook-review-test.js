'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sameContact, planImport, findDuplicateGroups } = require('../lib/qso-match');
const { possibleContact, reviewIndex } = require('../lib/logbook-review');

const q = { CALL: 'W1ABC', QSO_DATE: '20261231', TIME_ON: '120100', BAND: '20m', MODE: 'CW', FREQ: '14.030' };

test('only recovery uses incomplete evidence and recognizes MHz versus kHz', () => {
  for (const patch of [{ TIME_ON: '' }, { TIME_ON: 'bad' }, { MODE: '' }, { BAND: '', FREQ: '' },
    { QSO_DATE: '' }, { QSO_DATE: '20260231' }, { FREQ: '14030' }]) {
    const legacy = { ...q, ...patch };
    assert.equal(possibleContact(q, legacy), true);
    assert.equal(possibleContact(legacy, q), true);
    assert.equal(sameContact(q, legacy), false);
    assert.equal(planImport([legacy], [q]).fresh.length, 1);
    assert.equal(findDuplicateGroups([q, legacy]).length, 0);
  }
});

test('respect portable calls, dates, modes, real frequency differences and multiple awards', () => {
  for (const patch of [{ CALL: 'W1ABC/P' }, { MODE: 'SSB' }, { FREQ: '14.050' },
    { BAND: '40m', FREQ: '' }, { QSO_DATE: '20261230' }]) {
    assert.equal(possibleContact(q, { ...q, TIME_ON: '', ...patch }), false);
  }
  for (const field of ['POTA_REF', 'MY_POTA_REF', 'SOTA_REF', 'MY_SOTA_REF', 'WWFF_REF', 'MY_WWFF_REF']) {
    assert.equal(possibleContact({ ...q, [field]: 'A' }, { ...q, [field]: 'B', TIME_ON: '' }), false);
  }
  assert.equal(possibleContact({ ...q, POTA_REF: 'US-1234' }, { ...q, SIG: 'POTA', SIG_INFO: 'US-2345', TIME_ON: '' }), false);
  assert.equal(possibleContact(q, { ...q, TIME_ON: '120401' }), false);
  assert.equal(possibleContact(q, { CALL: q.CALL }), false);
});

test('the recovery index checks across midnight and finds unknown times in either direction', () => {
  const index = reviewIndex();
  const night = { ...q, TIME_ON: '235930' };
  const next = { ...q, TIME_ON: '000100', QSO_DATE: '20270101' };
  index.add(night, 0);
  index.add(q, 1);
  index.add({ ...q, TIME_ON: '2460' }, 2);
  index.add({ ...q, CALL: 'W1ABC/P' }, 3);
  assert.deepEqual([...index.nearby(next)], [0, 2]);
  assert.deepEqual([...index.nearby({ ...q, TIME_ON: '' })], [0, 1, 2]);
  assert.ok(possibleContact(night, next));
});
