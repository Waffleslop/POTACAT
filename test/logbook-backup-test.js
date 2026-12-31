'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');
const { logbookBackups } = require('../lib/logbook-backup');
const { ADIF_HEADER, buildAdifRecord } = require('../lib/adif-writer');

async function run(root) {
  // Keep successive versions in one hourly slot even across a wall-clock boundary.
  let now = Date.UTC(2026, 11, 31, 12);
  Date.now = () => ++now;
  const source = path.join(root, 'test.adi');
  const store = logbookBackups(root, source);
  const file = v => path.join(store.dir, v.id, 'logbook.adi.gz');
  assert.deepEqual(await store.list(), []);
  await assert.rejects(store.create(), { code: 'ENOENT' });
  for (const invalid of ['', ADIF_HEADER, '<CALL:4>W1AW', '<MODE:2>CW<EOR>']) {
    fs.writeFileSync(source, invalid);
    await assert.rejects(store.create());
    assert.deepEqual(fs.readdirSync(store.dir), []);
  }
  const record = buildAdifRecord({ callsign: 'W1AW', comment: 'café', mode: 'CW' }) + '\r\n';
  const content = ADIF_HEADER + record.repeat(1000);
  fs.writeFileSync(source, content);
  const pending = store.create();
  await assert.rejects(logbookBackups(root, source).create(), /in progress/);
  await assert.rejects(store.rotate(), /in progress/);
  const first = (await pending).version;
  assert.equal(first.contacts, 1000);
  assert.equal(first.schema, 1);
  assert.equal(first.appVersion, require('../package.json').version);
  assert.equal(gunzipSync(fs.readFileSync(file(first))).toString(), content);
  assert.deepEqual(await store.verify(first.id), first);
  assert.equal((await store.create()).created, false);
  await assert.rejects(store.verify('../test.adi'));
  const manual = (await store.create({ kind: 'manual' })).version;
  const recovery = (await store.create({ kind: 'recovery', reason: 'pre-import' })).version;
  assert.equal(recovery.reason, 'pre-import');

  // Simulate running out of space after gzip verification, before publish.
  const write = fs.promises.writeFile;
  try {
    fs.promises.writeFile = async () => { throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' }); };
    await assert.rejects(store.create({ kind: 'manual' }), { code: 'ENOSPC' });
  } finally { fs.promises.writeFile = write; }
  assert.equal(fs.readdirSync(store.dir).length, 3);
  await store.verify(first.id);

  // A concurrent append must not publish a torn version.
  const original = fs.createReadStream;
  let reads = 0;
  try {
    fs.createReadStream = function (name, ...args) {
      if (name === source && ++reads === 2) fs.appendFileSync(source, record);
      return original(name, ...args);
    };
    await assert.rejects(store.create({ kind: 'manual' }), /length mismatch|changed during backup/);
  } finally { fs.createReadStream = original; }
  assert.equal((await store.list()).length, 3);

  const second = (await store.create()).version;
  assert.equal(second.contacts, 1001);
  const damaged = fs.readFileSync(file(second));
  damaged[damaged.length - 6] ^= 1;
  fs.writeFileSync(file(second), damaged);
  await assert.rejects(store.verify(second.id));
  await assert.rejects(store.rotate());
  assert.ok(fs.existsSync(file(first)));
  const replacement = await store.create();
  assert.ok(replacement.created);
  await store.verify(replacement.version.id);

  const otherSource = path.join(root, 'other.adi');
  fs.copyFileSync(source, otherSource);
  const other = logbookBackups(root, otherSource);
  const otherBackup = (await other.create()).version;
  const unrelated = path.join(store.dir, 'old.bak');
  fs.writeFileSync(unrelated, 'keep');
  const extra = path.join(path.dirname(file(first)), 'notes.txt');
  fs.writeFileSync(extra, 'keep');
  const preview = await store.preview();
  assert.equal(preview.remove.length, 2);
  assert.ok(fs.existsSync(file(first)));
  await assert.rejects(store.rotate(), /Unexpected backup contents/);
  assert.equal(fs.readFileSync(extra, 'utf8'), 'keep');
  fs.unlinkSync(extra);
  await store.rotate();
  assert.equal(fs.existsSync(file(first)), false);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');
  assert.equal(fs.readFileSync(source, 'utf8'), content + record);
  await other.verify(otherBackup.id);
  for (const v of [replacement.version, manual, recovery]) await store.verify(v.id);
  assert.deepEqual(await store.rotate(), []);

  // Leave interrupted staging directories and damaged manifests untouched.
  const pendingDir = path.join(store.dir, '.pending-test');
  fs.mkdirSync(pendingDir);
  const metadata = path.join(path.dirname(file(replacement.version)), 'version.json');
  fs.writeFileSync(metadata, JSON.stringify({ ...replacement.version, sha256: '0'.repeat(64) }));
  await assert.rejects(store.verify(replacement.version.id), /checksum mismatch/);
  fs.writeFileSync(metadata, '{');
  now += 8 * 86400000;
  await assert.rejects(store.rotate(), /No automatic backup/);
  await store.verify(recovery.id);
  const fresh = (await store.create()).version;
  assert.deepEqual(await store.rotate(), [recovery]);
  await store.verify(fresh.id);
  await store.verify(manual.id);
  assert.ok(fs.existsSync(pendingDir));
  assert.ok(fs.existsSync(metadata));
  assert.equal(fs.existsSync(file(recovery)), false);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-backup-'));
run(root).then(() => console.log('Logbook backups passed'))
  .catch(err => { console.error(err); process.exitCode = 1; })
  .finally(() => fs.rmSync(root, { recursive: true, force: true }));
