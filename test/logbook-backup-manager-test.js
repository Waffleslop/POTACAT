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
const { DEFAULTS } = require('../lib/logbook-retention');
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
    return { ...s, rotate(...args) { cleanups++; return s.rotate(...args); } };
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
  const { args, warnings, file, store } = station(t);
  const manager = startBackups({ ...args, quitMs: 25, storeFor: () => ({
    ...store, create: () => new Promise(() => {}),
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

test('startup and daily cleanup retain the last comparable version until a sound replacement exists', async t => {
  const { args, store, file, warnings } = station(t);
  let now = Date.UTC(2026, 11, 1, 12);
  t.mock.method(Date, 'now', () => now);
  QsoLog.appendRecords(file, [qso('W1AW')]);
  const good = (await store.create()).version;
  const original = fs.readFileSync(file);
  now += 1000;
  fs.writeFileSync(file, '<CALL:5>W1ABC <COMMENT:80>partial<EOR>');
  const manager = startBackups(args);
  t.after(() => manager.shutdown());
  await manager.idle();
  const copies = await store.list();
  assert.equal(copies.length, 2);
  assert.deepEqual(bytes(store, good), original);
  assert.match(warnings[0][1], /ADIF record 1/);
  now += 8 * 86400000;
  await manager.tick();
  assert.deepEqual(await store.list(), copies);
  assert.match(manager.failure(file), /ADIF record 1/);
  fs.writeFileSync(file, original);
  now += 86400000;
  await manager.tick();
  const remaining = await store.list();
  assert.equal(remaining.length, 1);
  assert.notEqual(remaining[0].id, good.id);
  assert.deepEqual(bytes(store, remaining[0]), original);
  assert.equal(manager.failure(file), undefined);
});

test('a newer valid day cannot vouch for a malformed copy displacing older history', async t => {
  const { store, file } = station(t);
  let now = Date.UTC(2026, 11, 1, 12);
  t.mock.method(Date, 'now', () => now);
  QsoLog.appendRecords(file, [qso('W1AW')]);
  const original = fs.readFileSync(file);
  const good = (await store.create()).version;
  now += 3600000;
  fs.writeFileSync(file, '<CALL:5>W1ABC <COMMENT:80>partial<EOR>');
  const bad = (await store.create()).version;
  now += 2 * 86400000;
  fs.writeFileSync(file, original);
  const fresh = (await store.create()).version;
  for (const policy of [{ thin: true }, { thin: false, maxBytes: bad.compressedBytes + fresh.compressedBytes }]) {
    const plan = await store.preview(policy);
    assert.deepEqual(plan.remove, [good]);
    await assert.rejects(store.rotate(policy), /ADIF record 1/);
    assert.deepEqual(bytes(store, good), original);
  }
});

test('startup and shutdown skip a large header with trailing whitespace without warning', async t => {
  const { file, args, store, warnings } = station(t);
  fs.writeFileSync(file, 'é'.repeat(65535) + '<EOH>\r\n' + ' \t\n'.repeat(30000));
  const manager = startBackups(args);
  await manager.idle();
  await manager.shutdown();
  assert.deepEqual(warnings, []);
  assert.deepEqual(await store.list(), []);
});

test('without a header, whitespace is empty but a partial record still fails verification', async t => {
  const { file, args, store, warnings } = station(t);
  fs.writeFileSync(file, ' '.repeat(65524));
  const manager = startBackups(args);
  await manager.idle();
  assert.deepEqual(warnings, []);
  fs.appendFileSync(file, '<CALL:4>W1AW');
  await manager.tick('switch');
  assert.match(manager.failure(file), /incomplete ADIF/i);
  assert.deepEqual(await store.list(), []);
  fs.appendFileSync(file, '<EOR>\n');
  await manager.shutdown();
  assert.equal(manager.failure(file), undefined);
  assert.equal((await store.list())[0].contacts, 1);
});

for (const [scenario, offset, daily, maxBytes] of [
  ['same slot at startup', 10, false],
  ['equal timestamps', 0, false],
  ['daily budget across slots', 61, true, 1],
]) {
  test('clock correction protects the current capture and recovery history: ' + scenario, async t => {
    const { args, file, store } = station(t);
    const day = 86400000, base = Date.UTC(2026, 11, 10, 12, 15);
    let now = base - 8 * day;
    t.mock.method(Date, 'now', () => now);
    QsoLog.appendRecords(file, [qso('W1AW'), qso('W2AW')]);
    const { version: recovery } = await store.finishRecovery(store.stageRecovery('pre-import'));
    now = base - day;
    fs.writeFileSync(file, ADIF_HEADER);
    const start = () => startBackups({ ...args, policy: maxBytes ? { ...DEFAULTS, maxBytes } : DEFAULTS });
    let manager;
    t.after(async () => manager?.shutdown());
    if (daily) {
      manager = start();
      await manager.idle();
    }
    now = base + offset * 60000;
    QsoLog.appendRecords(file, [qso('W1AW')]);
    const { version: prior } = await store.create();
    now = base;
    QsoLog.appendRecords(file, [qso('W2AW'), qso('W3AW')]);
    const live = fs.readFileSync(file);
    if (daily) await manager.tick();
    else {
      manager = start();
      await manager.idle();
    }
    const history = await store.list();
    assert.equal(history.length, 3);
    await store.verify(prior.id);
    await store.verify(recovery.id);
    const current = history.find(v => v.contacts === 3);
    assert.deepEqual(bytes(store, current), live);
    assert.match(manager.failure(file), /clock/i);
    assert.equal((await store.create()).created, false);
    const plan = await store.preview();
    await assert.rejects(store.rotate({}, new Set(plan.remove.map(v => v.id))), /clock/i);
    now += day;
    await manager.tick();
    assert.equal(manager.failure(file), undefined);
    const retained = await store.list();
    assert.ok(!retained.some(v => v.id === recovery.id));
    assert.deepEqual(bytes(store, retained[0]), live);
    assert.deepEqual(fs.readFileSync(file), live);
  });
}

test('a future automatic copy does not duplicate unchanged hourly captures', async t => {
  const { args, file, store } = station(t);
  let now = Date.UTC(2026, 11, 10, 12);
  t.mock.method(Date, 'now', () => now);
  QsoLog.appendRecords(file, [qso('W1AW')]);
  await store.create();
  now -= 86400000;
  QsoLog.appendRecords(file, [qso('W2AW')]);
  const manager = startBackups(args);
  await manager.idle();
  for (let i = 0; i < 6; i++) {
    now += 3600000;
    await manager.tick();
  }
  await manager.shutdown();
  assert.deepEqual((await store.list()).map(v => v.contacts), [1, 2]);
});

test('a clock rollback while running does not postpone capture until the old due time', async t => {
  const { args, file, store } = station(t);
  let now = Date.UTC(2026, 11, 10, 12);
  t.mock.method(Date, 'now', () => now);
  QsoLog.appendRecords(file, [qso('W1AW')]);
  const manager = startBackups(args);
  await manager.idle();
  now -= 86400000;
  QsoLog.appendRecords(file, [qso('W2AW')]);
  await manager.tick();
  assert.deepEqual((await store.list()).map(v => v.contacts), [1, 2]);
  await manager.shutdown();
});

test('an append after automatic capture stops cleanup before deleting history', async t => {
  const { args, file, store } = station(t);
  let now = Date.UTC(2026, 11, 1, 12);
  t.mock.method(Date, 'now', () => now);
  QsoLog.appendRecords(file, [qso('W1AW')]);
  const { version } = await store.finishRecovery(store.stageRecovery('pre-import'));
  now += 8 * 86400000;
  const manager = startBackups({ ...args, storeFor: () => ({
    ...store, rotate(...params) {
      QsoLog.appendRecords(file, [qso('W2AW')]);
      return store.rotate(...params);
    },
  }) });
  await manager.idle();
  assert.match(manager.failure(file), /Logbook changed/);
  await store.verify(version.id);
  assert.equal(QsoLog.readLog(file).length, 2);
  await manager.shutdown();
});
