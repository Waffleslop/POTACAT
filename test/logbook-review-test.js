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

const { createReviewDecisions } = require('../lib/logbook-review-decisions');
const reviewRow = (index, active, candidates) => ({ index, reason: 'Possible duplicate', evidence: { active }, candidates });

test('each backup and active pair has its own reversible decision across pages', () => {
  const preview = createReviewDecisions();
  const first = reviewRow(0, 6, 2);
  const other = reviewRow(0, 7, 2);
  const peer = reviewRow(29, 7);
  assert.deepEqual(preview.choose(first, 'same'), { choice: 'same', count: 1, total: 2, complete: false });
  assert.equal(preview.status(other).choice, '');
  assert.equal(preview.reviewed, 0);
  preview.choose(other, 'different');
  assert.equal(preview.reviewed, 1);
  assert.equal(preview.status(peer).choice, '');
  preview.choose(peer, 'same');
  preview.choose(peer, 'different');
  assert.equal(preview.reviewed, 2);
  assert.equal(preview.status(reviewRow(0, 6, 2)).choice, 'same');
  preview.choose(other, '');
  preview.choose(other, '');
  assert.equal(preview.reviewed, 1);
  assert.equal(preview.status(first).count, 1);
  assert.equal(createReviewDecisions().status(first).count, 0);
});

test('only a pair can be marked same or different and review never offers a write', () => {
  const preview = createReviewDecisions();
  const missing = reviewRow(1, null);
  assert.throws(() => preview.choose(missing, 'same'));
  assert.throws(() => preview.choose(reviewRow(2, 1), 'reviewed'));
  assert.throws(() => preview.choose(reviewRow(2, 1), 'recover'));
  assert.throws(() => preview.choose({ ...reviewRow(2, 1), reason: undefined }, 'same'));
  assert.equal(preview.choose(missing, 'reviewed').complete, true);
  preview.choose(missing, '');
  assert.equal(preview.reviewed, 0);
});

test('undo restores the prior decision for only the displayed pair, including after a clear', () => {
  const preview = createReviewDecisions();
  const a = reviewRow(2, 1, 2), b = reviewRow(2, 3, 2);
  preview.choose(a, 'same');
  preview.choose(a, 'different');
  preview.choose(b, 'different');
  preview.undo(a);
  assert.equal(preview.status(a).choice, 'same');
  assert.equal(preview.canUndo(a), false);
  assert.equal(preview.reviewed, 1);
  preview.undo(b);
  assert.equal(preview.reviewed, 0);
  preview.choose(a, '');
  preview.undo(a);
  assert.equal(preview.status(a).choice, 'same');
  assert.equal(preview.status(b).choice, '');
});

test('a legacy 30m kHz value needs review without reinterpreting genuine microwave contacts', () => {
  const hf = { ...q, BAND: '30m', FREQ: '10.125' };
  const legacy = { ...hf, BAND: '30M', FREQ: '10125' };
  for (const [a, b] of [[hf, legacy], [legacy, hf]]) {
    assert.equal(possibleContact(a, b), true);
    assert.equal(possibleContact(a, { ...b, TIME_ON: '' }), true);
    assert.equal(possibleContact(a, { ...b, CALL: 'W1ABC/P' }), false);
    assert.equal(possibleContact({ ...a, POTA_REF: 'US-1234' }, { ...b, POTA_REF: 'US-2345' }), false);
    assert.equal(sameContact(a, b), false);
    assert.equal(planImport([a], [b]).fresh.length, 1);
    assert.equal(findDuplicateGroups([a, b]).length, 0);
  }
  // Don't discard the other plausible reading of an inconsistent record.
  assert.ok(possibleContact(legacy, { ...legacy, BAND: '3cm', TIME_ON: '', FREQ: '10125.004' }));
  for (const BAND of ['3cm', '']) {
    const microwave = { ...legacy, BAND };
    assert.equal(possibleContact(hf, microwave), false);
    assert.equal(possibleContact(microwave, hf), false);
    assert.equal(possibleContact(microwave, { ...microwave, FREQ: '10125.010' }), false);
  }
});

test('recovery includes exactly 5000 Hz in both directions on HF and microwave bands', () => {
  for (const [BAND, base] of [['20m', 14030000], ['30m', 10125000], ['3cm', 10125000000]]) {
    const a = { ...q, BAND, FREQ: String(base / 1e6) };
    for (const delta of [4999, 5000, 5001]) {
      for (const scale of BAND === '3cm' ? [1e6] : [1e6, 1e3]) {
        const b = { ...a, FREQ: String((base + delta) / scale) };
        const expected = delta <= 5000;
        assert.equal(possibleContact(a, b), expected, a.FREQ + ' vs ' + b.FREQ);
        assert.equal(possibleContact(b, a), expected);
        assert.equal(possibleContact(a, { ...b, TIME_ON: '' }), expected);
      }
    }
  }
});
