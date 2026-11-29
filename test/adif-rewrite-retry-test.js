'use strict';
// Rewriting the log (an edit, a delete, a pulled batch) writes <log>.tmp and
// renames it over the log. On Windows the rename fails with EPERM / EBUSY /
// EACCES while another program (OneDrive, antivirus, a log viewer) holds the
// log, though appends still work. The rewrite retries the rename briefly,
// then writes the new content over the log in place; only when that fails
// too does it throw, with the log left as it was. No .tmp is left behind.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rewriteAdifFile } = require('../lib/adif-writer');

let passed = 0;
function t(name, fn) {
  fn();
  passed++;
  console.log('  ok ' + name);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adif-rewrite-'));
const realRename = fs.renameSync;
const realWrite = fs.writeFileSync;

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
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

console.log(`adif-rewrite-retry-test: ${passed} passed`);
