'use strict';
// lib/log-backup.js: one backup, and which copies stay (#1541). Made-up logs in a temporary folder.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, after } = require('node:test');
const { Worker } = require('worker_threads');
const B = require('../lib/log-backup');
const LogKeep = require('../lib/log-keep');
const QsoLog = require('../lib/qso-log');
const { parseRawAdifBackup } = require('../lib/adif');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'log-backup-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const NOW = Date.UTC(2026, 11, 31, 14, 5, 9);
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const contact = (i) => ({ CALL: `K${i % 10}T${String.fromCharCode(65 + (i % 26))}T`, QSO_DATE: '20261231', TIME_ON: String(100000 + i).slice(-6), BAND: '20m', MODE: 'FT8', COMMENT: 'made up' });
let n = 0;
function station(contacts = 3) {
  const dir = path.join(root, 's' + (++n));
  fs.mkdirSync(dir);
  const logPath = path.join(dir, 'potacat_qso_log.adi');
  if (contacts) QsoLog.appendRecords(logPath, Array.from({ length: contacts }, (_, i) => contact(i)));
  return { logPath, standard: path.join(dir, 'log-backups'), now: NOW };
}
const limits = { ...B.LIMITS, leaveFree: 0 };
const quick = { tries: 3, pauseMs: 1 };
const run = (job, l = limits) => B.backUp(job, LogKeep.gate, l, quick);
const copies = (dir, log) => B.listCopies(dir, log).map((c) => c.name);

test('a copy holds the log byte for byte, and Import Log can read it', () => {
  const s = station();
  const a = run(s);
  assert.equal(a.result, 'saved');
  assert.equal(a.contacts, 3);
  assert.equal(a.name, 'potacat_qso_log 2026-12-31 14-05-09 UTC 3 contacts.adi.gz');
  assert.deepEqual(parseRawAdifBackup(path.join(a.dir, a.name)), QsoLog.readLog(s.logPath));
});

test('a log that has not changed is neither read nor copied again', () => {
  const s = station();
  run(s);
  const open = fs.openSync;
  fs.openSync = (f, ...r) => { assert.notEqual(f, s.logPath, 'the log was read'); return open(f, ...r); };
  let a;
  try { a = run({ ...s, now: NOW + HOUR }); } finally { fs.openSync = open; }
  assert.equal(a.result, 'unchanged');
  assert.equal(copies(a.dir, s.logPath).length, 1);
});

test('no log, an empty log and a log of only a header give no copy', () => {
  const s = station(0);
  assert.equal(run(s).result, 'nothing');
  fs.writeFileSync(s.logPath, '');
  assert.equal(run(s).result, 'nothing');
  fs.writeFileSync(s.logPath, 'ADIF Export\n<EOH>\n');
  assert.equal(run(s).result, 'nothing');
  assert.ok(!fs.existsSync(s.standard));
});

test('B: a backup folder that is away: the copy goes to the standard folder, and the missing one is not made', () => {
  const s = station();
  const chosen = path.join(root, 'unplugged', 'POTACAT Log Backups');
  const a = run({ ...s, chosen });
  assert.equal(a.result, 'saved');
  assert.equal(a.missing, true);
  assert.ok(a.dir.startsWith(s.standard));
  assert.ok(!fs.existsSync(path.dirname(chosen)));
  fs.mkdirSync(chosen, { recursive: true }); // plugged in again
  const back = run({ ...s, chosen, now: NOW + HOUR });
  assert.equal(back.result, 'saved');
  assert.equal(back.missing, false);
  assert.ok(back.dir.startsWith(chosen));
});

test('B: a backup folder that cannot be written: the standard folder, too', () => {
  const s = station();
  const chosen = path.join(root, 'readonly' + n);
  fs.mkdirSync(chosen);
  fs.writeFileSync(B.folderFor(chosen, s.logPath), 'in the way');
  const a = run({ ...s, chosen });
  assert.equal(a.result, 'saved');
  assert.equal(a.missing, true);
});

test('an almost full drive: no copy, the reason, nothing left behind', () => {
  const s = station();
  const a = run(s, { ...limits, leaveFree: Infinity });
  assert.equal(a.result, 'failed');
  assert.equal(a.code, 'ENOSPC');
  assert.deepEqual(fs.readdirSync(B.folderFor(s.standard, s.logPath)), []);
});

test('a write that fails half way leaves the earlier copies and no part file', () => {
  const s = station();
  const first = run(s);
  QsoLog.appendRecords(s.logPath, [contact(9)]);
  const rename = fs.renameSync;
  fs.renameSync = () => { throw Object.assign(new Error('gone'), { code: 'EIO' }); };
  let a;
  try { a = run({ ...s, now: NOW + HOUR }); } finally { fs.renameSync = rename; }
  assert.equal(a.result, 'failed');
  assert.deepEqual(fs.readdirSync(first.dir).sort(), [B.STATE, first.name].sort());
});

const copy = (when, bytes, beforeChange = false, contacts = bytes) => ({ name: B.copyName('log.adi', when, contacts, beforeChange), when, bytes, contacts, beforeChange });
const left = (all, now, l = B.LIMITS, just) => { const gone = new Set(B.planRemoval(all, now, l, just)); return all.filter((c) => !gone.has(c)); };

test('C: copies made before changes count toward the limit like all others', () => {
  const all = [];
  for (let h = 0; h < 20; h++) all.push(copy(NOW - h * HOUR, 10, h % 2 === 1));
  const kept = left(all, NOW, { ...B.LIMITS, maxBytes: 100 });
  assert.equal(kept.reduce((t, c) => t + c.bytes, 0), 100);
  assert.ok(kept.some((c) => c.beforeChange));
  assert.equal(Math.min(...kept.map((c) => c.when)), all[9].when, 'the oldest went');
});

test('C: a backup every minute for a day leaves one copy an hour', () => {
  const start = Math.floor(NOW / HOUR) * HOUR;
  const all = [];
  for (let m = 0; m < 23 * 60; m++) all.push(copy(start - m * 60e3, 1000 - (m % 60)));
  assert.ok(left(all, start).length <= 25);
});

test('after a day the largest copy of each day stays: a log that lost contacts does not replace the whole one', () => {
  const day = Math.floor(NOW / DAY) * DAY - 3 * DAY;
  const whole = copy(day + 5 * HOUR, 5000);
  const all = [copy(NOW, 40), copy(day + 9 * HOUR, 40), copy(day + 7 * HOUR, 40), whole, copy(day + HOUR, 4900)];
  assert.deepEqual(left(all, NOW), [all[0], whole]);
});

test('within an hour too: a log emptied after a backup does not push the good copy out', () => {
  const hour = Math.floor(NOW / HOUR) * HOUR;
  const all = [copy(hour + 50e3, 40), copy(hour + 5e3, 5000), copy(hour + 1e3, 4000)];
  assert.deepEqual(left(all, hour + 60e3), all.slice(0, 2));
});

test('copies older than 30 days go, the newest ten stay whatever the clock says', () => {
  const all = Array.from({ length: 45 }, (_, d) => copy(NOW - d * DAY, 10));
  assert.equal(left(all, NOW).length, 30);
  assert.equal(left(all, NOW + 3650 * DAY).length, 10);
  const wrongClock = copy(0, 10, false, 5); // a Pi that started without the time
  assert.ok(left([...all, wrongClock], NOW, B.LIMITS, wrongClock.name).includes(wrongClock));
});

test('copies from before a change: all for 7 days, then one a day, and the hourly ones do not push them out', () => {
  const all = [];
  for (let d = 0; d < 40; d++) for (const h of [1, 1.2, 1.4, 2]) all.push(copy(NOW - d * DAY - h * HOUR, 1000 + d, true));
  const hourly = all.map((c) => copy(c.when + 60e3, 9000));
  const kept = left([...all, ...hourly], NOW).filter((c) => c.beforeChange);
  const age = (c) => (NOW - c.when) / DAY;
  assert.equal(kept.filter((c) => age(c) < 7).length, 28);
  const later = kept.filter((c) => age(c) >= 7);
  assert.equal(new Set(later.map((c) => Math.floor(c.when / DAY))).size, later.length);
  assert.equal(later.length, 23);
  assert.ok(Math.max(...kept.map(age)) < 30);
});

test('the copy with the most contacts stays, however old and however small the limit; the newest of equals', () => {
  const best = copy(NOW - 90 * DAY, 500, false, 4000);
  const all = [copy(NOW, 900, false, 40), ...Array.from({ length: 30 }, (_, i) => copy(NOW - (i + 1) * DAY, 900, false, 40)), best, copy(NOW - 91 * DAY, 500, false, 4000)];
  assert.deepEqual(left(all, NOW, { ...B.LIMITS, maxBytes: 1000 }), [all[0], best]);
  const roomy = left(all, NOW, { ...B.LIMITS, maxBytes: 3200 });
  assert.equal(roomy.reduce((t, c) => t + c.bytes, 0), 3200, 'it counts toward the limit');
});

test('one after another through the real backup: the log before each edit outlives larger copies of the same hour', () => {
  const s = station(3);
  const kept = [];
  LogKeep.setKeeper((k) => kept.push(k));
  const hour = Math.floor(NOW / HOUR) * HOUR;
  let a;
  try {
    run({ ...s, now: hour }); // the hourly copy holds the same content as the log before the edit
    QsoLog.mutateLog(s.logPath, (q) => { q[0].CALL = 'W0RONG'; });
    a = run({ ...s, now: hour + 60e3, kept: kept.shift() });
    for (let i = 1; i < 6; i++) {
      QsoLog.appendRecords(s.logPath, Array.from({ length: 20 }, (_, k) => contact(i * 100 + k)));
      run({ ...s, now: hour + i * 300e3 });
    }
  } finally { LogKeep.setKeeper(null); }
  const names = copies(a.dir, s.logPath);
  assert.ok(names.includes(a.name), names.join());
  assert.match(a.name, /before a change/);
  assert.ok(parseRawAdifBackup(path.join(a.dir, a.name)).every((q) => q.CALL !== 'W0RONG'));
  assert.equal(names.length, 2, 'the hourly ones are thinned as before');
  // A log emptied by damage, for weeks: the full one is still there.
  QsoLog.mutateLog(s.logPath, (q) => q.slice(0, 1));
  for (let d = 1; d < 60; d++) { QsoLog.appendRecords(s.logPath, [contact(d)]); run({ ...s, now: hour + d * DAY }, { ...limits, atLeast: 2 }); }
  assert.ok(copies(a.dir, s.logPath).some((x) => / 103 contacts/.test(x)), copies(a.dir, s.logPath).join());
});

test('one copy larger than the limit is still kept', () => {
  assert.equal(left([copy(NOW, 900), copy(NOW - DAY, 900, false, 800)], NOW, { ...B.LIMITS, maxBytes: 100 }).length, 1);
});

test('D: what a POTACAT that closed in the middle of a backup left is cleared', () => {
  const s = station();
  const a = run(s);
  const old = path.join(a.dir, B.copyName(s.logPath, NOW - DAY, 3, false) + '.part');
  const fresh = path.join(a.dir, B.copyName(s.logPath, NOW - 60e3, 3, false) + '.part');
  for (const f of [old, fresh]) fs.writeFileSync(f, 'half');
  fs.utimesSync(old, (NOW - DAY) / 1000, (NOW - DAY) / 1000);
  fs.utimesSync(fresh, (NOW - 60e3) / 1000, (NOW - 60e3) / 1000);
  assert.equal(run({ ...s, now: NOW + 1000 }).result, 'unchanged');
  assert.ok(!fs.existsSync(old));
  assert.ok(fs.existsSync(fresh), 'one that may still be written stays');
});

test('only our own copies of this log are ever removed', () => {
  const s = station();
  const dir = B.folderFor(s.standard, s.logPath);
  fs.mkdirSync(dir, { recursive: true });
  const theirs = ['notes.txt', 'potacat_qso_log.adi', 'other 2020-01-01 00-00-00 UTC 9 contacts.adi.gz', 'keep potacat_qso_log 2020-01-01 00-00-00 UTC 9 contacts.adi.gz',
    'potacat_qso_log 2020-01-01 00-00-00 UTC 9 contacts - Field Day.adi.gz', 'potacat_qso_log 2020-13-45 00-00-00 UTC 9 contacts.adi.gz'];
  for (const f of theirs) fs.writeFileSync(path.join(dir, f), 'x');
  fs.mkdirSync(path.join(dir, B.copyName(s.logPath, NOW - 900 * DAY, 9, false)));
  const ours = B.copyName(s.logPath, NOW - 800 * DAY, 2, false);
  fs.writeFileSync(path.join(dir, ours), 'x');
  run(s, { ...limits, maxBytes: 1 });
  const now = fs.readdirSync(dir);
  for (const f of theirs) assert.ok(now.includes(f), f);
  assert.ok(now.includes(B.copyName(s.logPath, NOW - 900 * DAY, 9, false)), 'a folder with such a name');
  assert.ok(!now.includes(ours));
});

test('two computers and two logs never share a folder', () => {
  const dirs = [['/a/log.adi', 'shack'], ['/a/log.adi', 'laptop'], ['/b/log.adi', 'shack']].map(([l, h]) => B.folderFor(root, l, h));
  assert.equal(new Set(dirs).size, 3);
});

test('E: a contact saved while the log is being read: a good copy, no failure', () => {
  const s = station(4000);
  const before = QsoLog.readLog(s.logPath);
  const read = fs.readSync;
  let saved = 0;
  fs.readSync = (...a) => { if (!saved++) QsoLog.appendRecords(s.logPath, [contact(77)]); return read(...a); };
  let a;
  try { a = run(s); } finally { fs.readSync = read; }
  assert.equal(a.result, 'saved');
  assert.deepEqual(parseRawAdifBackup(path.join(a.dir, a.name)), before);
  const next = run({ ...s, now: NOW + HOUR });
  assert.equal(next.result, 'saved', 'the contact is in the next one');
  assert.equal(next.contacts, 4001);
});

test('E: a log another program rewrites during the read is read again, never half and half', () => {
  const s = station(4000);
  const other = Buffer.from(fs.readFileSync(s.logPath, 'latin1').replace(/made up/g, 'changed'), 'latin1');
  const read = fs.readSync;
  let calls = 0;
  fs.readSync = (...a) => { if (calls++ === 1) fs.writeFileSync(s.logPath, other); return read(...a); };
  let a;
  try { a = run(s); } finally { fs.readSync = read; }
  assert.equal(a.result, 'saved');
  assert.ok(QsoLog.readLog(s.logPath).every((q) => q.COMMENT === 'changed'));
  assert.deepEqual(parseRawAdifBackup(path.join(a.dir, a.name)), QsoLog.readLog(s.logPath));
});

test('the worker does one job and ends', async () => {
  const s = station();
  const w = new Worker(path.join(__dirname, '..', 'lib', 'log-backup-worker.js'), { workerData: { job: s, gate: LogKeep.gate.buffer } });
  const [answer, code] = await Promise.all([new Promise((ok) => w.once('message', ok)), new Promise((ok) => w.once('exit', ok))]);
  assert.equal(code, 0);
  assert.ok(['saved', 'failed'].includes(answer.result)); // failed: a test computer with less than 200 MB free
});
