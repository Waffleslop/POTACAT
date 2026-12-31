#!/usr/bin/env node
'use strict';
// The two static checks pass on the code as it is: ESLint (eslint.config.js,
// scripts/lint.js) and type checking from comments (jsconfig.json,
// scripts/typecheck.js). Faults that were there when a check was added are
// listed and pass; a new one fails here. This failing on your change: the
// output below names the file and line. See docs/static-checks.md.
// Both tools are dev dependencies: "is not installed" means run npm ci.
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const lint = require('../scripts/lint');
const T = require('../scripts/typecheck');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}
const INSTALL = 'ESLint and TypeScript are dev dependencies: run npm ci in this folder';
const has = (name) => { try { require.resolve(name + '/package.json', { paths: [ROOT] }); return true; } catch { return false; } };

test('ESLint finds no new fault (npm run lint)', () => {
  assert.ok(has('eslint'), INSTALL);
  const r = lint.run();
  assert.strictEqual(r.status, 0, `\n${r.stdout}${r.stderr}\n       A function over the limit: move a part of it out. A name that is not declared: declare it or load it.\n       Run it alone with: npm run lint`);
});

test('the type check finds no new error (npm run typecheck)', () => {
  assert.ok(has('typescript'), INSTALL);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'typecheck.js')], { cwd: ROOT, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `\n${r.stdout}${r.stderr}\n       Run it alone with: npm run typecheck`);
  assert.ok(/type check: \d+ error\(s\) in the checked files/.test(r.stdout), 'tsc ran: ' + r.stdout);
});

test('the rules: a long function, an undeclared name and a leaked global are faults; a main/ start function is not', () => {
  assert.ok(has('eslint'), INSTALL);
  const { Linter } = require('eslint');
  const config = require('../eslint.config.js');
  const max = config.MAX_FUNCTION_LINES;
  const rules = (file, src) => new Linter({ cwd: ROOT }).verify(src, config, { filename: path.join(ROOT, file) }).map((m) => m.ruleId).sort();
  const body = (n) => 'x();\n'.repeat(n);
  const fn = (lines) => `function long() {\n${body(lines - 2)}}\n`;
  assert.deepStrictEqual(rules('lib/a.js', `function x() {}\n${fn(max)}`), [], 'at the limit');
  assert.deepStrictEqual(rules('lib/a.js', `function x() {}\n${fn(max + 1)}`), ['potacat/max-function-lines']);
  assert.deepStrictEqual(rules('renderer/a.js', `function x() {}\nel.onclick = () => {\n${body(max)}};\nvar el;`), ['potacat/max-function-lines'], 'a callback is a function');
  // main/x.js is one start function; only the functions inside it are measured.
  const start = (inner) => `module.exports = function startX({ x }) {\n${body(max)}${inner}return {};\n};\n`;
  assert.deepStrictEqual(rules('main/a.js', start('')), []);
  assert.deepStrictEqual(rules('main/a.js', start(`function inner() {\n${body(max)}}\n`)), ['potacat/max-function-lines']);
  assert.deepStrictEqual(rules('lib/a.js', 'notDeclared();'), ['no-undef']);
  assert.deepStrictEqual(rules('main.js', 'leaked = 1;'), ['no-implicit-globals', 'no-undef']);
  assert.deepStrictEqual(rules('lib/a.js', "const fs = require('fs'); if (typeof self !== 'undefined') self.A = fs; module.exports = fs; setTimeout(() => process.exit(), 1);"), []);
  assert.deepStrictEqual(rules('preload.js', "const { ipcRenderer } = require('electron'); window.addEventListener('x', () => ipcRenderer.send('a'));"), []);
  assert.deepStrictEqual(rules('renderer/a.js', 'fromAnotherScript(); function aGlobalOnPurpose() {}'), [], 'in a window only function length is checked');
  assert.deepStrictEqual(rules('lib/a-test.js', 'notDeclared();'), [null], 'tests are not linted (ESLint says the file is ignored)');
});

test('the type check: which files count, what is over the list, and --lower', () => {
  assert.deepStrictEqual(['main/a.js', 'main/sub/a.js', 'lib/none.js', 'renderer/app.js', 'node_modules/x/a.js'].map((f) => T.checked(f)), [true, false, false, false, false]);
  assert.ok(T.OPT_IN.test("'use strict';\n// @ts-check\nconst a = 1;") && !T.OPT_IN.test('const s = "// @ts-check";') && !T.OPT_IN.test('// @ts-checks'));
  const out = "main/a.js(3,5): error TS2339: Property 'x' does not exist on type '{}'.\n  a second line of the same error\nlib\\b.js(1,1): error TS2322: no\nmain/a.js(9,1): error TS2339: again\nerror TS5108: a bad option";
  const errors = T.parse(out);
  assert.deepStrictEqual(errors.map((e) => `${e.file}:${e.line}:${e.code}`), ['main/a.js:3:TS2339', 'lib/b.js:1:TS2322', 'main/a.js:9:TS2339', ':0:TS5108']);
  const now = T.count(errors, (f) => f.startsWith('main/'));
  assert.deepStrictEqual(now, { 'main/a.js': { TS2339: 2 } });
  assert.deepStrictEqual(T.compare({ 'main/a.js': { TS2339: 2 } }, now), { bad: [], fixed: [] });
  assert.deepStrictEqual(T.compare({ 'main/a.js': { TS2339: 1 } }, now).bad, ['main/a.js: 2 TS2339 error(s), 1 listed']);
  assert.deepStrictEqual(T.compare({}, now).bad.length, 1, 'a file that was clean');
  const less = T.compare({ 'main/a.js': { TS2339: 3 }, 'main/b.js': { TS1: 1 } }, now);
  assert.deepStrictEqual([less.bad, less.fixed.length], [[], 2], 'fewer than listed passes, and is said');
  assert.deepStrictEqual(T.lower({ 'main/a.js': { TS2339: 3, TS9: 1 }, 'main/b.js': { TS1: 1 } }, now), { 'main/a.js': { TS2339: 2 } });
  assert.deepStrictEqual(T.lower({ 'main/a.js': { TS2339: 1 } }, now), { 'main/a.js': { TS2339: 1 } }, '--lower never raises');
});

console.log(`\nStatic checks: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
