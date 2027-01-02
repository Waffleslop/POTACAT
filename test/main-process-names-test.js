#!/usr/bin/env node
'use strict';
// main.js is being split into main/*.js. A moved function that uses something
// left behind (or main.js calling something that left) parses, passes every
// text test, and throws only when an operator presses the button. This finds
// it: every name used in the main process is declared, or a known global.
if (!process.execArgv.includes('--expose-internals')) {
  process.exit(require('child_process').spawnSync(process.execPath, ['--expose-internals', __filename], { stdio: 'inherit' }).status);
}
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { readFileOnly, readMainProcess } = require('./_src');
const { parse, undeclared, staleHandovers, staleReturns, starts, unshared, ownerFaults, busyWatchers, edges, interfaceGaps, earlyHandovers, handedModules } = require('../scripts/js-names');
const ROOT = path.join(__dirname, '..');

const GLOBALS = new Set([...Object.getOwnPropertyNames(globalThis).filter((n) => !require('module').builtinModules.includes(n) || n === 'console' || n === 'process'), 'require', 'module', 'exports', 'undefined']);
// In main/ these two mean main/, not the app's folder: a preload path built from
// them opens a dead window. main.js hands over the path instead.
const MAIN_ONLY = new Set([...GLOBALS, '__dirname', '__filename']);
// Used in main.js outside the block that declares them, inside a try or a catch
// that hides the error. Found by this test on 2026-12-30; each is a fault to fix
// on its own, not in a move. Take a name out when it is fixed.
const KNOWN = { 'main.js': [] };

// A main/ file loads its own lib/ and Node modules. These older ones are still handed
// some by main.js: take a name out when its file loads its own; none is added.
const STILL_HANDED = ['js8-send',
  'logbook-uploads', 'qrz', 'rotor',
  'winlink-catalog'];

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}
const names = (src) => [...undeclared(src).keys()].sort().join();

const dir = path.join(ROOT, 'main');
const files = ['main.js', ...(fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => 'main/' + f) : [])];
for (const f of files) {
  test(`${f}: every name it uses is declared`, () => {
    const u = undeclared(readFileOnly(path.join(ROOT, f)), f === 'main.js' ? MAIN_ONLY : GLOBALS);
    assert.deepStrictEqual([...u.keys()].sort(), KNOWN[f] || [], [...u].map(([n, l]) => `${n} (${f}:${l})`).join(', '));
  });
}
test('nothing main.js assigns again is handed to a main/ file by value', () => {
  assert.deepStrictEqual(staleHandovers(readFileOnly(path.join(ROOT, 'main.js'))), []);
});
test('no main/ file assigns what it was handed, or returns a changing value', () => {
  for (const f of files.slice(1)) assert.deepStrictEqual(staleReturns(readFileOnly(path.join(ROOT, f))), [], f);
});
test('main.js tells the owner each new value of a variable that has one', () => {
  assert.deepStrictEqual(unshared(readFileOnly(path.join(ROOT, 'main.js'))), []);
  const src = (after, first = 'null') => `const windows = ownedValues(['w']); let w = ${first};\nfunction o() { w = 1; ${after} }\nfunction c() { w = null; windows.set('w', w); }`;
  assert.deepStrictEqual(unshared(src("windows.set('w', w);")), []);
  assert.deepStrictEqual(unshared(src('')), ['w (line 2)']);
  assert.deepStrictEqual(unshared(src("w.x(); windows.set('w', w);")), ['w (line 2)']);
  assert.deepStrictEqual(unshared(src('other.set(w);')), ['w (line 2)']);
  assert.deepStrictEqual(unshared(src("windows.set('v', w);")).length, 2, 'two names for one variable: each assignment misses one');
  for (const other of ['null', '{ ...w }', 'new W()']) assert.strictEqual(unshared(src(`windows.set('w', w); windows.set('w', ${other});`)).length, 1, other);
  assert.strictEqual(unshared(src("windows.set('w', w);") + "\nfunction p(x) { windows.set('w', x); }").length, 1, 'a parameter');
  for (const other of ['const x = { ...w };', 'let w = null;']) assert.ok(unshared(src("windows.set('w', w);") + `\nfunction p() { ${other} windows.set('w', ${other.split(' ')[1]}); }`).some((f) => /another variable/.test(f)), 'a local: ' + other);
  // The value it starts with. An owner starts with null.
  assert.deepStrictEqual(unshared(src("windows.set('w', w);", '[1]')), ['w (line 1)']);
  assert.deepStrictEqual(unshared(src("windows.set('w', w);", '[1]').replace('= [1];', "= [1]; windows.set('w', w);")), []);
});
test('the old way of telling the main/ files by hand does not come back', () => {
  for (const f of files) assert.doesNotMatch(readFileOnly(path.join(ROOT, f)), /\bshareWithMain\b|\bfunction share\(/, `${f}: give the value an owner (lib/owned-value.js)`);
});
test('an owned value reaches its readers: one file sets it, main.js sees it, and a copy is written only by its watcher', () => {
  const sources = Object.fromEntries(files.map((f) => [f, readFileOnly(path.join(ROOT, f))]));
  assert.deepStrictEqual(ownerFaults(sources), []);
  const main = (more = '') => `const windows = require('./lib/owned-value').ownedValues(['map', 'win']);\nlet mapWin = null, win = null;\nfunction open() { windows.set('win', win); }\n${more}\n`;
  const file = (set = "windows.set('map', w);", more = '') => `module.exports = function startX({ windows }) { let w = null, win = null; windows.watch('win', (x) => { win = x; }); function o() { w = 1; ${set} } ${more} return { };\n};`;
  const watch = "windows.watch('map', (w) => { mapWin = w; });";
  const faults = (m, f) => ownerFaults({ 'main.js': m, 'main/x.js': f });
  assert.deepStrictEqual(faults(main(watch), file()), []);
  assert.deepStrictEqual(faults(main("windows.get('map');"), file()), []);
  assert.deepStrictEqual(faults(main(watch), file('')), ['map: no file sets it']);
  assert.deepStrictEqual(faults(main(), file()), ['map: main.js neither watches it nor asks for it']);
  assert.deepStrictEqual(faults(main("windows.watch('map', () => { go(); });"), file()), ['map: main.js neither watches it nor asks for it']);
  assert.match(faults(main(watch + ' function q() { mapWin = null; }'), file()).join(), /^main\.js line 4: mapWin is a copy/);
  assert.match(faults(main(watch), file(undefined, 'function q() { win = null; }')).join(), /^main\/x\.js line 1: win is a copy/);
  assert.deepStrictEqual(faults(main(watch + ' function q(mapWin) { mapWin = 2; }'), file()), [], 'another mapWin');
  assert.deepStrictEqual(faults(main(watch + " function q() { windows.set('map', 2); }"), file()), ['map: set by main.js and main/x.js']);
  // An owner of one value.
  const one = (set = 'dbOwner.set(db);') => `const dbOwner = require('./lib/owned-value').ownedValue();\nlet db = null;\nfunction load() { ${set} }\n`;
  const reader = (more = '') => `module.exports = function startX({ dbOwner }) { let db = null; dbOwner.watch((d) => { db = d; }); ${more} return { };\n};`;
  assert.deepStrictEqual(faults(one(), reader()), []);
  assert.deepStrictEqual(faults(one(''), reader()), ['dbOwner: no file sets it']);
  assert.match(faults(one(), reader('function q() { db = null; }')).join(), /^main\/x\.js line 1: db is a copy/);
  assert.deepStrictEqual(faults(one(), reader('function q() { dbOwner.set(2); }')), ['dbOwner: set by main.js and main/x.js']);
});
test('a variable with an owner is given to it right after each assignment; a main/ file that watches only keeps its copy', () => {
  for (const f of files) assert.deepStrictEqual(unshared(readFileOnly(path.join(ROOT, f))), [], f);
  for (const f of files.slice(1)) assert.deepStrictEqual(busyWatchers(readFileOnly(path.join(ROOT, f))), [], f);
  const file = (body) => unshared(`module.exports = function startX({ windows }) { let w = null; ${body} return { };\n};`);
  assert.deepStrictEqual(file("function o() { w = 1; windows.set('w', w); w.on('closed', () => { w = null; windows.set('w', w); }); }"), []);
  assert.strictEqual(file("function o() { w = 1; windows.set('w', w); w.on('closed', () => { w = null; }); }").length, 1);
  assert.strictEqual(file("function o() { w = 1; w.show(); windows.set('w', w); }").length, 1);
  assert.strictEqual(file("function o() { w = 1; windows.set('w', w); } function p(w) { w = 2; }").length, 0, 'another w');
  assert.strictEqual(busyWatchers("windows.watch('w', (x) => { w = x; });").length, 0);
  for (const f of ["(x) => { w = x; go(); }", '(x) => { go(x); }', '(x) => { w = y; }', 'go', '(x) => { w.a = x; }']) assert.strictEqual(busyWatchers(`windows.watch('w', ${f});`).length, 1, f);
});
test('main.js starts a main/ file only after everything it hands over is declared', () => {
  assert.deepStrictEqual(earlyHandovers(readFileOnly(path.join(ROOT, 'main.js'))), []);
  const early = (m) => earlyHandovers(m).length;
  assert.strictEqual(early("const x = require('./main/x')({ a, b: c.d }); const a = 1; let c = {};"), 2);
  assert.strictEqual(early("const x = require('./main/x')({ a: () => a, f, g: { } }); const a = 1; function f() {}"), 0);
  assert.strictEqual(early("const a = 1; const x = require('./main/x')({ a });"), 0);
});
test('main.js hands over every name a main/ file asks for, and takes back only what it returns', () => {
  const main = readFileOnly(path.join(ROOT, 'main.js'));
  for (const f of files.slice(1)) assert.deepStrictEqual(interfaceGaps(main, './' + f.replace(/\.js$/, ''), readFileOnly(path.join(ROOT, f))), [], f);
  const mod = 'module.exports = function startX({ a, b, c = 1 }) { return { go }; };';
  const gaps = (m) => interfaceGaps(m, './main/x', mod).length;
  assert.strictEqual(gaps("const x = require('./main/x')({ a, b: () => b }); const { go } = x;"), 0);
  assert.strictEqual(gaps("const x = require('./main/x')({ a }); const { go } = x;"), 1);
  assert.strictEqual(gaps("const x = require('./main/x')({ a, b }); const { go, stop } = x;"), 1);
  assert.strictEqual(gaps("const { go, stop } = require('./main/x')({ a, b });"), 1);
});
test('main.js hands no lib/ or Node module to a main/ file, but for the older ones listed', () => {
  const got = handedModules(readFileOnly(path.join(ROOT, 'main.js'))).map((h) => ({ ...h, file: h.file.replace('./main/', '') }));
  assert.deepStrictEqual(got.filter((h) => !STILL_HANDED.includes(h.file)), []);
  assert.deepStrictEqual(STILL_HANDED.filter((n) => !got.some((h) => h.file === n)), [], 'loads its own now: take it off the list');
  const handed = (decl, args) => handedModules(`${decl}; const x = require('./main/x')({ ${args} });`).map((h) => h.name).join();
  assert.strictEqual(handed("const A = require('./lib/a'), fs = require('fs'), net = require('node:net')", 'A, fs, net'), 'A,fs,net');
  assert.strictEqual(handed("const { b: c, d } = require('./lib/b'), e = require('./lib/e').E", 'c, d, was: e'), 'c,d,was');
  assert.strictEqual(handed('', "f: require('./lib/f')"), 'f');
  assert.strictEqual(handed("const { app } = require('electron'), g = new (require('./lib/g').G)(); function h() {}", 'app, g, h, i: () => g'), '');
});
test('main.js gives main/ files a dial that can only be read', () => {
  const line = readFileOnly(path.join(ROOT, 'main.js')).match(/^const dialView = .*$/m);
  assert.ok(line, 'dialView is made in main.js');
  const [view, tune] = new Function(`let _currentFreqHz = 7074000, _currentMode = 'FT8'; ${line[0].replace(/\/\/.*$/, '')} return [dialView, (f, m) => { _currentFreqHz = f; _currentMode = m; }];`)();
  assert.deepStrictEqual(Object.keys(view), ['hz', 'mode']);
  assert.deepStrictEqual([view.hz(1), view.mode('USB'), view.hz()], [7074000, 'FT8', 7074000]);
  assert.throws(() => { view.hz = () => 1; }, TypeError);
  tune(14200000, 'USB');
  assert.deepStrictEqual([view.hz(), view.mode()], [14200000, 'USB']);
});
test('every file the main process requires by path is there', () => {
  for (const f of files) {
    const from = path.dirname(path.join(ROOT, f));
    const text = readFileOnly(path.join(ROOT, f)).split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
    for (const [, p] of text.matchAll(/\brequire\(['"](\.[^'"]*)['"]\)/g)) if (p !== './local-build.json') /* a local build's own, optional */ assert.doesNotThrow(() => require.resolve(path.join(from, p)), `${f}: ${p}`);
  }
});
test('every main/ file is started once by main.js, and ships in the package', () => {
  const main = readFileOnly(path.join(ROOT, 'main.js'));
  assert.deepStrictEqual(starts(parse(main)).calls.map((c) => c.file.slice(2) + '.js').sort(), files.slice(1).sort());
  assert.ok(JSON.parse(readFileOnly(path.join(ROOT, 'package.json'))).build.files.includes('main/**/*'));
});

test('the check itself: scopes, hoisting, patterns, writes', () => {
  for (const [src, want] of [
    ['function a(){b()} function b(){}', ''], ['function a(){c()}', 'c'], ['const {x:{y=z}}=q;y', 'q,z'], ['for(const i of l)i;i', 'i,l'],
    ['try{}catch(e){e}e', 'e'], ['({a,b:c,[d]:1})', 'a,c,d'], ['x.y.z', 'x'], ['a:for(;;)break a', ''], ['typeof q', ''], ['q=1', 'q'],
    ['{let k}k', 'k'], ['if(1){var v}v', ''], ['class A extends B{m(){A}}', 'B'], ['(a=>a)(b)', 'b'], ['let f=function g(){g};g', 'g'],
    ['switch(1){case 1:let m;m}m', 'm'], ['function o(){function i(){}} i()', 'i'],
  ]) assert.strictEqual(names(src), want, src);
  assert.deepStrictEqual(staleHandovers("let w=null,k=1;const s={};const {f}=require('./main/x')({w,k,s,g:()=>w});function o(){w=1}"), ['w (assigned at line 1)']);
  for (const odd of ["require('./main/x').start({w})", "const x=require('./main/x'); x({w})", "const d={w}; const y=require('./main/x')(d)", "const y=require('./main/x')({n:{w}})", "const y=require('./main/x')(w)", "const y=require('./main/x')({get w(){return w}})", "function f(){ const y=require('./main/x')({w}) }"]) {
    assert.strictEqual(staleHandovers('let w=null;' + odd).length, 1, odd);
  }
  const m = (body, args = '{ w }') => staleReturns(`module.exports = function startX(${args}) {\n${body}\n};`);
  assert.deepStrictEqual(m('function go() { w = 1; } return { go };'), ['w was handed in and is assigned (line 2)']);
  assert.deepStrictEqual(m('let n = 0; function go() { n++; } return { go, n };').length, 1);
  assert.strictEqual(m('function go() { deps.w = 1; } return { go };', 'deps').length, 1);
  assert.strictEqual(undeclared('module.exports = function startX({ w }) { return { now: () => w }; };', GLOBALS).size, 0);
  assert.deepStrictEqual(m('let n = 0; function go(w) { w = 1; n++; } return { go, now: () => n };', '{ q }'), []);
  assert.strictEqual([...undeclared('path;fs;__dirname', GLOBALS).keys()].join(), 'path,fs,__dirname');
  const e = edges('let a,b;\nfunction m(){a=b;h()}\nfunction h(){m()}', 2, 2);
  assert.deepStrictEqual([e.own, Object.keys(e.needs).sort(), Object.keys(e.gives), e.needs.a.writes], [['m'], ['a', 'b', 'h'], ['m'], 1]);
});

// The trap the split had to avoid: the text tests see code after it moves.
test('a "this must not appear" test still fails when the text is in a moved file', () => {
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'main-split-'));
  try {
    fs.mkdirSync(path.join(tmp, 'main'));
    fs.writeFileSync(path.join(tmp, 'main.js'), "// require('./main/a') is below\r\nconst before = 1;\r\nconst { bad } = require('./main/a')({ before });\r\nconst after = 2;\r\n");
    fs.writeFileSync(path.join(tmp, 'main', 'a.js'), 'function bad() { transmitNow(); }\r\n');
    fs.writeFileSync(path.join(tmp, 'main', 'forgotten.js'), 'forgottenCode();');
    fs.appendFileSync(path.join(tmp, 'main.js'), "const b = require('./main/b')({\n  after,\n});\nconst last = 3;\n");
    fs.writeFileSync(path.join(tmp, 'main', 'b.js'), 'inB();');
    const seen = readMainProcess(tmp);
    assert.ok(!/transmitNow/.test(fs.readFileSync(path.join(tmp, 'main.js'), 'utf8')), 'main.js alone does not have it');
    assert.throws(() => assert.ok(!/transmitNow/.test(seen)));
    assert.ok(seen.indexOf('before = 1') < seen.indexOf('transmitNow') && seen.indexOf('transmitNow') < seen.indexOf('after = 2'), 'and it is where the code was');
    assert.ok(seen.includes('  after,\n});\ninB();\nconst last'), 'after the whole call, when that takes several lines');
    assert.ok(seen.includes('forgottenCode') && !seen.includes('\r'));
    fs.mkdirSync(path.join(tmp, 'main', 'sub'));
    assert.throws(() => readMainProcess(tmp), /no folders/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
test('a test cannot read main.js past readSrc', () => {
  const run = (code) => require('child_process').spawnSync(process.execPath, ['-r', path.join(__dirname, '_main-read-guard.js'), '-e', code], { cwd: ROOT, encoding: 'utf8' });
  for (const code of ["require('fs').readFileSync('main.js','utf8')", "require('fs').readFile(require('path').resolve('main.js'),()=>{})", "require('fs').promises.readFile('main.js').catch((e)=>{throw e})"]) {
    const r = run(code);
    assert.ok(r.status !== 0 && /readSrc from test\/_src\.js/.test(r.stderr), code + '\n' + r.stderr);
  }
  const cut = "const t=require('./test/_src').readSrc('main.js');";
  for (const c of ["t.slice(500, 100)", "t.slice(t.indexOf('no such text here'), 100)"]) assert.ok(/a marker is missing/.test(run(cut + c).stderr), c);
  assert.strictEqual(run(cut + "if(t.slice(100, 500).length!==400||t.slice(-5).length!==5||'ab'.slice(1,0)!=='')throw 1").status, 0);
  const ok = run("const t=require('./test/_src').readSrc('main.js');if(t.length<1e6)throw 1;require('fs').readFileSync('preload.js');");
  assert.strictEqual(ok.status, 0, ok.stderr);
  assert.ok(/spawn\(process\.execPath, \['-r', MAIN_READ_GUARD, f\]/.test(readFileOnly(path.join(ROOT, 'scripts', 'run-tests.js'))), 'the runner loads the guard');
});

console.log(`\nMain process names: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
