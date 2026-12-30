'use strict';
// renderer/app.js is being split into renderer/app/*.js, plain scripts that
// index.html loads BEFORE app.js. They share one set of top-level names with
// app.js, so three things must hold, or the main window opens dead:
//  - a file only declares (functions, and simple starting values): code that ran
//    at load would run before app.js has declared what it needs;
//  - no name is declared twice (a second `let` or `const` stops the whole file);
//  - index.html loads every file, once, before app.js.
if (!process.execArgv.includes('--expose-internals')) {
  process.exit(require('child_process').spawnSync(process.execPath, ['--expose-internals', __filename], { stdio: 'inherit' }).status ?? 1);
}
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readFileOnly, readMainWindow } = require('./_src');
const { parse, undeclared } = require('../scripts/js-names');
const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'renderer', 'app');
// Browser names app.js itself does not happen to use.
const BROWSER = new Set([]);
// Names Node has and the window does not.
const NODE_ONLY = new Set(['process', 'global', 'Buffer', 'setImmediate', 'clearImmediate', 'require', 'module', 'exports', '__dirname', '__filename']);
let pass = 0, fail = 0;
const test = (name, fn) => {
  try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
};
const files = fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => f.endsWith('.js')) : [];

/** What runs when the file loads, other than declaring functions and simple values. */
function runsAtLoad(src) {
  const plain = (n) => !n || n.type === 'Literal' || (n.type === 'UnaryExpression' && plain(n.argument))
    || (n.type === 'ArrayExpression' && n.elements.every(plain)) || (n.type === 'ObjectExpression' && n.properties.every((p) => p.type === 'Property' && !p.computed && plain(p.value)))
    || (n.type === 'NewExpression' && ['Map', 'Set'].includes(n.callee.name) && !n.arguments.length) || /^(Arrow)?FunctionExpression$/.test(n.type);
  return parse(src).body.filter((s) => !(s.type === 'FunctionDeclaration' || s.directive || (s.type === 'VariableDeclaration' && s.declarations.every((d) => d.id.type === 'Identifier' && plain(d.init)))))
    .map((s) => `line ${s.loc.start.line}: ${s.type}`);
}
/** The names a declaration gives: `a`, `{ a, b: c }`, `[a, ...b]`. */
function patternNames(n) {
  if (!n) return [];
  if (n.type === 'Identifier') return [n.name];
  if (n.type === 'ObjectPattern') return n.properties.flatMap((p) => patternNames(p.type === 'RestElement' ? p.argument : p.value));
  if (n.type === 'ArrayPattern') return n.elements.flatMap(patternNames);
  return patternNames(n.left || n.argument);
}
/** Top-level names of a script. */
function topNames(src) {
  const out = [];
  for (const s of parse(src).body) {
    if (s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') out.push(s.id.name);
    if (s.type === 'VariableDeclaration') for (const d of s.declarations) out.push(...patternNames(d.id));
  }
  return out;
}

/** Names a script uses that nobody gives it. */
function missingNames(src, known) {
  return [...undeclared(src).keys()].filter((n) => !known.has(n) && !BROWSER.has(n) && (NODE_ONLY.has(n) || !(n in globalThis)));
}
const withoutComments = (html) => html.replace(/<!--[\s\S]*?-->/g, '');
const appTags = (html) => [...withoutComments(html).matchAll(/<script src="app\/([^"]+)"><\/script>/g)].map((m) => m[1]);

test('the checks see what they are for', () => {
  assert.deepStrictEqual(runsAtLoad("let a = null; const m = new Map(); function f() { g(); } const h = () => q();"), []);
  assert.strictEqual(runsAtLoad("btn.addEventListener('click', f);").length, 1);
  assert.strictEqual(runsAtLoad("const el = document.getElementById('x');").length, 1);
  assert.strictEqual(runsAtLoad('let a = otherFilesName;').length, 1);
  assert.deepStrictEqual(topNames('let a = 1, b; const c = 2; function d() { let e; }'), ['a', 'b', 'c', 'd']);
  assert.deepStrictEqual(topNames('const { a, b: c, d = 1, ...e } = x, [f, , g] = y;'), ['a', 'c', 'd', 'e', 'f', 'g']);
  assert.deepStrictEqual(missingNames('function f() { process.exit(); g(); window.x = setTimeout; }', new Set(['window'])), ['process', 'g']);
  assert.deepStrictEqual(appTags('<script src="app/a.js"></script>\n<!-- <script src="app/b.js"></script> -->'), ['a.js']);
});
test('a file in renderer/app/ only declares: nothing in it runs at load', () => {
  for (const f of files) assert.deepStrictEqual(runsAtLoad(readFileOnly(path.join(DIR, f))), [], 'renderer/app/' + f);
});
test('no top-level name is declared twice across app.js and renderer/app/', () => {
  if (!files.length) return;
  const seen = new Map();
  for (const f of ['../app.js', ...files]) for (const n of new Set(topNames(readFileOnly(path.join(DIR, f))))) {
    assert.ok(!seen.has(n), `${n} is declared in ${seen.get(n)} and ${f}`); seen.set(n, f);
  }
});
test('every name a file uses is declared in it, in app.js or its other files, or by an earlier script or the browser', () => {
  if (!files.length) return;
  const app = new Set(['../app.js', ...files].flatMap((f) => topNames(readFileOnly(path.join(DIR, f)))));
  // What app.js already uses without declaring it comes from the other scripts and the browser.
  const known = new Set([...app, ...undeclared(readFileOnly(path.join(ROOT, 'renderer', 'app.js'))).keys()]);
  for (const f of files) {
    const missing = missingNames(readFileOnly(path.join(DIR, f)), known);
    assert.deepStrictEqual(missing, [], 'renderer/app/' + f);
  }
});
test('index.html loads each file once, before app.js', () => {
  const html = withoutComments(readFileOnly(path.join(ROOT, 'renderer', 'index.html')));
  const tags = appTags(html);
  assert.deepStrictEqual([...tags].sort(), [...files].sort());
  const app = html.indexOf('<script src="app.js"></script>');
  for (const f of files) { const at = html.indexOf(`<script src="app/${f}"></script>`); assert.ok(at > 0 && at < app, f); }
});
test('tests that read app.js see the moved code where it was; a file with no place in app.js is an error', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-app-'));
  try {
    fs.mkdirSync(path.join(tmp, 'renderer', 'app'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'renderer', 'app.js'), 'let before;\r\n// moved: renderer/app/a.js\r\nlet after;\r\n');
    fs.writeFileSync(path.join(tmp, 'renderer', 'app', 'a.js'), "function a() { return '$&'; }\n");
    assert.strictEqual(readMainWindow(tmp), "let before;\n// moved: renderer/app/a.js\nfunction a() { return '$&'; }\nlet after;\n");
    fs.writeFileSync(path.join(tmp, 'renderer', 'app', 'b.js'), 'function b() {}\n');
    assert.throws(() => readMainWindow(tmp), /needs the line/);
    fs.rmSync(path.join(tmp, 'renderer', 'app', 'b.js'));
    fs.mkdirSync(path.join(tmp, 'renderer', 'app', 'sub'));
    assert.throws(() => readMainWindow(tmp), /no folders/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
test('a test cannot read renderer/app.js past readSrc', () => {
  const r = require('child_process').spawnSync(process.execPath, ['-r', path.join(__dirname, '_main-read-guard.js'), '-e', "require('fs').readFileSync('renderer/app.js','utf8')"], { cwd: ROOT, encoding: 'utf8' });
  assert.ok(r.status !== 0 && /readSrc from test\/_src\.js/.test(r.stderr), r.stderr);
});

console.log(`\nMain window files: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
