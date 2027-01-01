#!/usr/bin/env node
'use strict';
// The big source files may not grow past the numbers in
// scripts/file-size-limits.json, and a new file may not be over 1,500 lines.
// This failing on your change: put the new code in lib/ instead of the big
// file. See scripts/file-size.js.
const assert = require('assert');
const S = require('../scripts/file-size');
const limits = require('../scripts/file-size-limits.json');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}
const L = { strict: { 'main.js': 1000 }, other: { 'lib/a.js': 2000 }, raised: [] };
const size = (o) => ({ 'main.js': 1000, 'lib/a.js': 1900, ...o });

test('the repo is inside its limits', () => {
  const real = S.sizes();
  assert.ok(real['main.js'] > 1000 && real['lib/smartsdr.js'] > 0 && real['renderer/vfo-popout.html'] > 0, 'the files are counted');
  assert.deepStrictEqual(S.check(limits, real), []);
});
test('one line over the number fails, in either list', () => {
  assert.deepStrictEqual(S.check(L, size()), []);
  assert.ok(/main\.js has 1001 lines, 1 over/.test(S.check(L, size({ 'main.js': 1001 }))[0]));
  assert.ok(/lib\/a\.js has 2001/.test(S.check(L, size({ 'lib/a.js': 2001 }))[0]));
});
test('a raise is a listed line with a reason', () => {
  const up = (r) => ({ ...L, raised: [r] });
  assert.deepStrictEqual(S.check(up({ file: 'main.js', lines: 5, why: 'a fix' }), size({ 'main.js': 1005 })), []);
  assert.strictEqual(S.check(up({ file: 'main.js', lines: 5, why: 'a fix' }), size({ 'main.js': 1006 })).length, 1);
  assert.strictEqual(S.check(up({ file: 'main.js', lines: 5, why: ' ' }), size({ 'main.js': 1005 })).length, 1);
  assert.strictEqual(S.check(up({ file: 'lib/new.js', lines: 5, why: 'x' }), size()).length, 1);
});
test('a new file over 1,500 lines fails', () => {
  assert.deepStrictEqual(S.check(L, size({ 'main/x.js': 1500 })), []);
  assert.ok(/main\/x\.js has 1501/.test(S.check(L, size({ 'main/x.js': 1501 }))[0]));
});
test('after a move the number must come down, and --lower only ever lowers', () => {
  assert.ok(/--lower/.test(S.check(L, size({ 'main.js': 700 }))[0]));
  const R = { ...L, raised: [{ file: 'main.js', lines: 50, why: 'x' }, { file: 'lib/a.js', lines: 1, why: 'y' }] };
  const low = S.lower(R, size({ 'main.js': 700 }));
  assert.strictEqual(low.strict['main.js'], 700);
  assert.deepStrictEqual(low.raised.map((r) => r.file), ['lib/a.js']);
  assert.deepStrictEqual(S.check(low, size({ 'main.js': 700 })), []);
  assert.strictEqual(S.lower(L, size({ 'main.js': 1200 })).strict['main.js'], 1000);
  // Part of a raise still in use: the number stays, and so does the reason.
  const part = S.lower(R, size({ 'main.js': 1030 }));
  assert.strictEqual(part.strict['main.js'], 1000);
  assert.deepStrictEqual(part.raised[0], { file: 'main.js', lines: 30, why: 'x' });
});

console.log(`\nFile size limits: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
