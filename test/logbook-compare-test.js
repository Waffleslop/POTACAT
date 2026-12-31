'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compare } = require('../lib/logbook-compare');
const { logbookBackups } = require('../lib/logbook-backup');
const { serializeAdifFields, ADIF_HEADER } = require('../lib/adif-writer');

const id = n => 'abcdef01-abcd-abcd-abcd-' + String(n).padStart(12, '0');
const qso = (n, extra) => ({ CALL: 'K' + n + 'ABC', QSO_DATE: '20261231', TIME_ON: '115900',
  BAND: '20m', MODE: 'SSB', APP_POTACAT_UUID: id(n), ...extra });
const text = rows => ADIF_HEADER + rows.map(serializeAdifFields).join('\n') + '\n';

async function setup(t, backup, current) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'active.adi');
  fs.writeFileSync(file, typeof backup === 'string' ? backup : text(backup));
  const store = logbookBackups(root, file);
  const { version } = await store.create();
  fs.writeFileSync(file, text(current));
  return { root, file, id: version.id, folder: path.join(store.dir, version.id) };
}

test('UUID, merged IDs, ownership, and version-only differences', async t => {
  const data = await setup(t, [qso(1), qso(2), qso(3), qso(4), qso(5)], [
    qso(1, { APP_POTACAT_UUID: id(1).toUpperCase(), APP_POTACAT_VERSION: '7' }),
    qso(2, { LOTW_QSL_RCVD: 'Y', COMMENT: 'hello' }),
    qso(8, { APP_POTACAT_MERGED_UUIDS: id(3).toUpperCase() + ',' + id(6) }),
    qso(4, { OPERATOR: 'K4ABC' }), qso(7),
  ]);
  const result = await compare(data);
  assert.deepEqual(result.summary.counts, { unchanged: 1, changed: 1, merged: 1, review: 1, missing: 1, current: 1 });
  assert.deepEqual(result.page('changed', 0)[0].changes, ['LOTW_QSL_RCVD', 'COMMENT']);
  assert.match(result.page('review', 0)[0].reason, /operator/);
  assert.equal(result.page('current', 0)[0].index, null);
  assert.equal(result.page('missing', 0)[0].backup.CALL, 'K5ABC');
  assert.throws(() => result.page('constructor', 0));
  assert.throws(() => result.page('missing', -1));
});

test('ambiguous candidates, legacy records, duplicate IDs, parks and portable calls', async t => {
  const data = await setup(t, [
    qso(1), qso(2, { POTA_REF: 'US-1234' }), qso(3), qso(4, { APP_POTACAT_UUID: 'bad' }),
    qso(5, { APP_POTACAT_UUID: undefined }), qso(6), qso(6), qso(7),
  ], [
    qso(10, { CALL: 'K1ABC', MODE: 'USB', TIME_ON: '120100' }), qso(11, { CALL: 'K1ABC' }),
    qso(2, { APP_POTACAT_UUID: id(12), POTA_REF: 'US-1235' }),
    qso(13, { CALL: 'K3ABC/P' }), qso(5), qso(7), qso(7),
  ]);
  const result = await compare(data);
  assert.deepEqual(result.page('missing', 0).map(r => r.backup.CALL), ['K2ABC', 'K3ABC']);
  const reasons = result.page('review', 0).map(r => r.reason);
  assert.equal(reasons.length, 6);
  assert.match(reasons[0], /2 possible/);
  const row = result.page('review', 0)[0];
  assert.equal(row.candidates, 2);
  const second = result.page('review', 0, 1);
  assert.equal(second.length, 1);
  assert.equal(second[0].index, row.index);
  assert.notEqual(second[0].live.APP_POTACAT_UUID, row.live.APP_POTACAT_UUID);
  assert.throws(() => result.page('review', 0, 2), /Invalid candidate/);
  assert.throws(() => result.page('current', 0, 0), /Invalid candidate/);
  assert.match(reasons[1], /invalid/);
  assert.match(reasons[2], /Possible duplicate/);
  assert.match(reasons[3], /Repeated/);
  assert.match(reasons[5], /2 possible/);
  assert.equal(result.summary.counts.current, 2);
});

test('paging and selected ADIF retain original typed fields and protect existing files', async t => {
  const bodies = Array.from({ length: 30 }, (_, i) =>
    serializeAdifFields(qso(i)).replace('<EOR>', '<APP_OTHER:4:S>café <EOR>'));
  const data = await setup(t, ADIF_HEADER + bodies.join('\n'), []);
  const result = await compare(data);
  assert.equal(result.page('missing', 0).length, 25);
  assert.equal(result.page('missing', 25).length, 5);
  const out = path.join(data.root, 'selected.adi');
  for (const invalid of [[], [1, 1], [-1], [30], ['1'], [0.5]]) await assert.rejects(result.exportSelected(invalid, out));
  await assert.rejects(result.exportSelected([0], data.file), /active/);
  await result.exportSelected([29, 0], out);
  await assert.rejects(result.exportSelected([2], out), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(out, 'utf8'), ADIF_HEADER + bodies[0] + '\n' + bodies[29] + '\n');
  assert.equal(fs.readFileSync(data.file, 'utf8'), text([]));
});

test('fail closed on damaged backup, broken active records or concurrent writes', async t => {
  const data = await setup(t, [qso(1)], [qso(2)]);
  await assert.rejects(compare(data, stage => {
    if (stage === 'Comparing contacts') fs.appendFileSync(data.file, '<CALL:3>ABC');
  }), /changed/);
  await assert.rejects(compare(data), /Incomplete/);
  fs.writeFileSync(data.file, '<CALL:8>K1<EOR>');
  await assert.rejects(compare(data), /Incomplete/);
  fs.writeFileSync(data.file, text([qso(1)]));
  const meta = path.join(data.folder, 'version.json');
  const v = JSON.parse(fs.readFileSync(meta));
  fs.writeFileSync(meta, JSON.stringify({ ...v, sha256: '0'.repeat(64) }));
  await assert.rejects(compare(data), /checksum/);
});

const profile = { active: 'K1ABC', operator: 'K1ABC' };
const owned = (n, fields) => qso(n, { OPERATOR: 'K1ABC', STATION_CALLSIGN: 'K1ABC', ...fields });

test('incomplete legacy records block recovery, including select all, without changing the active log', async t => {
  const backup = [owned(1), owned(2), owned(3), owned(4), owned(5), owned(6)];
  const current = [owned(1, { TIME_ON: undefined }), owned(2, { MODE: '' }), owned(3, { BAND: '' }),
    owned(4, { TIME_ON: '2460' }), owned(5, { QSO_DATE: '' })].map(q => ({ ...q, APP_POTACAT_UUID: undefined }));
  const data = await setup(t, backup, current);
  const result = await compare({ ...data, profile });
  assert.equal(result.summary.counts.review, 5);
  assert.deepEqual(result.select('all').indices, [5]);
  assert.throws(() => result.recoveryRows([5, 0]));
  const rows = result.page('review', 0);
  for (const [i, detail] of ['start time', 'mode', 'band or frequency', 'start time', 'date'].entries()) {
    assert.match(rows[i].evidence.notes.join(' '), new RegExp('Active contact has missing or invalid ' + detail));
    assert.equal(rows[i].evidence.active, i + 1);
    assert.equal(rows[i].recovery, undefined);
  }
  assert.match(rows[0].evidence.notes.join(' '), /Matching callsign, date, mode family, band/);
  assert.deepEqual(fs.readFileSync(data.file, 'utf8'), text(current));
});

test('an exact ID plus a nearby active record requires review and blocks field edits', async t => {
  const data = await setup(t, [owned(1, { NAME: 'Pat', COMMENT: 'old' })],
    [owned(8, { CALL: 'K1ABC', TIME_ON: '120100', MODE: 'USB' }), owned(1, { COMMENT: 'new' })]);
  const result = await compare({ ...data, profile });
  assert.equal(result.summary.counts.changed, 0);
  assert.equal(result.summary.counts.current, 0);
  const first = result.page('review', 0)[0];
  assert.equal(first.candidates, 2);
  assert.equal(first.evidence.active, 2);
  assert.match(first.evidence.notes.join(' '), /Same contact UUID/);
  const second = result.page('review', 0, 1)[0];
  assert.equal(second.evidence.active, 1);
  assert.match(second.evidence.notes.join(' '), /No shared contact UUID.*120 s apart/);
  assert.throws(() => result.fieldPlan(0, ['NAME']));
  assert.throws(() => result.fieldPlan(0, ['COMMENT'], true));
  assert.throws(() => result.select('all'));
});

test('competing backup rows across pages point to the same active candidate, even for an exact ID', async t => {
  const backup = [owned(1, { NAME: 'Pat', POTA_REF: 'US-1234' }),
    ...Array.from({ length: 25 }, (_, n) => owned(n + 10, { APP_POTACAT_UUID: undefined })),
    owned(2, { CALL: 'K1ABC', POTA_REF: 'US-2345' })];
  const data = await setup(t, backup, [owned(1), owned(3, { CALL: 'K1ABC', POTA_REF: 'US-2345' })]);
  const result = await compare({ ...data, profile });
  assert.equal(result.summary.counts.review, 27);
  const first = result.page('review', 0)[0];
  assert.match(first.reason, /2 backup contacts/);
  assert.deepEqual(first.evidence.related, { number: 27, offset: 26, candidate: 0 });
  const peer = result.page('review', 26, 0)[0];
  assert.equal(peer.evidence.active, first.evidence.active);
  assert.equal(peer.evidence.related.offset, 0);
  assert.equal(result.page('review', 26, 1)[0].evidence.related, undefined);
  assert.throws(() => result.fieldPlan(0, ['NAME']));
  assert.throws(() => result.recoveryRows([26]));
});

test('a repeated UUID does not hide a simultaneous station conflict or a missing start time', async t => {
  const result = await compare(await setup(t, [owned(1), owned(1)], [owned(1, { OPERATOR: 'K2XYZ', TIME_ON: '' })]));
  const notes = result.page('review', 0)[0].evidence.notes.join(' ');
  assert.match(notes, /operator/);
  assert.match(notes, /start time/);
  assert.match(notes, /More than one backup contact uses this UUID/);
});

test('an incomplete backup sibling also prevents an otherwise valid missing recovery', async t => {
  const data = await setup(t, [owned(1), owned(2, { CALL: 'K1ABC', TIME_ON: '' }), owned(3)], []);
  const result = await compare({ ...data, profile });
  assert.deepEqual(result.select('all').indices, [2]);
  assert.match(result.page('missing', 0)[0].recovery.reason, /duplicate.*#2/);
});

test('review decisions leave the verified comparison, recovery plan and exported records intact', async t => {
  const { createReviewDecisions } = require('../lib/logbook-review-decisions');
  const decisions = createReviewDecisions();
  const backup = [owned(1), owned(2)];
  const data = await setup(t, backup, [owned(1, { APP_POTACAT_UUID: undefined }), owned(3)]);
  const result = await compare({ ...data, profile });
  const before = fs.readFileSync(data.file);
  const row = result.page('review', 0)[0];
  decisions.choose(row, 'different');
  assert.equal(decisions.reviewed, 1);
  assert.deepEqual(result.select('all').indices, [1]);
  assert.throws(() => result.recoveryRows([0]));
  assert.throws(() => result.fieldPlan(0, ['NAME']));
  assert.deepEqual(result.page('review', 0)[0], row);
  const destination = path.join(data.root, 'choice.adi');
  await result.exportSelected([0], destination);
  assert.equal(fs.readFileSync(destination, 'utf8').trim(), text([backup[0]]).trim());
  assert.deepEqual(fs.readFileSync(data.file), before);
});

test('Verify, Compare and rotation reject the same malformed second record while raw export preserves it', async t => {
  let now = Date.UTC(2026, 11, 1, 12);
  t.mock.method(Date, 'now', () => ++now);
  const cases = [
    ['short field', '<CALL:5>W1ABC <COMMENT:80>partial<EOR>'],
    ['repeated tag', '<CALL:5>W1ABC <MODE:2>CW <mode:2>CW<EOR>'],
    ['invalid encoding', Buffer.from('<CALL:5>W1ABC <NAME:1>\xff<EOR>', 'latin1')],
    ['extra header', '<EOH><CALL:5>W1ABC<EOR>'],
  ];
  for (const [name, record] of cases) {
    const data = await setup(t, [qso(1)], [qso(2)]);
    const store = logbookBackups(data.root, data.file);
    const good = (await store.create()).version;
    fs.appendFileSync(data.file, record);
    const raw = fs.readFileSync(data.file);
    const { version: { id } } = await store.create();
    fs.writeFileSync(data.file, text([qso(2)]));
    await assert.rejects(store.rotate(), /ADIF record 2/, name);
    await assert.rejects(store.verify(id), /ADIF record 2/, name);
    await assert.rejects(compare({ ...data, id }), /ADIF record 2/, name);
    await store.verify(good.id);
    const out = path.join(data.root, 'raw.adi');
    await store.exportAdif(id, out);
    assert.deepEqual(fs.readFileSync(out), raw);
  }
});

for (const [label, BAND, left, right, delta] of [
  ['ambiguous kHz', '30m', '10.125', '10125', 0],
  ['exact tolerance', '20m', '14.030', '14.035', 5000],
]) {
  test(label + ' blocks explicit and bulk local recovery in either direction and preserves raw ADIF', async t => {
    for (const [a, b] of [[left, right], [right, left]]) {
      const backup = [owned(1, { BAND, FREQ: a }), owned(2)];
      const live = [owned(1, { BAND, FREQ: b, APP_POTACAT_UUID: undefined })];
      const data = await setup(t, backup, live);
      const result = await compare({ ...data, profile });
      assert.deepEqual(result.select('all').indices, [1]);
      assert.throws(() => result.recoveryRows([0]));
      assert.throws(() => result.recoveryRows([0, 1]));
      const [row] = result.page('review', 0);
      assert.equal(row.backup.FREQ, a);
      assert.equal(row.live.FREQ, b);
      const notes = row.evidence.notes.join(' ');
      assert.match(notes, new RegExp(' ' + delta + ' Hz apart'));
      if (!delta) assert.match(notes, /kHz instead of MHz/);
      const out = path.join(data.root, 'original.adi');
      await result.exportSelected([0], out);
      assert.equal(fs.readFileSync(out, 'utf8').trim(), text([backup[0]]).trim());
      assert.equal(fs.readFileSync(data.file, 'utf8'), text(live));

      const sibling = owned(3, { CALL: backup[0].CALL, BAND, FREQ: b });
      const only = await compare({ ...await setup(t, [...backup, sibling], []), profile });
      assert.deepEqual(only.select('all').indices, [1]);
      assert.equal(only.summary.localPlan.excluded, 2);
      assert.throws(() => only.recoveryRows([2]));
    }
  });
}
