'use strict';
// Rewriting the log (an edit, a delete, a pulled batch) writes <log>.tmp and
// renames it over the log. On Windows the rename fails with EPERM / EBUSY /
// EACCES while another program (OneDrive, antivirus, a log viewer) holds the
// log, though appends still work. The rewrite retries the rename briefly,
// then writes the new content over the log in place; only when that fails
// too does it throw, with the log left as it was. No .tmp is left behind.
// Before the in-place write the log is copied to <log>.bak-rewrite; the copy
// is removed once the write succeeds, and restores the log (and stays on
// disk) if the write fails partway. No backup, no in-place write.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rewriteAdifFile } = require('../lib/adif-writer');

let passed = 0;
let failed = 0;
function t(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok ' + name);
  } catch (err) {
    failed++;
    console.log('  FAIL ' + name + ': ' + err.message);
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adif-rewrite-'));
const realRename = fs.renameSync;
const realWrite = fs.writeFileSync;
const realCopy = fs.copyFileSync;

function freshLog(name) {
  const p = path.join(dir, name);
  realWrite(p, 'ORIGINAL CONTENT', 'utf-8');
  return p;
}

const QSOS = [{ CALL: 'K0TST', QSO_DATE: '20261129', TIME_ON: '1200', BAND: '20m', MODE: 'SSB' }];

function locked(code) {
  const err = new Error(`${code}: operation not permitted, rename`);
  err.code = code;
  return err;
}

try {
  t('a plain rename still works and leaves no .tmp', () => {
    const p = freshLog('plain.adi');
    const how = rewriteAdifFile(p, QSOS);
    assert.strictEqual(how, 'renamed');
    assert.match(fs.readFileSync(p, 'utf-8'), /<CALL:5>K0TST/);
    assert.ok(!fs.existsSync(p + '.tmp'));
  });

  t('a rename refused twice with EPERM succeeds on a retry', () => {
    const p = freshLog('retry.adi');
    let calls = 0;
    fs.renameSync = (a, b) => { calls++; if (calls <= 2) throw locked('EPERM'); return realRename(a, b); };
    try {
      const how = rewriteAdifFile(p, QSOS);
      assert.strictEqual(how, 'renamed-after-retry');
    } finally { fs.renameSync = realRename; }
    assert.strictEqual(calls, 3);
    assert.match(fs.readFileSync(p, 'utf-8'), /<CALL:5>K0TST/);
    assert.ok(!fs.existsSync(p + '.tmp'));
  });

  t('a rename that never succeeds (EBUSY) falls back to writing in place, content correct, under a second', () => {
    const p = freshLog('copy.adi');
    fs.renameSync = () => { throw locked('EBUSY'); };
    const started = Date.now();
    let how;
    try { how = rewriteAdifFile(p, QSOS); } finally { fs.renameSync = realRename; }
    assert.ok(Date.now() - started < 1000, 'retries stay under a second');
    assert.strictEqual(how, 'copied');
    const text = fs.readFileSync(p, 'utf-8');
    assert.match(text, /<CALL:5>K0TST/);
    assert.doesNotMatch(text, /ORIGINAL CONTENT/);
    assert.ok(!fs.existsSync(p + '.tmp'));
  });

  t('when the in-place write fails too, the original error is thrown and the log is intact', () => {
    const p = freshLog('fail.adi');
    fs.renameSync = () => { throw locked('EACCES'); };
    fs.writeFileSync = (file, ...rest) => {
      if (file === p) { const e = new Error('EACCES: open'); e.code = 'EACCES'; throw e; }
      return realWrite(file, ...rest);
    };
    try {
      assert.throws(() => rewriteAdifFile(p, QSOS), (err) => err.code === 'EACCES' && /rename/.test(err.message));
    } finally { fs.renameSync = realRename; fs.writeFileSync = realWrite; }
    assert.strictEqual(fs.readFileSync(p, 'utf-8'), 'ORIGINAL CONTENT');
    assert.ok(!fs.existsSync(p + '.tmp'));
  });

  t('a successful in-place write removes the backup', () => {
    const p = freshLog('bak-ok.adi');
    fs.renameSync = () => { throw locked('EBUSY'); };
    let backupSeen = null;
    fs.writeFileSync = (file, ...rest) => {
      if (file === p) backupSeen = fs.existsSync(p + '.bak-rewrite') ? fs.readFileSync(p + '.bak-rewrite', 'utf-8') : null;
      return realWrite(file, ...rest);
    };
    let how;
    try { how = rewriteAdifFile(p, QSOS); } finally { fs.renameSync = realRename; fs.writeFileSync = realWrite; }
    assert.strictEqual(how, 'copied');
    assert.strictEqual(backupSeen, 'ORIGINAL CONTENT', 'the backup exists while the log is written in place');
    assert.ok(!fs.existsSync(p + '.bak-rewrite'), 'backup removed after success');
    assert.match(fs.readFileSync(p, 'utf-8'), /<CALL:5>K0TST/);
  });

  t('an in-place write that fails partway restores the log, keeps the backup and rethrows', () => {
    const p = freshLog('bak-partial.adi');
    realWrite(p + '.bak-rewrite', 'OLDER BACKUP', 'utf-8');
    fs.renameSync = () => { throw locked('EPERM'); };
    fs.writeFileSync = (file, data, ...rest) => {
      if (file === p) {
        realWrite(file, String(data).slice(0, 10), ...rest); // cut short
        const e = new Error('ENOSPC: no space left on device, write'); e.code = 'ENOSPC'; throw e;
      }
      return realWrite(file, data, ...rest);
    };
    try {
      assert.throws(() => rewriteAdifFile(p, QSOS), (err) => err.code === 'EPERM' && /rename/.test(err.message));
    } finally { fs.renameSync = realRename; fs.writeFileSync = realWrite; }
    assert.strictEqual(fs.readFileSync(p, 'utf-8'), 'ORIGINAL CONTENT', 'log restored from the backup');
    assert.strictEqual(fs.readFileSync(p + '.bak-rewrite', 'utf-8'), 'ORIGINAL CONTENT', 'backup kept (older one overwritten)');
    assert.ok(!fs.existsSync(p + '.tmp'));
    fs.unlinkSync(p + '.bak-rewrite');
  });

  t('when the backup copy fails, the log is not written in place and the rename error is thrown', () => {
    const p = freshLog('bak-fail.adi');
    fs.renameSync = () => { throw locked('EBUSY'); };
    fs.copyFileSync = () => { const e = new Error('ENOSPC: no space left on device, copyfile'); e.code = 'ENOSPC'; throw e; };
    let inPlace = 0;
    fs.writeFileSync = (file, ...rest) => { if (file === p) inPlace++; return realWrite(file, ...rest); };
    try {
      assert.throws(() => rewriteAdifFile(p, QSOS), (err) => err.code === 'EBUSY' && /rename/.test(err.message));
    } finally { fs.renameSync = realRename; fs.writeFileSync = realWrite; fs.copyFileSync = realCopy; }
    assert.strictEqual(inPlace, 0, 'no in-place write without a backup');
    assert.strictEqual(fs.readFileSync(p, 'utf-8'), 'ORIGINAL CONTENT');
    assert.ok(!fs.existsSync(p + '.tmp'));
  });

  t('other rename errors are not retried', () => {
    const p = freshLog('other.adi');
    let calls = 0;
    fs.renameSync = () => { calls++; throw locked('ENOSPC'); };
    try {
      assert.throws(() => rewriteAdifFile(p, QSOS), (err) => err.code === 'ENOSPC');
    } finally { fs.renameSync = realRename; }
    assert.strictEqual(calls, 1);
    assert.strictEqual(fs.readFileSync(p, 'utf-8'), 'ORIGINAL CONTENT');
  });
} finally {
  fs.renameSync = realRename;
  fs.writeFileSync = realWrite;
  fs.copyFileSync = realCopy;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

console.log(`adif-rewrite-retry-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
