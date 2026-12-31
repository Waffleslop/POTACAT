#!/usr/bin/env node
'use strict';
// The measures in scripts/refactor-limits.json can only go down: shared
// variables at the top of main.js and renderer/app.js, every function over 300
// lines by name, what each main/ file is handed and what it reaches, and the tests that read source
// as text. And no file in main/ loads another. This failing on your change: the
// message says what to do. See scripts/refactor-measures.js and
// docs/refactoring-measures.md.
if (!process.execArgv.includes('--expose-internals')) {
  process.exit(require('child_process').spawnSync(process.execPath, ['--expose-internals', __filename], { stdio: 'inherit' }).status);
}
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const M = require('../scripts/refactor-measures');
const F = require('../scripts/function-label');
const limits = require('../scripts/refactor-limits.json');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}
const L = { topLevelVars: { 'main.js': 100 }, longFunctions: { 'main.js': { big: 5000, second: 900 } }, handed: { 'main/a.js': 20 }, textTests: 300, raised: [] };
const now = (o) => ({ topLevelVars: { 'main.js': 100 }, longFunctions: { 'main.js': { big: 5000, second: 900 } }, handed: { 'main/a.js': 20 }, textTests: 300, mainLoads: [], ...o });
const fns = (o) => ({ longFunctions: { 'main.js': { big: 5000, second: 900, ...o } } });

test('the repo is inside its limits, and no main/ file loads another', () => {
  const real = M.measure();
  assert.ok(real.topLevelVars['main.js'] > 0 && real.topLevelVars['renderer/app.js'] > 0 && Object.keys(real.longFunctions['main.js']).length > 0 && real.textTests > 0 && Object.keys(real.handed).length > 20 && Object.keys(real.reach).length === Object.keys(real.handed).length, 'the code was measured');
  assert.strictEqual(M.check(limits, real).join('\n'), '');
});
test('one over the number fails, for every measure, and says what to do', () => {
  assert.deepStrictEqual(M.check(L, now()), []);
  assert.ok(/topLevelVars of main\.js is 101, 1 over its limit of 100.*"raised".*maintainer's yes/.test(M.check(L, now({ topLevelVars: { 'main.js': 101 } }))[0]));
  assert.ok(/handed of main\/a\.js is 21, 1 over/.test(M.check(L, now({ handed: { 'main/a.js': 21 } }))[0]));
  assert.ok(/textTests is 301, 1 over/.test(M.check(L, now({ textTests: 301 }))[0]));
});
test('every long function is listed by name: none may grow, not only the longest, and there may be no new one', () => {
  const grown = M.check(L, now(fns({ second: 901 })));
  assert.ok(grown.length === 1 && /longFunctions: second \(main\.js\) is 901, 1 over its limit of 900/.test(grown[0]), 'the second longest grew by a line: ' + grown);
  const fresh = M.check(L, now(fns({ 'ipcMain.handle(\'x\') callback': 301 })));
  assert.ok(fresh.length === 1 && /is 301, 1 over its limit of 300 \(no new function over 300 lines\)/.test(fresh[0]), String(fresh));
  assert.deepStrictEqual(M.check(L, now(fns({ second: 860 }))), [], 'a little shorter is let be');
  assert.ok(/second \(main\.js\) is down to 800.*--lower/.test(M.check(L, now(fns({ second: 800 })))[0]));
  const gone = M.check(L, now({ longFunctions: { 'main.js': { big: 5000 } } }));
  assert.ok(gone.length === 1 && /second \(main\.js\) is listed and is no longer there.*--lower/.test(gone[0]), 'a listed function that is gone must leave the list: ' + gone);
  const up = { ...L, raised: [{ measure: 'longFunctions', file: 'main.js', name: 'second', by: 5, why: 'a fix' }] };
  assert.deepStrictEqual(M.check(up, now(fns({ second: 905 }))), []);
  assert.strictEqual(M.check(up, now(fns({ second: 906 }))).length, 1);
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
  const R = { ...L, raised: [{ measure: 'textTests', by: 5, why: 'x' }, { measure: 'handed', file: 'main/a.js', by: 3, why: 'y' }, { measure: 'handed', file: 'main/new.js', by: 2, why: 'z' }] };
  const today = now({ textTests: 200, handed: { 'main/a.js': 22, 'main/new.js': 10 }, topLevelVars: { 'main.js': 120 }, longFunctions: { 'main.js': { big: 4000, added: 950 } } });
  const low = M.lower(R, today);
  assert.deepStrictEqual([low.textTests, low.handed, low.topLevelVars['main.js'], low.longFunctions], [200, { 'main/a.js': 20 }, 100, { 'main.js': { big: 4000 } }], 'down to today, never up, nothing new added, what is gone dropped');
  assert.deepStrictEqual(low.raised, [{ measure: 'handed', file: 'main/a.js', by: 2, why: 'y' }, { measure: 'handed', file: 'main/new.js', by: 2, why: 'z' }], 'the part of a raise still in use stays, with its reason');
  assert.deepStrictEqual(M.check(low, today).map((x) => x.split(' is ')[0]), ['topLevelVars of main.js', 'longFunctions: added (main.js)'], 'what is over today still fails after --lower');
  assert.ok(/the file is gone/.test(M.check(L, now({ handed: {} }))[0]));
  assert.deepStrictEqual(M.lower(L, now({ handed: {} })).handed, {});
});
test('--lower carries a line over to a renamed or moved function, and never to a longer one', () => {
  const carry = (listed, today) => { const c = F.carryOver(listed, today); return [c.listed, c.carried.length, c.unclear.length]; };
  // A rename in the same file, shorter or the same length.
  assert.deepStrictEqual(carry({ 'a.js': { old: 500, keep: 400 } }, { 'a.js': { renamed: 480, keep: 400 } }), [{ 'a.js': { old: 500, keep: 400, renamed: 480 } }, 1, 0]);
  // A move to another file under the same name (main.js to a main/ or lib/ file).
  assert.deepStrictEqual(carry({ 'main.js': { connectCat: 800 } }, { 'main.js': {}, 'main/cat.js': { connectCat: 800 } })[0]['main/cat.js'], { connectCat: 800 });
  assert.strictEqual(F.carryOver({ 'main.js': { connectCat: 800 } }, { 'lib/cat.js': { connectCat: 790 } }).carried[0], 'main.js: connectCat (800 lines) is now lib/cat.js: connectCat (790 lines)');
  // Two that could be it: nothing is carried, and it says which hand edit is needed.
  const two = F.carryOver({ 'a.js': { old: 500 } }, { 'a.js': { one: 300, other: 400 } });
  assert.deepStrictEqual([two.listed, two.carried], [{ 'a.js': { old: 500 } }, []]);
  assert.ok(/a\.js: old \(500 lines\) is gone and 2 functions without a line could be it \(a\.js: one, 300; a\.js: other, 400\)\. Add the right one to the list by hand/.test(two.unclear[0]), two.unclear[0]);
  // ...unless one of them has the old name.
  assert.deepStrictEqual(carry({ 'a.js': { old: 500 } }, { 'a.js': { other: 400 }, 'b.js': { old: 450 } })[0]['b.js'], { old: 450 });
  // Smuggling: a longer function never takes a line, by rename or by move.
  assert.deepStrictEqual(carry({ 'a.js': { old: 500 } }, { 'a.js': { bigger: 501 } }), [{ 'a.js': { old: 500 } }, 0, 0]);
  assert.deepStrictEqual(carry({ 'a.js': { old: 500 } }, { 'b.js': { old: 501 } }), [{ 'a.js': { old: 500 } }, 0, 0]);
  // A line is used once: one deleted function cannot cover two new ones.
  assert.strictEqual(carry({ 'a.js': { old: 500, old2: 300 } }, { 'a.js': { new1: 200 } })[1], 1);
  // Nothing gone, nothing carried: a new function beside the listed ones stays new.
  assert.deepStrictEqual(carry({ 'a.js': { keep: 400 } }, { 'a.js': { keep: 400, fresh: 350 } }), [{ 'a.js': { keep: 400 } }, 0, 0]);
  // Two listed functions share a name. One is gone and the other is over the line its name has: the first
  // deleted and the second now first, or the first grown and the second deleted. No line is written higher.
  const twins = { 'a.js': { reg: 500, 'reg #2': 700 } };
  const grew = F.carryOver(twins, { 'a.js': { reg: 600 } });
  assert.deepStrictEqual([grew.listed, grew.carried], [twins, []], 'reg stays 500');
  assert.ok(/a\.js: reg #2 \(700 lines\) is gone and reg has 600 lines, listed with 500\. If the function listed with 500 is the one that was deleted, set "reg": 600 by hand; if reg grew, shorten it/.test(grew.unclear[0]), grew.unclear[0]);
  const lowered = M.lower({ ...L, longFunctions: twins }, now({ longFunctions: { 'a.js': { reg: 600 } } }));
  assert.deepStrictEqual(lowered.longFunctions, { 'a.js': { reg: 500 } }, '--lower writes no number above the one that name had');
  assert.strictEqual(M.check(lowered, now({ longFunctions: { 'a.js': { reg: 600 } } })).length, 1, 'and reg at 600 still fails');
  // The second shorter than the first's line: nothing to decide, the name keeps its lower line.
  assert.deepStrictEqual(M.lower({ ...L, longFunctions: twins }, now({ longFunctions: { 'a.js': { reg: 450 } } })).longFunctions, { 'a.js': { reg: 450 } });
  // No command raises a number: for every case above, each line after --lower is at most what that scope and name had, or new.
  for (const [was, is] of [[twins, { 'a.js': { reg: 600 } }], [twins, { 'a.js': { reg: 700 } }], [{ 'a.js': { old: 500 } }, { 'a.js': { renamed: 480 } }], [{ 'a.js': { x: 400, y: 300 } }, { 'a.js': { x: 900, z: 300 } }]]) {
    const after = F.carryOver(was, is).listed;
    for (const sc of Object.keys(after)) for (const [n, v] of Object.entries(after[sc])) assert.ok((was[sc] || {})[n] == null ? v <= Math.max(...Object.values(was).flatMap((o) => Object.values(o))) : v <= was[sc][n], `${sc} ${n} ${v}`);
  }

  // Through --lower, end to end: the whole list never holds a larger number than before.
  const notes = { carried: [], unclear: [] };
  const before = { ...L, longFunctions: { 'main.js': { big: 5000, second: 900, third: 700 } } };
  const today = now({ longFunctions: { 'main.js': { big: 5000, secondRenamed: 850, smuggled: 950, 'third': 650 } } });
  const low = M.lower(before, today, notes);
  assert.deepStrictEqual(low.longFunctions, { 'main.js': { big: 5000, third: 650, secondRenamed: 850 } });
  assert.deepStrictEqual(notes.carried, ['main.js: second (900 lines) is now main.js: secondRenamed (850 lines)']);
  const left = M.check(low, today);
  assert.ok(left.length === 1 && /smuggled \(main\.js\) is 950, 650 over its limit of 300/.test(left[0]), 'the longer new function still fails: ' + left);
});
test('--baseline makes the first numbers file and refuses when there is one', () => {
  const script = path.join(__dirname, '..', 'scripts', 'refactor-measures.js');
  const before = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'refactor-limits.json'), 'utf8');
  const r = spawnSync(process.execPath, [script, '--baseline'], { encoding: 'utf8' });
  assert.ok(r.status === 2 && /is there already/.test(r.stdout), r.stdout + r.stderr);
  assert.strictEqual(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'refactor-limits.json'), 'utf8'), before, 'the file is untouched');
});
test('no file in main/ loads another file in main/', () => {
  const loads = (src) => M.mainLoads(src, 'main/a.js').length;
  assert.strictEqual(loads("const x = require('../lib/x'); const fs = require('fs'); const p = require('../package.json');"), 0);
  for (const src of ["require('./b')", "require('./b.js')", "require('../main/b')", "require(`./b`)", "require.resolve('./b')", "import('./b.js')", "require('.')", "require(name)", "require('./' + name)"]) assert.strictEqual(loads(src), 1, src);
  assert.ok(/does not load another file in main/.test(M.check(L, now({ mainLoads: ['main/a.js:3 loads ./b'] }))[0]));
});
test('counting names: every name in a pattern is one', () => {
  assert.strictEqual(M.topLevelVars('let a, b = 1; var c; const d = 2; function f() { let e; } if (a) { let g; } for (let i = 0; i < 1; i++) {}'), 3);
  assert.strictEqual(M.topLevelVars('let { a, b: { c, d }, ...e } = x; var [f, , g = 1] = y;'), 6);
});
test('counting what a file is handed: one object, or a nested pattern, hides nothing', () => {
  const h = (params, body = '') => M.handed(`module.exports = function startX(${params}) {\n${body}\nreturn {};\n};`);
  assert.deepStrictEqual(h('{ a, b: c, d = 1 }', 'let w, s;\nfunction share(now) { ({ w, s } = now); }'), { atStart: 3, shared: 2, total: 5, rest: false });
  assert.strictEqual(h('a, b').atStart, 2);
  assert.strictEqual(h('{ a, radio: { freq, mode, ptt }, ...rest }').atStart, 5, 'nested names are each one');
  assert.strictEqual(h('deps', "deps.a(); deps.b = 1; deps['c']; deps.a(); const { d, e: f } = deps; function g() { return deps.h; }").atStart, 6, 'one object handed whole counts by the properties used');
  assert.strictEqual(h('deps = {}', 'run(deps);').atStart, 1, 'passed on whole: at least one');
  assert.strictEqual(h('deps', 'const d = deps; const e = d; d.a(); e.b(); deps.a();').atStart, 2, 'another name for the same object');
  assert.strictEqual(h('{ fs, path, SpotHides, log }', 'fs.readFileSync(path.join(a, b)); fs.existsSync(a); SpotHides.prune(); SpotHides.normalize(); log(1);').atStart, 4, 'a named entry is one, whatever is used of it');
  assert.strictEqual(h('deps', "deps.store.get('a'); deps.store.get('b');").atStart, 1, 'an owner with one way in is one thing');
  // The way round that: main.js building a holder on the spot, `{ ctx: { a, b, c } }`. The start call may not have that shape.
  const { staleHandovers } = require('../scripts/js-names');
  assert.strictEqual(staleHandovers("const a = 1, b = 2; const x = require('./main/x')({ ctx: { a, b } });").length, 1, 'refused by test/main-process-names-test.js');
  assert.strictEqual(staleHandovers("const a = 1; const x = require('./main/x')({ a });").length, 0);
  assert.strictEqual(h('{ a, ...others }', 'others.b();').rest, true);
  assert.strictEqual(h('a, ...more').rest, true);
  assert.strictEqual(h('{ a }', 'let w;\nfunction share({ w: x, ...more }) { w = x; }').rest, true);
  assert.strictEqual(h('{ a, b }').rest, false);
  assert.ok(/main\/a\.js: its start function or share\(\) takes a rest/.test(M.check(L, now({ handedRest: ['main/a.js'] }))[0]), 'a rest parameter fails, with what to do');
  assert.strictEqual(h('{ a }', 'let w;\nfunction share(now) { w = now.w; other(now.x, now.y); }').shared, 3);
  assert.strictEqual(M.handed('exports.x = 1;'), null);
});
test('reach: an object from another main/ file counts by what is used from it', () => {
  const two = "module.exports = function startTwo({ x }) { return { a, b, c, d, e }; };";
  const r = (mainSrc, body, params = '{ two, log }') => M.reach(`module.exports = function startOne(${params}) {\n${body}\nreturn {};\n};`, './main/one', mainSrc, (f) => { assert.strictEqual(f, './main/two'); return two; });
  const main = (args = 'two, log', more = '') => `const two = require('./main/two')({ x });\n${more}\nconst one = require('./main/one')({ ${args} });`;
  assert.deepStrictEqual(r(main(), 'const { a, b: q } = two; q(); log(a);'), { total: 3, of: { two: 2 } });
  assert.strictEqual(r(main(), "two.a(); two.a(); two['b'](); function f() { return two.c; }").total, 4);
  assert.strictEqual(r(main(), 'const t = two; const u = t; u.a(); two.b(); let v; v = two; v.c();').total, 4, 'another name for it');
  assert.strictEqual(r(main(), 'log(1);').total, 2, 'not used: still handed');
  assert.strictEqual(r(main(), 'if (two && two.a) two.a();').total, 2, 'asking whether it is there takes nothing');
  assert.strictEqual(r(main(), 'function f(two) { two.a(); two.b(); }').total, 3, 'the same word for something else is counted too: never too few');
  for (const all of ['log(two);', 'const o = { ...two };', 'two[log]();', 'const { a, ...others } = two;', 'const o = { two };', 'return two;']) assert.deepStrictEqual(r(main(), all).of, { two: 5 }, all + ' may use all that the other file gives');
  // The ways round it: a new name for the object in main.js, a function that gives it, share().
  assert.strictEqual(r(main('two: other, log', 'const other = two;'), 'two.a(); two.b();').total, 3);
  for (const g of ['() => two', '() => { return two; }', 'function () { return two; }']) {
    assert.strictEqual(r(main(`getTwo: ${g}, log`), 'getTwo().a(); const t = getTwo(); t.b(); const { c } = getTwo(); const g = getTwo; g().d();', '{ getTwo, log }').total, 5, g);
  }
  assert.strictEqual(r(main('getTwo: () => two, log'), 'log(getTwo);', '{ getTwo, log }').total, 6);
  assert.strictEqual(r(main('log') + '\nfunction shareWithMain() { one.share({ two }); }', 'let two;\nfunction share(now) { ({ two } = now); }\ntwo.a(); two.b(); two.c();', '{ log }').total, 4);
  // Taken by one parameter, and `|| null` or a condition on the way, in main.js or in the file.
  for (const body of ['deps.two.a(); deps.two.b(); deps.log(1);', "const { two, log } = deps; two.a(); two['b'](); log(1);", 'const d = deps; const t = d.two || {}; t.a(); t.b(); d.log(1);', 'const { a, b } = deps.two; deps.log(1);']) assert.deepStrictEqual(r(main(), body, 'deps'), { total: 3, of: { two: 2 } }, body);
  assert.strictEqual(r(main(), 'deps.log(1);', 'deps').total, 1, 'a holder it does not open');
  assert.deepStrictEqual(r(main(), 'run(deps);', 'deps').of, { two: 5 });
  assert.strictEqual(r(main('getTwo: () => two, log'), 'deps.getTwo().a(); const t = deps.getTwo(); t.b(); deps.log(1);', 'deps').total, 3);
  for (const share of ['function share(now) { two = now.two; }', 'function share(now) { const n = now; two = n.two || null; }', 'function share({ two: t }) { two = t; }']) {
    assert.strictEqual(r(main('log') + '\nfunction shareWithMain() { one.share({ two }); }', `let two;\n${share}\ntwo.a(); two.b(); two.c();`, '{ log }').total, 4, share);
  }
  for (const g of ['() => two || null', '() => (on ? two : null)', '() => { if (!on) return null; return two; }', '() => { if (on) { return two; } return null; }']) assert.strictEqual(r(main(`getTwo: ${g}, log`), 'getTwo().a(); getTwo().b();', '{ getTwo, log }').total, 3, g);
  assert.strictEqual(r(main('two: on ? two : null, log'), 'two.a(); two.b();').total, 3);
  assert.strictEqual(r(main('two: other, log', 'const other = two || null;'), 'two.a(); two.b();').total, 3);
  assert.strictEqual(r(main('getTwo: () => two, log'), 'const g = getTwo || null; g().a(); (g() || {}).b(); const c = on ? g() : null; c.c();', '{ getTwo, log }').total, 4);
  assert.strictEqual(r(main(), 'const x = two ? 1 : 2; if (!two) log(1); const y = two && two.a();').total, 2, 'asking takes nothing');
  // One function of it, something from lib/ and an owner count one, whatever is used of them.
  assert.strictEqual(r(main('a, log', 'const { a } = two;'), 'a.b(); a.c();', '{ a, log }').total, 2);
  assert.strictEqual(r(main('windows, fs, log', "const windows = require('./lib/owned-value').ownedValues(['m']), fs = require('fs');"), "windows.get('m'); windows.watch('m', log); windows.set('m', 1); fs.a(); fs.b();", '{ windows, fs, log }').total, 3);
  assert.strictEqual(r(main(), 'two.a();', '{ two: { a, b }, log }').total, 3, 'taken apart where it comes in: counted name by name already');
});
test('reach is held like the others: today\'s value, 8 for a new file, and it may only go down', () => {
  const R = { ...L, reach: { 'main/a.js': 21 } };
  assert.deepStrictEqual(M.check(R, now({ reach: { 'main/a.js': 21, 'main/new.js': 8 } })), []);
  assert.ok(/reach of main\/a\.js is 22, 1 over its limit of 21/.test(M.check(R, now({ reach: { 'main/a.js': 22 } }))[0]));
  assert.ok(/reach of main\/new\.js is 9, 1 over its limit of 8 \(a new main\/ file may reach 8/.test(M.check(R, now({ reach: { 'main/a.js': 21, 'main/new.js': 9 } }))[0]));
  assert.ok(/reach of main\/a\.js is down to 12.*--lower/.test(M.check(R, now({ reach: { 'main/a.js': 12 } }))[0]));
  assert.deepStrictEqual(M.lower(R, now({ reach: { 'main/a.js': 12, 'main/new.js': 3 } })).reach, { 'main/a.js': 12 });
  assert.deepStrictEqual(M.lower(R, now({ reach: { 'main/a.js': 30 } })).reach, { 'main/a.js': 21 });
});
test('long functions: a callback has a name a person can find, and a main/ start function is the file', () => {
  const body = (n) => 'x();\n'.repeat(n);
  const src = `function named() {\n${body(4)}}\napp.whenReady().then(() => {\n${body(4)}});\nipcMain.handle('save', async () => {\n${body(4)}});\nconst v = () => {\n${body(4)}};\na.b.c = function () {\n${body(4)}};\nconst o = { key() {\n${body(4)}} };\nel.on('x', () => {\n${body(4)}});\nel.on('x', () => {\n${body(4)}});\nfunction small() {\n}\n`;
  assert.deepStrictEqual(M.longFunctions(src, 'main.js', 5).map((x) => `${x.label}=${x.lines}`), ['named=6', 'app.whenReady().then() callback=6', "ipcMain.handle('save') callback=6", 'v=6', 'a.b.c=6', 'key=6', "el.on('x') callback=6", "el.on('x') callback #2=6"]);
  const start = `module.exports = function startX({ a }) {\n${body(6)}function inner() {\n${body(6)}}\n};\n`;
  assert.deepStrictEqual(M.longFunctions(start, 'main/x.js', 5).map((x) => x.label), ['inner']);
  assert.deepStrictEqual(M.longFunctions(start, 'lib/x.js', 5).map((x) => x.label), ['startX', 'inner'], 'only in main/');
  const wrapper = `(function (root, factory) {\n${body(4)}})(this, function () {\n${body(4)}});\n(() => {\n${body(4)}})();\n`;
  assert.deepStrictEqual(M.longFunctions(wrapper, 'lib/x.js', 5).map((x) => x.label), ['(called at once)', '(called at once) callback', '(called at once) #2'], 'a module wrapper has a short name');
  assert.deepStrictEqual(F.unique(['a', 'b', 'a', 'a']), ['a', 'b', 'a #2', 'a #3']);
});
test('which tests read source as text', () => {
  const S = '_' + 'src'; // written in two parts, or this file would count itself
  for (const [line, want] of [[`const { readSrc } = require('./${S}');`, true], [`require('../test/${S}')`, true], [`require("./${S}.js")`, true], [`require('./${S}s')`, false], [`// see test/${S}.js`, false]]) assert.strictEqual(M.TEXT_TEST.test(line), want, line);
  assert.ok(!M.TEXT_TEST.test(fs.readFileSync(__filename, 'utf8')), 'this file is not a text test');
});

console.log(`\nRefactoring measures: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
