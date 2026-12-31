#!/usr/bin/env node
'use strict';
// The two static checks pass on the code as it is: ESLint (eslint.config.js,
// scripts/lint.js) and type checking from comments (jsconfig.json,
// scripts/typecheck.js). Faults that were there when a check was added are
// listed and pass; a new one fails here, and so does something listed that is gone. This failing on your change: the
// output below names the file and line. See docs/static-checks.md.
// Both tools are dev dependencies: "is not installed" means run npm ci.
const assert = require('assert');
const path = require('path');
const { spawn } = require('child_process');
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

// Both tools at once, each in its own process: one after the other took 40 s on a busy PC.
// No ESLint cache: a cached result could pass a file whose list changed.
const spawned = (script) => new Promise((resolve) => {
  const c = spawn(process.execPath, [path.join(ROOT, 'scripts', script)], { cwd: ROOT });
  let out = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
  c.on('close', (status) => resolve({ status, out }));
});
const tools = has('eslint') && has('typescript') ? Promise.all([spawned('lint.js'), spawned('typecheck.js')]) : Promise.resolve([null, null]);

async function toolTests() {
  const [l, t] = await tools;
  test('ESLint finds no new fault, and nothing on its lists is gone (npm run lint)', () => {
    assert.ok(l, INSTALL);
    assert.strictEqual(l.status, 0, `\n${l.out}\n       A function over the limit: move a part of it out. A name that is not declared: declare it or load it.\n       Run it alone with: npm run lint`);
  });
  test('the type check finds no new error, and no listed one is gone (npm run typecheck)', () => {
    assert.ok(t, INSTALL);
    assert.strictEqual(t.status, 0, `\n${t.out}\n       Run it alone with: npm run typecheck`);
    assert.ok(/type check: \d+ error\(s\) in the checked files/.test(t.out), 'tsc ran: ' + t.out);
  });
}

// The rules, run on scratch text with a list of our own.
const body = (n) => 'x();\n'.repeat(n);
function linter() {
  const { Linter } = require('eslint');
  const C = require('../eslint.config.js');
  const run = (listed, file, src) => new Linter({ cwd: ROOT }).verify(src, C.config(listed), { filename: path.join(ROOT, file) });
  return { max: C.MAX_FUNCTION_LINES, run, rules: (file, src, listed = {}) => run(listed, file, src).map((m) => m.ruleId).sort(), said: (file, src, listed = {}) => run(listed, file, src).filter((m) => m.ruleId === 'potacat/max-function-lines').map((m) => m.message) };
}

test('the rules: a long function, an undeclared name and a leaked global are faults', () => {
  assert.ok(has('eslint'), INSTALL);
  const { max, rules } = linter();
  const fn = (lines) => `function long() {\n${body(lines - 2)}}\n`;
  assert.deepStrictEqual(rules('lib/a.js', `function x() {}\n${fn(max)}`), [], 'at the limit');
  assert.deepStrictEqual(rules('lib/a.js', `function x() {}\n${fn(max + 1)}`), ['potacat/max-function-lines']);
  assert.deepStrictEqual(rules('renderer/a.js', `function x() {}\nel.onclick = () => {\n${body(max)}};\nvar el;`), ['potacat/max-function-lines'], 'a callback is a function');
  assert.deepStrictEqual(rules('lib/a.js', 'notDeclared();'), ['no-undef']);
  assert.deepStrictEqual(rules('main.js', 'leaked = 1;'), ['no-implicit-globals', 'no-undef']);
  assert.deepStrictEqual(rules('lib/a.js', "const fs = require('fs'); if (typeof self !== 'undefined') self.A = fs; module.exports = fs; setTimeout(() => process.exit(), 1);"), []);
  assert.deepStrictEqual(rules('preload.js', "const { ipcRenderer } = require('electron'); window.addEventListener('x', () => ipcRenderer.send('a'));"), []);
  assert.deepStrictEqual(rules('renderer/a.js', 'fromAnotherScript(); function aGlobalOnPurpose() {}'), [], 'in a window only function length is checked');
  assert.deepStrictEqual(rules('lib/a-test.js', 'notDeclared();'), [null], 'tests are not linted (ESLint says the file is ignored)');
});

test('the start function of a main/ file is the file; the same shape anywhere else is a function', () => {
  const { max, rules } = linter();
  const start = (inner) => `module.exports = function startX({ x }) {\n${body(max)}${inner}return {};\n};\n`;
  assert.deepStrictEqual(rules('main/a.js', start('')), []);
  assert.deepStrictEqual(rules('main/a.js', start(`function inner() {\n${body(max)}}\n`)), ['potacat/max-function-lines'], 'the functions inside it are measured');
  for (const f of ['lib/a.js', 'renderer/a.js', 'main.js', 'preload.js']) assert.deepStrictEqual(rules(f, start('')), ['potacat/max-function-lines'], f + ': no exemption outside main/');
  // The other whole-file shape: a module wrapper called at once, at the top of a file.
  const umd = (inner) => `(function (root, factory) {\n  if (typeof module === 'object') module.exports = factory(); else root.A = factory();\n})(typeof self !== 'undefined' ? self : this, function () {\n${body(max).replace(/x\(\);/g, 'void 0;')}${inner}return {};\n});\n`;
  assert.deepStrictEqual(rules('lib/a.js', umd('')), []);
  assert.deepStrictEqual(rules('lib/a.js', umd(`function inner() {\n${body(max).replace(/x\(\);/g, 'void 0;')}}\n`)), ['potacat/max-function-lines'], 'the functions inside it are measured');
  assert.deepStrictEqual(rules('lib/a.js', `function outer() {\n(function () {\n${body(max).replace(/x\(\);/g, 'void 0;')}})();\n}\n`), ['potacat/max-function-lines', 'potacat/max-function-lines'], 'not a wrapper when it is inside a function');
});

test('a listed long function may only get shorter, by name; a second one cannot hide behind a count', () => {
  const { max, said } = linter();
  const fn = (name, lines) => `function ${name}() {\n${body(lines - 2)}}\n`;
  const listed = { 'lib/a.js': { one: 200, two: 300 } };
  assert.deepStrictEqual(said('lib/a.js', fn('one', 200) + fn('two', 300), listed), []);
  assert.deepStrictEqual(said('lib/a.js', fn('one', 180) + fn('two', 300), listed), [], 'shorter passes');
  const grew = said('lib/a.js', fn('one', 201) + fn('two', 300), listed);
  assert.ok(grew.length === 1 && /one has 201 lines and is listed with 200/.test(grew[0]), 'a listed function grew by one line: ' + grew);
  // Two fixed and not taken off the list, then a new one: the count per file (2) would have let it pass.
  const swapped = said('lib/a.js', fn('one', 200) + fn('fresh', max + 1), listed);
  assert.ok(swapped.some((m) => /fresh has 151 lines; a function may have 150.*"fresh": 151 under "lib\/a\.js" in scripts\/lint-baseline\.json.*maintainer's yes/.test(m)), String(swapped));
  assert.ok(swapped.some((m) => /two is listed in scripts\/lint-baseline\.json and is no longer over 150 lines.*node scripts\/lint\.js --lower/.test(m)), 'what is listed and gone fails, with the command: ' + swapped);
  assert.strictEqual(swapped.length, 2);
  assert.strictEqual(said('lib/a.js', fn('one', 200) + fn('two', max), listed).length, 1, 'down to the limit counts as gone');
  // Callbacks have names too, and two alike are told apart in file order.
  const cb = `el.on('x', () => {\n${body(max)}});\nel.on('x', () => {\n${body(max + 5)}});\n`;
  assert.deepStrictEqual(said('lib/a.js', 'var el;' + cb, { 'lib/a.js': { "el.on('x') callback": 152, "el.on('x') callback #2": 157 } }), []);
});

test('the lists only go down: --lower, files that are gone, and comments that switch a check off', () => {
  const listed = { longFunctions: { 'lib/a.js': { one: 200, two: 300 }, 'lib/gone.js': { x: 160 } }, switchedOff: { 'lib/a.js': 2, 'lib/b.js': 1 } };
  const now = { longFunctions: { 'lib/a.js': { one: 180, fresh: 400 }, 'lib/new.js': { y: 500 } }, switchedOff: { 'lib/a.js': 3, 'lib/c.js': 1 } };
  assert.deepStrictEqual(lint.lower(listed, now), { longFunctions: { 'lib/a.js': { one: 180 } }, switchedOff: { 'lib/a.js': 2 } }, 'shorter, gone dropped, never up; fresh (400) is longer than two (300) and gets no line');
  // A rename, a move to another file, an unclear pair, and a longer function trying to take a line.
  const fnsNow = (o) => ({ longFunctions: o, switchedOff: {} });
  const notes = { carried: [], unclear: [] };
  const was = { longFunctions: { 'main.js': { connectCat: 800, saveQso: 500, helper: 200, old: 300 } }, switchedOff: {} };
  const moved = lint.lower(was, fnsNow({ 'main.js': { saveQsoRecord: 480 }, 'main/cat.js': { connectCat: 800 }, 'lib/other.js': { unrelated: 160 } }), notes);
  assert.deepStrictEqual(moved.longFunctions, { 'main/cat.js': { connectCat: 800 }, 'main.js': { saveQsoRecord: 480 } }, 'moved by name to main/, renamed in place; helper and old are gone');
  assert.deepStrictEqual(notes.carried, ['main.js: connectCat (800 lines) is now main/cat.js: connectCat (800 lines)', 'main.js: saveQso (500 lines) is now main.js: saveQsoRecord (480 lines)']);
  const unclear = { carried: [], unclear: [] };
  assert.deepStrictEqual(lint.lower({ longFunctions: { 'lib/a.js': { old: 500 } }, switchedOff: {} }, fnsNow({ 'lib/a.js': { x: 200, y: 300 } }), unclear).longFunctions, {}, 'two could be it: nothing carried');
  assert.ok(unclear.unclear.length === 1 && /Add the right one to the list by hand/.test(unclear.unclear[0]));
  assert.deepStrictEqual(lint.lower({ longFunctions: { 'lib/a.js': { old: 500 } }, switchedOff: {} }, fnsNow({ 'lib/a.js': { longer: 501 }, 'lib/b.js': { old: 600 } })).longFunctions, {}, 'a longer function never takes a line, renamed or moved');
  assert.deepStrictEqual(lint.lower({ longFunctions: { 'lib/a.js': { one: 100 } }, switchedOff: {} }, { longFunctions: { 'lib/a.js': { one: 180 } }, switchedOff: {} }).longFunctions['lib/a.js'].one, 100);
  assert.ok(/lib\/gone\.js is listed.*--lower/.test(lint.goneFiles(listed, ['lib/a.js'])[0]) && lint.goneFiles(listed, ['lib/a.js', 'lib/gone.js']).length === 0);
  const sw = lint.checkSwitches(listed.switchedOff, now.switchedOff);
  assert.ok(sw.length === 3 && /lib\/a\.js has 3 comment\(s\).*2 listed\. Fix/.test(sw[0]) && /lib\/b\.js has 0 .*--lower/.test(sw[1]) && /lib\/c\.js has 1 .*0 listed/.test(sw[2]), String(sw));
  assert.deepStrictEqual(lint.checkSwitches({ 'lib/a.js': 2 }, { 'lib/a.js': 2 }), []);
  // What is counted, and in which files.
  const off = ['// eslint-' + 'disable-next-line no-undef', '/* eslint-' + 'disable */', '// @ts-' + 'nocheck', '// @ts-' + 'ignore', '// @ts-' + 'expect-error'];
  assert.deepStrictEqual(off.map((c) => (c.match(lint.SWITCH) || []).length), [1, 1, 1, 1, 1]);
  const linted = (f) => lint.LINTED.test(f) && !lint.NOT_LINTED.test(f);
  assert.deepStrictEqual(['main.js', 'preload-x.js', 'main/a.js', 'main/sub/a.js', 'lib/a.js', 'renderer/app/a.js', 'lib/a-test.js', 'lib/ft8/wasm/a.js', 'lib/ft8_native/a.js', 'scripts/a.js', 'test/a.js', 'eslint.config.js'].map(linted), [true, true, true, true, true, true, false, false, false, false, false, false]);
  const real = lint.switchedOff();
  assert.ok(lint.lintedFiles().length > 500 && Object.values(real).every((n) => n > 0), 'the real files were read');
});

test('the type check: which files count, what is over the list, and --lower', () => {
  assert.deepStrictEqual(['main/a.js', 'main/sub/a.js', 'lib/none.js', 'renderer/app.js', 'node_modules/x/a.js'].map((f) => T.checked(f)), [true, true, false, false, false], 'main/ with its folders; lib/ only by opting in');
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
  assert.deepStrictEqual([less.bad, less.fixed.length], [[], 2], 'fewer than listed is reported apart (the script fails on it until --lower)');
  assert.deepStrictEqual(T.lower({ 'main/a.js': { TS2339: 3, TS9: 1 }, 'main/b.js': { TS1: 1 } }, now), { 'main/a.js': { TS2339: 2 } });
  assert.deepStrictEqual(T.lower({ 'main/a.js': { TS2339: 1 } }, now), { 'main/a.js': { TS2339: 1 } }, '--lower never raises');
});

toolTests().then(() => {
  console.log(`\nStatic checks: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
