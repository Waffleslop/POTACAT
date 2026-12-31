'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { logbookBackups } = require('../lib/logbook-backup');
const { startBackups } = require('../lib/logbook-backup-manager');
const Receipts = require('../lib/logbook-receipts');

const DAY = 86400000;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'receipts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'private-log.adi');
  const name = logbookBackups(root, file).dir + '.receipts.json';
  const data = '<CALL:4>W1AW <COMMENT:6>secret <EOR>\n';
  fs.writeFileSync(file, data);
  const receipt = { source: 'manual-123-' + randomUUID(), safety: 'safety-456-' + randomUUID(),
    before: 0, added: 1, hash: createHash('sha256').update(data).digest('hex') };
  return { root, file, name, receipt };
}

test('receipts are local to a log path, contain no contacts and compare exact bytes without writing', async t => {
  const { root, file, name, receipt } = fixture(t);
  Receipts.record(root, file, receipt);
  const text = fs.readFileSync(name, 'utf8');
  assert.doesNotMatch(text, /W1AW|secret|private-log|COMMENT/);
  assert.deepEqual(Receipts.list(root, file + '.other'), []);
  const [row] = Receipts.list(root, file);
  assert.equal(row.hash, undefined);
  assert.equal(row.sourceTime, 123);
  assert.equal(row.safetyTime, 456);
  assert.equal(await Receipts.matches(root, file, row.safety), true);
  fs.appendFileSync(file, ' ');
  assert.equal(await Receipts.matches(root, file, row.safety), false);
  assert.equal(fs.readFileSync(name, 'utf8'), text);
  await assert.rejects(Receipts.matches(root, file, '../other'), /unavailable/);
  fs.unlinkSync(file);
  await assert.rejects(Receipts.matches(root, file, row.safety), /ENOENT/);
});

test('only the last 100 survive, expire at 30 days, and protected copies remain independent', t => {
  const { root, file, receipt, name } = fixture(t);
  const now = Date.now();
  for (let i = 0; i < 101; i++) {
    Receipts.record(root, file, { ...receipt, safety: 'safety-' + i + '-' + randomUUID() }, now + i);
  }
  const rows = Receipts.list(root, file, now + 100);
  assert.equal(rows.length, 100);
  assert.equal(rows[0].safetyTime, 100);
  assert.equal(rows.at(-1).safetyTime, 1);
  assert.equal(Receipts.list(root, file, now + 30 * DAY + 1).length, 99);
  assert.deepEqual(Receipts.list(root, file, now + 30 * DAY + 100), []);
  assert.ok(!fs.existsSync(name));
  assert.ok(fs.existsSync(file));
});

test('startup expires receipts even with automatic backups paused', async t => {
  const { root, file, receipt, name } = fixture(t);
  Receipts.record(root, file, receipt, Date.now() - 31 * DAY);
  const manager = startBackups({ root, getLogPath: () => file, policy: { enabled: false, intervalMinutes: 60 } });
  await manager.shutdown();
  assert.ok(!fs.existsSync(name));
});

test('invalid, cross-log and corrupted history cannot be presented or overwritten', t => {
  const { root, file, receipt, name } = fixture(t);
  for (const patch of [{ added: 0 }, { before: -1 }, { hash: 'malformed' }, { safety: receipt.source }, { CALL: 'W1AW' }]) {
    assert.throws(() => Receipts.record(root, file, { ...receipt, ...patch }), /validate/);
  }
  Receipts.record(root, file, receipt);
  const other = file + '.other';
  fs.copyFileSync(name, logbookBackups(root, other).dir + '.receipts.json');
  assert.throws(() => Receipts.list(root, other), /validate/);
  const bad = fs.readFileSync(name, 'utf8').replace('"added":1', '"added":2');
  fs.writeFileSync(name, bad);
  assert.throws(() => Receipts.list(root, file), /validate/);
  assert.throws(() => Receipts.record(root, file, receipt), /validate/);
  assert.equal(fs.readFileSync(name, 'utf8'), bad);
});

test('a concurrent edit invalidates the active file check', async t => {
  const { root, file, receipt } = fixture(t);
  Receipts.record(root, file, receipt);
  const lstat = fs.promises.lstat;
  let reads = 0;
  t.mock.method(fs.promises, 'lstat', async (name, ...args) => {
    if (name === file && ++reads === 2) fs.appendFileSync(file, '\n');
    return lstat(name, ...args);
  });
  await assert.rejects(Receipts.matches(root, file, receipt.safety), /changed during verification/);
});

test('a failed publication preserves the previous history and removes the stage', t => {
  const { root, file, name, receipt } = fixture(t);
  Receipts.record(root, file, receipt);
  const previous = fs.readFileSync(name);
  t.mock.method(fs, 'renameSync', () => { throw new Error('drive full'); });
  assert.throws(() => Receipts.record(root, file, { ...receipt, safety: 'safety-789-' + randomUUID() }), /drive full/);
  assert.deepEqual(fs.readFileSync(name), previous);
  assert.equal(fs.readdirSync(root).filter(n => n.endsWith('.tmp')).length, 0);
});
