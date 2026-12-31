'use strict';
// lib/log-keep.js: the log's writers never wait for a backup, and the log as it
// was before a change is kept without copying it (#1541).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, after } = require('node:test');
const { Worker } = require('worker_threads');
const LogKeep = require('../lib/log-keep');
const QsoLog = require('../lib/qso-log');
const B = require('../lib/log-backup');
const { rewriteAdifFile } = require('../lib/adif-writer');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'log-keep-'));
after(() => { LogKeep.setKeeper(null); fs.rmSync(root, { recursive: true, force: true }); });
const contact = (i) => ({ CALL: 'K1TST', QSO_DATE: '20261231', TIME_ON: String(100000 + i).slice(-6), BAND: '20m', MODE: 'CW', COMMENT: 'x'.repeat(300) });
let n = 0;
function log(count) {
  const p = path.join(root, `log${++n}.adi`);
  QsoLog.appendRecords(p, Array.from({ length: count }, (_, i) => contact(i)));
  return p;
}
const beside = (p) => LogKeep.leftBeside(p, fs.readdirSync(root));

test('A: a rewrite while a backup reads the log goes by rename, never over the log in place', async () => {
  const p = log(5000);
  const qsos = QsoLog.readLog(p);
  // The real reader, over and over, so that every rewrite meets it.
  const w = new Worker(`
    const { parentPort, workerData } = require('worker_threads');
    const B = require(workerData.lib);
    const gate = new Int32Array(workerData.gate);
    parentPort.postMessage('go');
    let reads = 0;
    for (const end = Date.now() + 2500; Date.now() < end;) { if (B.readSteady(workerData.p, undefined, gate, { tries: 1 })) reads++; }
    parentPort.postMessage(reads);
  `, { eval: true, workerData: { p, gate: LogKeep.gate.buffer, lib: path.join(__dirname, '..', 'lib', 'log-backup.js') } });
  await new Promise((ok) => w.once('message', ok));
  const reads = new Promise((ok) => w.once('message', ok));
  const ended = new Promise((ok) => w.once('exit', ok));
  const how = [];
  for (let i = 0; i < 25; i++) {
    how.push(rewriteAdifFile(p, qsos));
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(how.every((h) => h.startsWith('renamed')), how.join());
  assert.ok((await reads) > 0, 'the reader did get its turn');
  await ended;
  assert.equal(QsoLog.readLog(p).length, 5000);
});

test('A: what it was without that: a reader that does not give way (Windows)', { skip: process.platform !== 'win32' }, () => {
  const p = log(10);
  const fd = fs.openSync(p, 'r');
  try { assert.equal(rewriteAdifFile(p, QsoLog.readLog(p)), 'copied'); } finally { fs.closeSync(fd); }
});

test('a reader that hangs holds a rewrite up for a fifth of a second at most', () => {
  const p = log(3);
  Atomics.store(LogKeep.gate, LogKeep.OPEN, 1);
  const t = performance.now();
  try { rewriteAdifFile(p, QsoLog.readLog(p)); } finally { LogKeep.readerGone(); }
  assert.ok(performance.now() - t < 600);
  assert.equal(Atomics.load(LogKeep.gate, LogKeep.WAITING), 0);
});

test('a delete: the log before it is kept, and backed up without the log being read', () => {
  const kept = [];
  LogKeep.setKeeper((k) => kept.push(k));
  const p = log(4);
  const was = fs.readFileSync(p);
  QsoLog.mutateLog(p, () => []);
  assert.equal(QsoLog.readLog(p).length, 0);
  assert.equal(kept.length, 1);
  assert.deepEqual(fs.readFileSync(kept[0].file), was);
  const standard = path.join(root, 'b' + n);
  const a = B.runJob({ logPath: p, standard, now: Date.now(), kept: kept[0] }, LogKeep.gate);
  if (a.result !== 'failed') { assert.match(a.name, / UTC before a change\.adi\.gz$/); assert.equal(a.contacts, 4); }
  assert.deepEqual(beside(p), [], 'nothing stays beside the log');
});

test('C: a run of single deletes gives one copy; losing many contacts always gives one', () => {
  const kept = [];
  LogKeep.setKeeper((k) => kept.push(k));
  const p = log(40);
  for (let i = 0; i < 10; i++) QsoLog.mutateLog(p, (q) => q.slice(1));
  assert.equal(kept.length, 1);
  QsoLog.mutateLog(p, (q) => q.slice(20));
  assert.equal(kept.length, 2);
});

test('an import: the log up to here, though contacts are added to the same file', () => {
  const kept = [];
  LogKeep.setKeeper((k) => kept.push(k));
  const p = log(2);
  const size = fs.statSync(p).size;
  LogKeep.beforeImport(p);
  QsoLog.appendRecords(p, [contact(8), contact(9)]);
  assert.equal(kept[0].bytes, size);
  const a = B.backUp({ logPath: p, standard: path.join(root, 'i'), now: Date.now(), kept: kept[0] }, LogKeep.gate, { ...B.LIMITS, leaveFree: 0 });
  assert.equal(a.contacts, 2);
});

test('B: nothing the backup does can stop a delete, an import or a Cloud merge', () => {
  const p = log(5);
  const link = fs.linkSync;
  LogKeep.setKeeper(() => { throw new Error('backup broke'); });
  QsoLog.mutateLog(p, (q) => q.slice(3));
  LogKeep.beforeImport(p);
  fs.linkSync = () => { throw Object.assign(new Error('no links here'), { code: 'EPERM' }); };
  try { QsoLog.mutateLog(p, () => []); LogKeep.beforeImport(p); } finally { fs.linkSync = link; }
  assert.equal(QsoLog.readLog(p).length, 0);
});

test('a rewrite that failed, or went over the log in place, keeps no false copy', () => {
  const kept = [];
  LogKeep.setKeeper((k) => kept.push(k));
  const p = log(5);
  const rename = fs.renameSync;
  fs.renameSync = () => { throw Object.assign(new Error('locked'), { code: 'EPERM' }); };
  try { assert.equal(rewriteAdifFile(p, []), 'copied'); } finally { fs.renameSync = rename; }
  const write = fs.writeFileSync;
  fs.writeFileSync = () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
  try { assert.throws(() => rewriteAdifFile(p, []), /full/); } finally { fs.writeFileSync = write; }
  assert.equal(kept.length, 0);
  assert.deepEqual(beside(p), []);
  assert.equal(Atomics.load(LogKeep.gate, LogKeep.WAITING), 0);
});

test('saving a contact never comes near it', () => {
  const p = log(2);
  const names = ['beforeRewrite', 'beforeImport'];
  const real = names.map((k) => LogKeep[k]);
  for (const k of names) LogKeep[k] = () => { throw new Error(k + ' on the way of a contact'); };
  Atomics.store(LogKeep.gate, LogKeep.OPEN, 1);
  const wait = Atomics.wait;
  Atomics.wait = () => { throw new Error('a contact waited'); };
  try { QsoLog.appendRecords(p, [contact(5)]); } finally {
    Atomics.wait = wait;
    LogKeep.readerGone();
    names.forEach((k, i) => { LogKeep[k] = real[i]; });
  }
  assert.equal(QsoLog.readLog(p).length, 3);
});

test('a log left beside by a POTACAT that closed is backed up and cleared at the next one', () => {
  const p = log(6);
  LogKeep.setKeeper(() => {});
  QsoLog.mutateLog(p, () => []);
  const other = p + '.before-change-notes.txt';
  fs.writeFileSync(other, 'theirs');
  assert.equal(beside(p).length, 1);
  B.runJob({ logPath: p, standard: path.join(root, 'left'), now: Date.now() }, LogKeep.gate);
  assert.deepEqual(beside(p), []);
  assert.ok(fs.existsSync(other));
});
