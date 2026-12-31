'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { gunzipSync } = require('node:zlib');
const { readSrc } = require('./_src');
const { ADIF_HEADER } = require('../lib/adif-writer');
const QsoLog = require('../lib/qso-log');
const { startBackups } = require('../lib/logbook-backup-manager');
const { logbookBackups } = require('../lib/logbook-backup');

function station(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'logbook-manager-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'contacts.adi');
  const store = logbookBackups(root, file);
  const warnings = [];
  const args = { root, getLogPath: () => file, report: (reason, err) => warnings.push([reason, err.message]) };
  return { file, root, store, warnings, args };
}
const qso = CALL => ({ CALL, QSO_DATE: '20261231', TIME_ON: '120000', BAND: '20m', MODE: 'CW' });
const bytes = (store, version) => gunzipSync(fs.readFileSync(path.join(store.dir, version.id, 'logbook.adi.gz')));

test('startup, hourly, daily cleanup, switch, other operator and final flush', async t => {
  const { root, args, file, store, warnings } = station(t);
  let tick, cleared = 0, cleanups = 0, now = Date.now(), active = file;
  const timers = { setTimeout, clearTimeout,
    setInterval(fn, delay) { tick = fn; assert.equal(delay, 3600000); return { unref() {} }; },
    clearInterval() { cleared++; },
  };
  t.mock.method(Date, 'now', () => now);
  QsoLog.appendRecords(file, [qso('W1AW')]);
  const manager = startBackups({ ...args, timers, getLogPath: () => active, storeFor(root, file) {
    const s = logbookBackups(root, file);
    return { ...s, rotate(opts) { cleanups++; return s.rotate(opts); } };
  } });
  await manager.idle();
  assert.equal((await store.list())[0].reason, 'startup');
  await tick();
  assert.equal((await store.list()).length, 1);
  assert.equal(cleanups, 1);
  now += 3600000;
  QsoLog.appendRecords(file, [qso('W2AW')]);
  await tick();
  assert.equal((await store.list())[0].reason, 'scheduled');
  now += 86400000;
  await tick();
  assert.equal(cleanups, 2);
  now += 3600000;
  QsoLog.appendRecords(file, [qso('W3AW')]);
  active = path.join(root, 'next.adi');
  const guest = path.join(root, 'guest.adi');
  manager.track(guest);
  QsoLog.appendRecords(guest, [qso('W4AW')]);
  fs.writeFileSync(active, ADIF_HEADER);
  await manager.tick('switch');
  assert.equal((await store.list())[0].contacts, 3);
  assert.equal((await logbookBackups(root, guest).list())[0].contacts, 1);
  QsoLog.appendRecords(active, [qso('W5AW')]);
  let resumed = 0;
  assert.equal(manager.holdQuit(() => resumed++), true);
  assert.equal(manager.holdQuit(() => resumed++), true);
  await manager.shutdown();
  assert.equal(manager.holdQuit(() => resumed++), false);
  assert.equal(resumed, 1);
  assert.equal(cleared, 1);
  assert.equal((await logbookBackups(root, active).list())[0].reason, 'shutdown');
  assert.deepEqual(warnings, []);
});

test('real import, duplicate rejection and deletion preserve exact pre-write bytes', async t => {
  const { args, file, store, warnings } = station(t);
  QsoLog.appendRecords(file, [qso('W1AW')]);
  const first = fs.readFileSync(file);
  const manager = startBackups(args);
  await manager.idle();
  const main = readSrc(path.resolve(__dirname, '../main.js'));
  const ctx = vm.createContext({ require: m => require(path.resolve(__dirname, '..', m)),
    QsoLog, logBackups: manager, qsoLogPath: () => file, qsoLogSink() {}, scheduleEventBoardRescan() {} });
  for (const fn of ['mutateQsoLog', 'importQsoRecords']) {
    const start = main.indexOf('function ' + fn + '(');
    vm.runInContext(main.slice(start, main.indexOf('\n}\n', start) + 2), ctx);
  }
  assert.equal(ctx.importQsoRecords([qso('K2ABC'), qso('K3ABC')]).imported, 2);
  const second = fs.readFileSync(file);
  assert.equal(ctx.importQsoRecords([qso('K2ABC')]).imported, 0);
  ctx.mutateQsoLog(() => false, 'pre-delete');
  ctx.mutateQsoLog(rows => rows.slice(0, 1), 'pre-delete');
  await manager.shutdown();
  const copies = (await store.list()).filter(v => v.kind === 'recovery');
  assert.equal(copies.length, 2);
  assert.deepEqual(bytes(store, copies.find(v => v.reason === 'pre-import')), first);
  assert.deepEqual(bytes(store, copies.find(v => v.reason === 'pre-delete')), second);
  assert.deepEqual(await store.pending(), []);
  assert.deepEqual(warnings, []);
});

test('a staged pre-repair file survives interrupted compression and a restart', async t => {
  const { file, store, args, warnings } = station(t);
  const old = ADIF_HEADER + '<CALLSIGN:4>W1AW <EOR>\n';
  fs.writeFileSync(file, old);
  QsoLog.repairFieldNames(file, (_, reason) => store.stageRecovery(reason));
  assert.equal((await store.pending()).length, 1);
  assert.notEqual(fs.readFileSync(file, 'utf8'), old);
  const manager = startBackups(args);
  await manager.shutdown();
  const version = (await store.list()).find(v => v.reason === 'pre-field-repair');
  assert.equal(bytes(store, version).toString(), old);
  assert.deepEqual(await store.pending(), []);
  assert.deepEqual(warnings, []);
});

test('a backup failure protects a bulk rewrite without blocking new contacts', async t => {
  const { file, args, warnings, root } = station(t);
  QsoLog.appendRecords(file, [qso('W1AW')]);
  const original = fs.readFileSync(file);
  const blocked = path.join(root, 'blocked');
  fs.writeFileSync(blocked, 'not a directory');
  const manager = startBackups({ ...args, root: blocked });
  await manager.idle();
  assert.throws(() => QsoLog.mutateLog(file, () => [], {
    beforeWrite: f => manager.checkpoint(f, 'pre-delete'),
    sink: () => assert.fail('must not journal a failed deletion'),
  }), /cancelled/);
  assert.deepEqual(fs.readFileSync(file), original);
  QsoLog.appendRecords(file, [qso('K2ABC')]);
  await manager.shutdown();
  assert.equal(QsoLog.readLog(file).length, 2);
  assert.deepEqual(warnings.map(w => w[0]), ['startup', 'pre-delete', 'shutdown']);
});

test('missing logs stay absent, a stalled drive cannot prevent exit', async t => {
  const { args, warnings, file } = station(t);
  const manager = startBackups({ ...args, quitMs: 25, storeFor: () => ({
    pending: async () => [], rotate: async () => {}, create: () => new Promise(() => {}),
  }) });
  await manager.idle();
  assert.ok(!fs.existsSync(file));
  QsoLog.appendRecords(file, [qso('W1AW')]);
  await manager.shutdown();
  assert.match(warnings[0][1], /timed out/);
});

test('compression failure leaves the original for the next launch', async t => {
  const { file, store, args, warnings } = station(t);
  QsoLog.appendRecords(file, [qso('W1AW')]);
  const before = fs.readFileSync(file);
  const manager = startBackups({ ...args, storeFor: () => ({
    ...store, finishRecovery: async () => { throw new Error('compression failed'); },
  }) });
  await manager.idle();
  manager.checkpoint(file, 'pre-n3fjp-import');
  QsoLog.appendRecords(file, [qso('W2AW')]);
  await manager.shutdown();
  assert.deepEqual(warnings, [['pre-n3fjp-import', 'compression failed']]);
  const [pending] = await store.pending();
  assert.deepEqual(fs.readFileSync(path.join(store.dir, pending)), before);
  await startBackups(args).shutdown();
  const saved = (await store.list()).find(v => v.reason === 'pre-n3fjp-import');
  assert.deepEqual(bytes(store, saved), before);
  assert.deepEqual(await store.pending(), []);
});

test('desktop failures are rate limited and headless failures only log', async t => {
  const { file, root } = station(t);
  fs.writeFileSync(file, '<CALL:4>W1AW');
  const messages = [];
  let shown = 0;
  const start = require('../main/logbook-backups');
  class Notification {
    static isSupported() { return true; }
    show() { shown++; }
  }
  for (const desktop of [false, true]) {
    const manager = start({ app: { getPath: () => root }, getLogPath: () => file,
      Notification, canNotify: () => desktop, sendCatLog: line => messages.push(line) }).start();
    await manager.shutdown();
    assert.equal(shown, desktop ? 1 : 0);
  }
  assert.equal(messages.length, 4);
  assert.ok(messages.every(m => m.includes('WARNING')));
});
