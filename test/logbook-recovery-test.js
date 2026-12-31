'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { compare } = require('../lib/logbook-compare');
const { startComparison } = require('../lib/logbook-compare-session');
const { startBackups } = require('../lib/logbook-backup-manager');
const { logbookBackups } = require('../lib/logbook-backup');
const { planRetention } = require('../lib/logbook-retention');
const { appendRecords, readLog } = require('../lib/qso-log');
const { ADIF_HEADER } = require('../lib/adif-writer');
const Receipts = require('../lib/logbook-receipts');
const Recovery = require('../lib/logbook-recovery');

async function fixture(t, empty) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-recovery-'));
  const root = path.join(dir, 'local'), external = path.join(dir, 'external');
  const file = path.join(dir, 'log.adi');
  const store = logbookBackups(external, file);
  const reports = [], changes = [];
  appendRecords(file, [{ CALL: 'W1AW', COMMENT: 'café' }]);
  const { version } = await store.create({ kind: 'manual' });
  if (empty !== undefined) fs.writeFileSync(file, empty);
  const original = fs.readFileSync(file);
  const input = { file, root: external, id: version.id };
  const { baseline } = await compare(input);
  const args = { root, getLogPath: () => file, storeFor: () => store, policy: { enabled: false, intervalMinutes: 60 },
    report: (action, err) => reports.push([action, err.message]) };
  const manager = startBackups(args);
  t.after(async () => {
    await manager.shutdown();
    fs.rmSync(dir, { force: true, recursive: true });
  });
  await manager.idle();
  const recover = options => manager.recover({
    comparison: { baseline: () => baseline }, eligible: () => true,
    mutate(rows) { rows.push({ CALL: 'W2AW', APP_POTACAT_UUID: require('node:crypto').randomUUID() }); }, sink: rows => changes.push(...rows), ...options,
  });
  return { file, original, root, external, input, args, store, recover, baseline, manager, changes, reports,
    notice: () => Recovery.interruption(root, file) };
}

test('a real comparison binds the source and live log privately, then protects and journals one atomic change', async t => {
  const f = await fixture(t);
  const comparison = startComparison(f.input, {});
  t.after(() => comparison.close());
  for (let i = 0; comparison.status().stage && i < 200; i++) await new Promise(r => setTimeout(r, 25));
  assert.deepEqual(comparison.baseline(), f.baseline);
  assert.equal(comparison.status().baseline, undefined);
  const { safety } = await f.recover({ comparison });
  assert.equal(safety.kind, 'safety');
  const [receipt] = Receipts.list(f.root, f.file);
  assert.equal(receipt.source, f.input.id);
  assert.equal(receipt.safety, safety.id);
  assert.equal(receipt.before, 1);
  assert.equal(receipt.added, 1);
  assert.deepEqual(Receipts.list(f.external, f.file), []);
  assert.equal(await Receipts.matches(f.root, f.file, safety.id), true);
  const out = f.file + '.export';
  await f.store.exportAdif(safety.id, out);
  assert.deepEqual(fs.readFileSync(out), f.original);
  assert.equal(readLog(f.file).length, 2);
  assert.equal(f.changes[0].action, 'create');
  assert.equal(f.changes[0].fields.APP_POTACAT_UUID, readLog(f.file)[1].APP_POTACAT_UUID);
  assert.equal(await f.notice(), null);
  assert.deepEqual(planRetention([safety], { days: 1, maxBytes: 1 }, Date.now() + 864000000).remove, []);
  await assert.rejects(f.store.deleteManual(safety.id), /manual/);
  await assert.rejects(f.recover({ comparison }), /changed/);
  comparison.close();
  await assert.rejects(f.recover({ comparison }), /Compare/);
});

test('empty and header-only live logs get exact safety copies without promoting empty automatic backups', async t => {
  for (const text of ['', ADIF_HEADER]) {
    const f = await fixture(t, text);
    await assert.rejects(f.store.create(), /Empty/);
    const { safety } = await f.recover();
    assert.equal(safety.contacts, 0);
    await f.store.exportAdif(safety.id, f.file + '.export');
    assert.equal(fs.readFileSync(f.file + '.export', 'utf8'), text);
  }
});

test('eligibility, source integrity, same-size live edits and backup failure all block writes', async t => {
  const f = await fixture(t);
  for (const eligible of [() => false, async () => true]) await assert.rejects(f.recover({ eligible }), /allowed/);
  fs.writeFileSync(f.file, f.original.toString().replace('W1AW', 'W8AW'));
  await assert.rejects(f.recover(), /changed/);
  fs.writeFileSync(f.file, f.original);
  const create = f.store.create;
  f.store.create = async () => { throw new Error('disk full'); };
  await assert.rejects(f.recover(), /disk full/);
  f.store.create = create;
  const data = path.join(f.store.dir, f.input.id, 'logbook.adi.gz');
  fs.truncateSync(data, 1);
  await assert.rejects(f.recover(), /metadata/);
  assert.deepEqual(fs.readFileSync(f.file), f.original);
  assert.deepEqual(f.changes, []);
  assert.equal(await f.notice(), null);
});

test('a late eligibility change or concurrent append during safety capture cannot be overwritten', async t => {
  const f = await fixture(t);
  const create = f.store.create;
  let allowed = true;
  f.store.create = async opts => { const saved = await create(opts); allowed = false; return saved; };
  await assert.rejects(f.recover({ eligible: () => allowed }), /allowed/);
  assert.deepEqual(fs.readFileSync(f.file), f.original);
  f.store.create = async opts => {
    const saved = await create(opts);
    appendRecords(f.file, [{ CALL: 'K9ABC' }]);
    return saved;
  };
  await assert.rejects(f.recover(), /changed/);
  assert.deepEqual(readLog(f.file).map(r => r.CALL), ['W1AW', 'K9ABC']);
  assert.deepEqual(f.changes, []);
});

test('locked rename refuses in-place fallback and leaves the original and a reviewable intent', async t => {
  const f = await fixture(t);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.file) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return rename(from, to);
  });
  await assert.rejects(f.recover(), /locked/);
  assert.deepEqual(fs.readFileSync(f.file), f.original);
  assert.deepEqual(f.changes, []);
  const notice = await f.notice();
  assert.equal(notice.state, 'before');
  assert.deepEqual(Receipts.list(f.root, f.file), []);
  assert.ok(!fs.existsSync(f.file + '.bak-rewrite'));
  await assert.rejects(f.recover(), /interrupted/);
  await Recovery.acknowledge(f.root, f.file, f.store, notice, () => {});
  assert.equal(await f.notice(), null);
  assert.ok(await f.store.verify(notice.safety));
});

test('interruption after rename survives restart, drive removal and later logging without replay', async t => {
  const f = await fixture(t);
  await assert.rejects(f.recover({ sink() { throw new Error('journal unavailable'); } }), /journal unavailable/);
  assert.equal((await f.notice()).state, 'after');
  assert.deepEqual(Receipts.list(f.root, f.file), []);
  await f.manager.shutdown();
  fs.renameSync(f.external, f.external + '-offline');
  await startBackups(f.args).shutdown();
  assert.equal(f.reports[0][0], 'interrupted recovery');
  const notice = await f.notice();
  await assert.rejects(Recovery.acknowledge(f.root, f.file, f.store, notice, () => {}));
  fs.renameSync(f.external + '-offline', f.external);
  appendRecords(f.file, [{ CALL: 'K3ABC' }]);
  assert.equal((await f.notice()).state, 'different');
  await assert.rejects(Recovery.acknowledge(f.root, f.file, f.store, notice, () => {}), /review/);
  assert.deepEqual(readLog(f.file).map(r => r.CALL), ['W1AW', 'W2AW', 'K3ABC']);
});

test('corrupt intent blocks recovery without stopping ordinary logging', async t => {
  const f = await fixture(t);
  fs.mkdirSync(f.root, { recursive: true });
  fs.writeFileSync(logbookBackups(f.root, f.file).dir + '.recovery.json', '{');
  assert.match((await f.notice()).message, /Cannot read/);
  await assert.rejects(f.recover());
  appendRecords(f.file, [{ CALL: 'K1ABC' }]);
  assert.equal(readLog(f.file).length, 2);
});

test('process exit with a flushed stage leaves a local intent and restart never promotes it', async t => {
  const f = await fixture(t);
  await f.manager.shutdown();
  const child = require('node:child_process').spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    const { root, external, file, baseline } = JSON.parse(process.argv[1]);
    const store = require('./lib/logbook-backup').logbookBackups(external, file);
    const original = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === file) process.exit(71);
      return original(from, to);
    };
    require('./lib/logbook-recovery').transact({ root, store, baseline,
      guard: () => true, mutate: rows => rows.concat({ CALL: 'K8ABC', APP_POTACAT_UUID: require('node:crypto').randomUUID() }), sink() {} });
  `, JSON.stringify({ root: f.root, external: f.external, file: f.file, baseline: f.baseline })],
  { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 15000 });
  assert.equal(child.status, 71, child.stderr);
  await startBackups(f.args).shutdown();
  assert.deepEqual(fs.readFileSync(f.file), f.original);
  assert.equal(f.reports[0][0], 'interrupted recovery');
  const notice = await f.notice();
  assert.equal(notice.state, 'before');
  const stages = () => fs.readdirSync(path.dirname(f.file)).filter(n => n.endsWith('.tmp'));
  assert.equal(stages().length, 1);
  await Recovery.acknowledge(f.root, f.file, f.store, notice, () => {});
  assert.equal(stages().length, 0);
  assert.deepEqual(fs.readFileSync(f.file), f.original);
});

test('a partial journal write never stages a replacement or leaves a false interruption', async t => {
  const f = await fixture(t);
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (fd, content, ...args) => {
    if (typeof fd === 'number' && content.includes('"safety":')) {
      write(fd, '{');
      throw new Error('journal disk full');
    }
    return write(fd, content, ...args);
  });
  await assert.rejects(f.recover(), /journal disk full/);
  assert.equal(await f.notice(), null);
  assert.deepEqual(fs.readFileSync(f.file), f.original);
  assert.deepEqual(f.changes, []);
});

test('shutdown during preparation cancels recovery before the synchronous writer', async t => {
  const f = await fixture(t);
  const create = f.store.create;
  f.store.create = async opts => {
    const saved = await create(opts);
    f.manager.shutdown();
    return saved;
  };
  await assert.rejects(f.recover(), /allowed/);
  assert.deepEqual(fs.readFileSync(f.file), f.original);
  assert.equal(await f.notice(), null);
});

test('waiting for interruption review still prunes ordinary backups and keeps the safety copy', async t => {
  const f = await fixture(t);
  await f.store.create();
  await assert.rejects(f.recover({ sink() { throw new Error('interrupted'); } }), /interrupted/);
  await f.manager.shutdown();
  const notice = await f.notice();
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 30 * 86400000);
  await startBackups({ ...f.args, policy: { enabled: true, days: 7, intervalMinutes: 60 } }).shutdown();
  assert.equal((await f.store.list()).filter(v => v.kind === 'automatic').length, 1);
  assert.equal((await f.store.verify(notice.safety)).kind, 'safety');
  assert.equal((await f.notice()).state, 'after');
});

test('local recovery preserves all original ADIF bytes and persists holds before the change sink', async t => {
  const f = await fixture(t);
  const { automaticRecords } = require('../lib/logbook-upload-holds');
  const original = Buffer.from('Vendor log\r\n<USERDEF1:5:S>FIELD<EOH>\r\n<call:4>W1AW <APP_OTHER:4:S>café <EMPTY:0> <QSL_RCVD:1>Y <eor>');
  fs.writeFileSync(f.file, original);
  const { baseline } = await compare(f.input);
  const added = { CALL: 'K8ABC', APP_POTACAT_UUID: require('node:crypto').randomUUID(),
    APP_POTACAT_VERSION: '17', LOTW_QSL_SENT: 'N', APP_OTHER: 'preserve me' };
  await f.recover({ comparison: { baseline: () => baseline }, mutate: rows => rows.concat(added),
    sink(changes) {
      assert.deepEqual(changes, [{ action: 'create', fields: added }]);
      assert.equal(automaticRecords(f.root, f.file, readLog(f.file)).length, 1);
    } });
  assert.deepEqual(fs.readFileSync(f.file).subarray(0, original.length), original);
  assert.deepEqual(readLog(f.file)[1], added);
  await f.manager.shutdown();
  await startBackups(f.args).shutdown();
  assert.deepEqual(automaticRecords(f.root, f.file, readLog(f.file)), [readLog(f.file)[0]]);
});

test('a rewrite, a replacement, a deletion or a recycled identity is rejected before staging', async t => {
  const f = await fixture(t);
  for (const mutate of [
    rows => { rows[0].COMMENT = 'overwritten'; }, rows => [{ ...rows[0] }], () => [],
    rows => rows.concat({ CALL: 'K2ABC' }),
    rows => rows.concat({ CALL: 'K2ABC', APP_POTACAT_UUID: rows[0].APP_POTACAT_UUID.toUpperCase() }),
  ]) {
    await assert.rejects(f.recover({ mutate }), /existing contact|distinct/);
    assert.deepEqual(fs.readFileSync(f.file), f.original);
    assert.equal(await f.notice(), null);
  }
  assert.deepEqual(f.changes, []);
});

test('lost fields in a staged addition fail the readback and leave the live file intact', async t => {
  const f = await fixture(t);
  await assert.rejects(f.recover({ mutate: rows => rows.concat({
    CALL: 'K2ABC', APP_POTACAT_UUID: require('node:crypto').randomUUID(), EMPTY: '',
  }) }), /preserve/);
  assert.deepEqual(fs.readFileSync(f.file), f.original);
  assert.equal((await f.notice()).state, 'before');
  assert.deepEqual(f.changes, []);
});

test('failure to publish the upload hold refuses the log rename', async t => {
  const f = await fixture(t);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('.upload-holds.json')) throw new Error('hold disk full');
    return rename(from, to);
  });
  await assert.rejects(f.recover(), /hold disk full/);
  assert.deepEqual(fs.readFileSync(f.file), f.original);
  assert.equal((await f.notice()).state, 'before');
  assert.deepEqual(f.changes, []);
});

test('receipt validation survives a disconnected backup drive and expiry only removes the receipt', async t => {
  const f = await fixture(t);
  const { safety } = await f.recover();
  const original = fs.readFileSync(f.file);
  fs.renameSync(f.external, f.external + '-offline');
  const [receipt] = Receipts.list(f.root, f.file);
  assert.equal(await Receipts.matches(f.root, f.file, receipt.safety), true);
  fs.renameSync(f.external + '-offline', f.external);
  assert.deepEqual(Receipts.list(f.root, f.file, receipt.completed + 30 * 86400000), []);
  assert.equal((await f.store.verify(safety.id)).kind, 'safety');
  assert.equal((await f.store.verify(receipt.source)).kind, 'manual');
  assert.deepEqual(fs.readFileSync(f.file), original);
  const { automaticRecords } = require('../lib/logbook-upload-holds');
  assert.deepEqual(automaticRecords(f.root, f.file, readLog(f.file)).map(q => q.CALL), ['W1AW']);
});
