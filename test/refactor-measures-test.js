#!/usr/bin/env node
'use strict';
// The measures in scripts/refactor-limits.json can only go down: shared
// variables at the top of main.js and renderer/app.js, their longest function,
// what each main/ file is handed, and the tests that read source as text. And no
// file in main/ loads another. This failing on your change: the message says
// what to do. See scripts/refactor-measures.js and docs/refactoring-measures.md.
if (!process.execArgv.includes('--expose-internals')) {
  process.exit(require('child_process').spawnSync(process.execPath, ['--expose-internals', __filename], { stdio: 'inherit' }).status);
}
const assert = require('assert');
const M = require('../scripts/refactor-measures');
const limits = require('../scripts/refactor-limits.json');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}
const L = { topLevelVars: { 'main.js': 100 }, longestFunction: { 'main.js': 500 }, handed: { 'main/a.js': 20 }, textTests: 300, raised: [] };
const now = (o) => ({ topLevelVars: { 'main.js': 100 }, longestFunction: { 'main.js': 500 }, handed: { 'main/a.js': 20 }, textTests: 300, mainLoads: [], ...o });

test('the repo is inside its limits, and no main/ file loads another', () => {
  const real = M.measure();
  assert.ok(real.topLevelVars['main.js'] > 0 && real.topLevelVars['renderer/app.js'] > 0 && real.longestFunction['main.js'] > 100 && real.textTests > 0 && Object.keys(real.handed).length > 20, 'the code was measured');
  assert.strictEqual(M.check(limits, real).join('\n'), '');
});
test('one over the number fails, for every measure, and says what to do', () => {
  assert.deepStrictEqual(M.check(L, now()), []);
  assert.ok(/topLevelVars of main\.js is 101, 1 over its limit of 100.*"raised"/.test(M.check(L, now({ topLevelVars: { 'main.js': 101 } }))[0]));
  assert.ok(/longestFunction of main\.js is 501, 1 over/.test(M.check(L, now({ longestFunction: { 'main.js': 501 } }))[0]));
  assert.ok(/handed of main\/a\.js is 21, 1 over/.test(M.check(L, now({ handed: { 'main/a.js': 21 } }))[0]));
  assert.ok(/textTests is 301, 1 over/.test(M.check(L, now({ textTests: 301 }))[0]));
});
test('a new main/ file may be handed 8 things', () => {
  assert.deepStrictEqual(M.check(L, now({ handed: { 'main/a.js': 20, 'main/new.js': 8 } })), []);
  assert.ok(/handed of main\/new\.js is 9, 1 over its limit of 8 \(a new main\/ file/.test(M.check(L, now({ handed: { 'main/a.js': 20, 'main/new.js': 9 } }))[0]));
});
test('a raise is a listed line with a reason', () => {
  const up = (r) => ({ ...L, raised: [r] });
  assert.deepStrictEqual(M.check(up({ measure: 'textTests', by: 2, why: 'a fix' }), now({ textTests: 302 })), []);
  assert.strictEqual(M.check(up({ measure: 'textTests', by: 2, why: 'a fix' }), now({ textTests: 303 })).length, 1);
  assert.strictEqual(M.check(up({ measure: 'textTests', by: 2, why: ' ' }), now({ textTests: 302 })).length, 1);
  assert.deepStrictEqual(M.check(up({ measure: 'handed', file: 'main/a.js', by: 1, why: 'x' }), now({ handed: { 'main/a.js': 21 } })), []);
  assert.strictEqual(M.check(up({ measure: 'handed', file: 'main/gone.js', by: 1, why: 'x' }), now()).length, 1);
  assert.strictEqual(M.check(up({ measure: 'lines', by: 1, why: 'x' }), now()).length, 1);
});
test('a number well under its limit must come down, and --lower only ever lowers', () => {
  assert.deepStrictEqual(M.check(L, now({ textTests: 300 - M.SLACK.textTests })), [], 'a little under is let be: two pull requests may each lower it');
  assert.ok(/--lower/.test(M.check(L, now({ textTests: 200 }))[0]));
  const R = { ...L, raised: [{ measure: 'textTests', by: 5, why: 'x' }, { measure: 'handed', file: 'main/a.js', by: 3, why: 'y' }] };
  const low = M.lower(R, now({ textTests: 200, handed: { 'main/a.js': 22 }, topLevelVars: { 'main.js': 120 } }));
  assert.deepStrictEqual([low.textTests, low.handed['main/a.js'], low.topLevelVars['main.js']], [200, 20, 100]);
  assert.deepStrictEqual(low.raised, [{ measure: 'handed', file: 'main/a.js', by: 2, why: 'y' }], 'the part of a raise still in use stays, with its reason');
  assert.deepStrictEqual(M.check(low, now({ textTests: 200, handed: { 'main/a.js': 22 } })), []);
  // A file that is gone: the test says so, and --lower takes it out.
  assert.ok(/the file is gone/.test(M.check(L, now({ handed: {} }))[0]));
  assert.deepStrictEqual(M.lower(L, now({ handed: {} })).handed, {});
});
test('no file in main/ loads another file in main/', () => {
  const loads = (src) => M.mainLoads(src, 'main/a.js').length;
  assert.strictEqual(loads("const x = require('../lib/x'); const fs = require('fs'); const p = require('../package.json');"), 0);
  for (const src of ["require('./b')", "require('./b.js')", "require('../main/b')", "require(`./b`)", "require.resolve('./b')", "import('./b.js')", "require('.')", "require(name)", "require('./' + name)"]) assert.strictEqual(loads(src), 1, src);
  assert.ok(/does not load another file in main/.test(M.check(L, now({ mainLoads: ['main/a.js:3 loads ./b'] }))[0]));
});
test('the counting itself', () => {
  assert.strictEqual(M.topLevelVars('let a, b = 1; var c; const d = 2; function f() { let e; } if (a) { let g; } for (let i = 0; i < 1; i++) {}'), 3);
  const src = 'function short() {\n}\napp.whenReady().then(() => {\n  one();\n  function inner() {\n  }\n});\n';
  assert.deepStrictEqual(M.longestFunction(src), { lines: 5, line: 3, name: '' }, 'a callback is a function');
  assert.deepStrictEqual(M.handed('module.exports = function startX({ a, b: c, d = 1 }) {\nlet w, s;\nfunction share(now) { ({ w, s } = now); }\nreturn { share };\n};'), { atStart: 3, shared: 2, total: 5 });
  assert.deepStrictEqual(M.handed('module.exports = function startX(a, b) { return {}; };'), { atStart: 2, shared: 0, total: 2 });
  assert.strictEqual(M.handed('exports.x = 1;'), null);
  const S = '_' + 'src'; // written in two parts, or this file would count itself
  for (const [line, want] of [[`const { readSrc } = require('./${S}');`, true], [`require('../test/${S}')`, true], [`require("./${S}.js")`, true], [`require('./${S}s')`, false], [`// see test/${S}.js`, false]]) assert.strictEqual(M.TEXT_TEST.test(line), want, line);
  assert.ok(!M.TEXT_TEST.test(require('fs').readFileSync(__filename, 'utf8')), 'this file is not a text test');
});

console.log(`\nRefactoring measures: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
