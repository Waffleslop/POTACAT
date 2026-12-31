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
