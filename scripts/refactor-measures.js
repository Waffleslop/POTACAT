#!/usr/bin/env node
'use strict';
// Measures of how tangled the two big files are, other than their line count.
// Each has a number in scripts/refactor-limits.json and
// test/refactor-measures-test.js fails when the code is over it, so each can only
// go down. docs/refactoring-measures.md says what each one means.
//   node scripts/refactor-measures.js          each measure, today and its limit
//   node scripts/refactor-measures.js --lower  after an improvement: bring the numbers down
// --lower never raises a number and never adds one. Going over on purpose is one
// line in "raised", { measure, file, name, by, why }, where a reviewer sees it.
// The parser is the acorn inside Node (scripts/js-names.js), which needs
// --expose-internals; run alone, this file starts itself again with it.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { label, unique, isStartFunction, carryOver } = require('./function-label');

const ROOT = path.join(__dirname, '..');
const LIMITS = path.join(__dirname, 'refactor-limits.json');
const NEW_FILE_HANDED = 8; // a new main/ file may be handed this many things
const LONG = 300; // a function over this many lines is listed by name, and there may be no new one
// A number this far above today's value must come down (--lower). Not zero: two
// pull requests that each lower a number would fail on master once both merged.
const SLACK = { topLevelVars: 10, longFunctions: 50, handed: 2, reach: 2, textTests: 10 };
const FN = /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/;
const TEXT_TEST = /\brequire\(\s*(['"])(?:\.\.?\/)+(?:test\/)?_src(?:\.js)?\1\s*\)/;

function each(node, f, parent = null) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((x) => each(x, f, parent)); return; }
  if (typeof node.type === 'string') f(node, parent);
  const up = typeof node.type === 'string' ? node : parent;
  for (const k of Object.keys(node)) if (k !== 'loc' && k !== 'type' && node[k] && typeof node[k] === 'object') each(node[k], f, up);
}
const parse = (src) => require('./js-names').parse(src);

/** How many names a binding pattern holds: `{ a, b: { c, d }, ...e }` is 4. */
function patternNames(p) {
  if (!p) return 0;
  if (p.type === 'ObjectPattern') return p.properties.reduce((a, x) => a + patternNames(x.type === 'RestElement' ? x.argument : x.value), 0);
  if (p.type === 'ArrayPattern') return p.elements.reduce((a, x) => a + patternNames(x), 0);
  if (p.type === 'AssignmentPattern') return patternNames(p.left);
  if (p.type === 'RestElement') return patternNames(p.argument);
  return 1;
}

/** Names declared with let or var at the top level: state any function in the file can change. */
function topLevelVars(src) {
  let n = 0;
  for (const s of parse(src).body) if (s.type === 'VariableDeclaration' && s.kind !== 'const') for (const d of s.declarations) n += patternNames(d.id);
  return n;
}

/** Every function over `over` lines: [{ label, lines, line }], labels unique within the file.
 *  The start function that wraps a whole main/ file is the file, not a function; it is left out. */
function longFunctions(src, file = '', over = LONG) {
  const found = [];
  const text = (n) => src.slice(n.start, n.end);
  each(parse(src), (n, parent) => {
    if (!FN.test(n.type)) return;
    const lines = n.loc.end.line - n.loc.start.line + 1;
    if (lines <= over || (file.startsWith('main/') && isStartFunction(n, parent))) return;
    found.push({ label: label(n, parent, text), lines, line: n.loc.start.line });
  });
  const names = unique(found.map((x) => x.label));
  return found.map((x, i) => ({ ...x, label: names[i] }));
}

/** The properties of one object a function uses: `deps.a`, `deps['b']`, `const { c, d } = deps`,
 *  and the same through another name for it (`const d = deps`).
 *  Handing a file one object does not make it need less. */
function usedProperties(body, name) {
  const names = new Set([name]);
  for (let before = 0; before !== names.size;) {
    before = names.size;
    each(body, (n) => { if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.init && n.init.type === 'Identifier' && names.has(n.init.name)) names.add(n.id.name); });
  }
  const used = new Set(), is = (n) => n && n.type === 'Identifier' && names.has(n.name);
  const keys = (pattern) => { for (const p of pattern.properties) used.add(p.type === 'RestElement' ? '...' : (p.key.name != null ? p.key.name : String(p.key.value))); };
  each(body, (n) => {
    if (n.type === 'MemberExpression' && is(n.object)) {
      if (!n.computed) used.add(n.property.name);
      else if (n.property.type === 'Literal') used.add(String(n.property.value));
    }
    if (n.type === 'VariableDeclarator' && is(n.init) && n.id.type === 'ObjectPattern') keys(n.id);
    if (n.type === 'AssignmentExpression' && is(n.right) && n.left.type === 'ObjectPattern') keys(n.left);
  });
  return used.size;
}

/** The names a binding pattern declares, and whether it has a rest (`...others`). */
function leaves(p, out = { names: [], rest: false }) {
  if (!p) return out;
  if (p.type === 'ObjectPattern') for (const x of p.properties) { if (x.type === 'RestElement') { out.rest = true; leaves(x.argument, out); } else leaves(x.value, out); }
  else if (p.type === 'ArrayPattern') p.elements.forEach((x) => leaves(x, out));
  else if (p.type === 'AssignmentPattern') leaves(p.left, out);
  else if (p.type === 'RestElement') { out.rest = true; leaves(p.argument, out); }
  else if (p.type === 'Identifier') out.names.push(p.name);
  return out;
}

/** How many things a function takes. A parameter taken whole (`deps`) counts by the
 *  properties of it the function uses, also through another name for it. A
 *  destructured parameter counts each name in it, nested ones included, as one:
 *  the properties of `fs` or of a lib/ module say nothing about how tangled the file is.
 *  @returns {{ n: number, rest: boolean }} rest: a `...rest` hides what is taken */
function takes(fn) {
  let n = 0, rest = false;
  for (const p0 of fn.params) {
    const p = p0.type === 'AssignmentPattern' ? p0.left : p0;
    const l = leaves(p);
    rest = rest || l.rest;
    n += p.type === 'Identifier' ? Math.max(1, usedProperties(fn.body, p.name)) : l.names.length;
  }
  return { n, rest };
}

/** What one main/ file is handed: what its start function takes, and what
 *  main.js keeps sending it through share(). */
function handed(src) {
  const ast = parse(src);
  const start = startFunction(ast);
  if (!start) return null; // not started the usual way: test/main-process-names-test.js says so
  let shared = 0;
  let rest = false;
  each(ast, (n) => { if (n.type === 'FunctionDeclaration' && n.id && n.id.name === 'share') { const t = takes(n); shared = Math.max(shared, t.n); rest = rest || t.rest; } });
  const t = takes(start);
  return { atStart: t.n, shared, total: t.n + shared, rest: rest || t.rest };
}

const startFunction = (ast) => ast.body.map((s) => s.type === 'ExpressionStatement' && s.expression.type === 'AssignmentExpression' && s.expression.right).find((f) => f && FN.test(f.type));
const keyName = (p) => (p.key ? (p.key.name != null ? p.key.name : String(p.key.value)) : '');

/** Which names of main.js are a whole main/ file, `const look = require('./main/look')({ ... })`
 *  or another name for one: name -> './main/look'. */
function wholeFiles(mainAst) {
  const calls = new Map(require('./js-names').starts(mainAst).calls.map((c) => [c.call, c.file])), out = new Map();
  for (const s of mainAst.body) if (s.type === 'VariableDeclaration') for (const d of s.declarations) {
    if (d.id.type !== 'Identifier' || !d.init) continue;
    const file = calls.get(d.init) || (d.init.type === 'Identifier' && out.get(d.init.name));
    if (file) out.set(d.id.name, file);
  }
  return out;
}

/** What a file uses of an object it holds under `name` (or gets from `name()`): the names, and
 *  `whole` when the object goes somewhere this cannot follow (passed on, spread, read by a computed name). */
function usedOf(ast, name, isGetter) {
  const { found } = require('./js-names').uses(ast), up = new Map();
  each(ast, (n, parent) => { up.set(n, parent); });
  const used = new Set();
  let whole = false;
  const seen = new Set(), todo = [{ name, isGetter }];
  while (todo.length) {
    const t = todo.pop(), id = t.name + (t.isGetter ? '()' : '');
    if (seen.has(id)) continue;
    seen.add(id);
    for (const u of found) {
      if (u.name !== t.name || !u.scope || u.write) continue;
      let n = u.node, p = up.get(n);
      const into = (to, getter) => { // the object lands in a pattern or another name
        if (to.type === 'Identifier') todo.push({ name: to.name, isGetter: getter });
        else if (to.type === 'ObjectPattern' && !getter) for (const x of to.properties) { if (x.type === 'RestElement' || x.computed) whole = true; else used.add(keyName(x)); } else whole = true;
      };
      if (t.isGetter) {
        if (p.type === 'CallExpression' && p.callee === n) { n = p; p = up.get(n); } else {
          if (p.type === 'VariableDeclarator') into(p.id, true); else if (p.type !== 'LogicalExpression' && p.type !== 'IfStatement') whole = true;
          continue;
        }
      }
      if (p.type === 'MemberExpression' && p.object === n && !p.computed) used.add(p.property.name);
      else if (p.type === 'MemberExpression' && p.object === n && p.property.type === 'Literal') used.add(String(p.property.value));
      else if (p.type === 'VariableDeclarator' && p.init === n) into(p.id);
      else if (p.type === 'AssignmentExpression' && p.right === n) into(p.left);
      else if (p.type === 'ExpressionStatement' || (p.type === 'IfStatement' && p.test === n) || p.type === 'UnaryExpression' || (p.type === 'LogicalExpression' && p.operator === '&&' && p.left === n)) continue; // only asks whether it is there
      else whole = true;
    }
  }
  return { used, whole };
}

/** `handed`, with every object that comes from another main/ file counted by what is used
 *  from it: one name can carry a whole file. An owner from lib/owned-value.js has one way
 *  in and counts one, as anything else from lib/ does.
 *  @param {string} src the main/ file; @param {string} file './main/x'
 *  @param {(f: string) => string} readFile the text of another main/ file, by the same kind of name
 *  @returns {{ total: number, of: Object<string, number> }|null} of: each such object and its count */
function reach(src, file, mainSrc, readFile) {
  const h = handed(src);
  if (!h) return null;
  const ast = parse(src), main = parse(mainSrc), files = wholeFiles(main), of = {};
  const call = require('./js-names').starts(main).calls.find((c) => c.file === file);
  let total = h.total;
  const count = (patternProps, given) => {
    for (const g of given) {
      if (g.type !== 'Property') continue;
      let v = g.value, isGetter = false;
      if (FN.test(v.type)) { // () => look
        const b = v.body.type === 'BlockStatement' ? v.body.body[v.body.body.length - 1] : { argument: v.body };
        v = (b && b.argument) || v; isGetter = true;
      }
      const from = v.type === 'Identifier' && files.get(v.name);
      const mine = from && patternProps.find((p) => p.type === 'Property' && keyName(p) === keyName(g));
      const local = mine && (mine.value.type === 'AssignmentPattern' ? mine.value.left : mine.value);
      if (!local || local.type !== 'Identifier') continue; // not asked for, or taken apart and counted name by name
      const u = usedOf(ast, local.name, isGetter);
      const n = Math.max(1, u.used.size, u.whole ? returned(parse(readFile(from))) : 0);
      of[keyName(g)] = n;
      total += n - 1;
    }
  };
  const start = startFunction(ast);
  if (call && start.params[0] && start.params[0].type === 'ObjectPattern') count(start.params[0].properties, call.call.arguments[0].properties);
  const own = main.body.flatMap((s) => (s.type === 'VariableDeclaration' && s.declarations) || []).find((d) => call && d.init === call.call);
  const sent = own && own.id.type === 'Identifier' && require('./js-names').shareCalls(main).get(own.id.name);
  if (sent && sent.arguments[0] && sent.arguments[0].type === 'ObjectExpression') {
    let pattern = null;
    each(ast, (n) => { if (n.type === 'FunctionDeclaration' && n.id && n.id.name === 'share') each(n, (x) => { if (!pattern && x.type === 'ObjectPattern') pattern = x; }); });
    if (pattern) count(pattern.properties, sent.arguments[0].properties);
  }
  return { total, of };
}
/** How many names a main/ file gives back: all that a holder of the whole object can reach. */
function returned(ast) {
  const start = startFunction(ast);
  const ret = start && (start.body.body || []).find((s) => s.type === 'ReturnStatement');
  return ret && ret.argument && ret.argument.type === 'ObjectExpression' ? ret.argument.properties.length : 0;
}

/** The files one main/ file loads that are themselves in main/, and any
 *  require() whose path is not a plain string (it could be one). */
function mainLoads(src, file, root = ROOT) {
  const dir = path.join(root, 'main'), out = [];
  const from = path.dirname(path.join(root, file));
  each(parse(src), (n) => {
    const isRequire = n.type === 'CallExpression' && (n.callee.name === 'require' || (n.callee.type === 'MemberExpression' && n.callee.object.name === 'require' && n.callee.property.name === 'resolve'));
    if (!isRequire && n.type !== 'ImportExpression' && n.type !== 'ImportDeclaration') return;
    const arg = n.type === 'CallExpression' ? n.arguments[0] : n.source;
    const p = arg && arg.type === 'Literal' && typeof arg.value === 'string' ? arg.value
      : arg && arg.type === 'TemplateLiteral' && !arg.expressions.length ? arg.quasis[0].value.cooked : null;
    if (p == null) { out.push(`${file}:${n.loc.start.line} loads a path that is not a plain string`); return; }
    if (!p.startsWith('.')) return;
    const full = path.resolve(from, p);
    if (full === dir || full.startsWith(dir + path.sep)) out.push(`${file}:${n.loc.start.line} loads ${p}`);
  });
  return out;
}

/** Today's value of every measure. */
function measure(root = ROOT) {
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
  const js = (d) => (fs.existsSync(path.join(root, d)) ? fs.readdirSync(path.join(root, d)).filter((f) => f.endsWith('.js')).sort().map((f) => d + '/' + f) : []);
  const mainFiles = js('main'), appFiles = js('renderer/app');
  const now = {
    topLevelVars: {
      'main.js': topLevelVars(read('main.js')),
      // renderer/app/*.js are plain scripts in the window's one scope: a let moved there is as shared as before
      'renderer/app.js': ['renderer/app.js', ...appFiles].reduce((a, f) => a + topLevelVars(read(f)), 0),
    },
    longFunctions: {}, where: {},
    handed: {}, handedParts: {}, handedRest: [], reach: {}, reachOf: {}, mainLoads: [],
  };
  // One list for main.js with main/*.js, one for app.js with renderer/app/*.js: a
  // long function that moves to another file of the group keeps its line.
  for (const [key, files] of [['main.js', ['main.js', ...mainFiles]], ['renderer/app.js', ['renderer/app.js', ...appFiles]]]) {
    const all = files.flatMap((f) => longFunctions(read(f), f).map((x) => ({ ...x, file: f })));
    const names = unique(all.map((x) => x.label));
    now.longFunctions[key] = {};
    all.forEach((x, i) => { now.longFunctions[key][names[i]] = x.lines; now.where[key + '|' + names[i]] = `${x.file}:${x.line}`; });
  }
  for (const f of mainFiles) {
    const src = read(f), h = handed(src);
    if (h) { now.handed[f] = h.total; now.handedParts[f] = h; if (h.rest) now.handedRest.push(f); }
    const r = reach(src, './' + f.slice(0, -3), read('main.js'), (x) => read(x + '.js'));
    if (r) { now.reach[f] = r.total; now.reachOf[f] = r.of; }
    now.mainLoads.push(...mainLoads(src, f, root));
  }
  const list = execFileSync('git', ['ls-files', '-co', '--exclude-standard', 'test/*.js', 'lib/*test.js'], { cwd: root, encoding: 'utf8', maxBuffer: 1e8 });
  now.textTests = 0;
  for (const f of new Set(list.split('\n').filter(Boolean))) {
    let text;
    try { text = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; } // deleted, not yet staged
    if (TEXT_TEST.test(text)) now.textTests++;
  }
  return now;
}

const keyOf = (r) => `${r.measure}|${r.file || ''}|${r.name || ''}`;
const raisedBy = (limits, r) => (limits.raised || []).filter((x) => keyOf(x) === keyOf(r)).reduce((a, x) => a + x.by, 0);
const union = (a, b) => new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);

/** Every number checked: { measure, file, name, now, listed, max, slack }.
 *  now is undefined when the thing is gone; listed is undefined when it is new. */
function rows(limits, now) {
  const out = [];
  const add = (r, fresh) => out.push({ ...r, max: (r.listed != null ? r.listed : fresh) == null ? null : (r.listed != null ? r.listed : fresh) + raisedBy(limits, r), slack: SLACK[r.measure] });
  for (const f of union(limits.topLevelVars, now.topLevelVars)) add({ measure: 'topLevelVars', file: f, now: (now.topLevelVars || {})[f], listed: (limits.topLevelVars || {})[f] }, null);
  for (const f of union(limits.longFunctions, now.longFunctions)) {
    const was = (limits.longFunctions || {})[f] || {}, is = (now.longFunctions || {})[f] || {};
    for (const name of union(was, is)) add({ measure: 'longFunctions', file: f, name, now: is[name], listed: was[name] }, LONG);
  }
  for (const f of union(limits.handed, now.handed)) add({ measure: 'handed', file: f, now: (now.handed || {})[f], listed: (limits.handed || {})[f] }, NEW_FILE_HANDED);
  for (const f of union(limits.reach, now.reach)) add({ measure: 'reach', file: f, now: (now.reach || {})[f], listed: (limits.reach || {})[f] }, NEW_FILE_HANDED);
  add({ measure: 'textTests', now: now.textTests, listed: limits.textTests }, null);
  return out;
}

const HOW = {
  topLevelVars: 'Keep new state inside a module in lib/ or main/, not in a top-level let or var.',
  longFunctions: 'Put the new code in a function of its own, or in lib/.',
  handed: 'Let the file own its state, so that it needs fewer things from main.js. An object taken whole is counted by the properties used.',
  reach: 'Hand the file the few functions it needs, or let it own them, not another main/ file whole.',
  textTests: 'Test what the code does (load it with fakes) rather than reading its text through test/_src.js.',
};
const LOWER = 'node scripts/refactor-measures.js --lower';
const describe = (r) => (r.measure === 'longFunctions' ? `longFunctions: ${r.name} (${r.file})` : r.measure + (r.file ? ` of ${r.file}` : ''));

/** @returns {string[]} what is wrong, one line each; empty when all is well */
function check(limits, now) {
  const bad = [], all = rows(limits, now);
  for (const r of all) {
    const what = describe(r);
    if (r.now == null) { bad.push(r.measure === 'longFunctions' ? `${what} is listed and is no longer there, or is down to ${LONG} lines or fewer: run ${LOWER}` : `${what}: the file is gone. Run ${LOWER}`); continue; }
    if (r.max == null) { bad.push(`${what} is not in scripts/refactor-limits.json`); continue; }
    if (r.now > r.max) {
      const raise = JSON.stringify({ measure: r.measure, ...(r.file ? { file: r.file } : {}), ...(r.name ? { name: r.name } : {}), by: r.now - r.max, why: '...' });
      const at = r.measure === 'longFunctions' && now.where ? ` at ${now.where[r.file + '|' + r.name]}` : '';
      const fresh = r.listed != null ? '' : r.measure === 'handed' || r.measure === 'reach' ? ` (a new main/ file may ${r.measure === 'handed' ? 'be handed' : 'reach'} ${NEW_FILE_HANDED} things)` : r.measure === 'longFunctions' ? ` (no new function over ${LONG} lines)` : '';
      bad.push(`${what}${at} is ${r.now}, ${r.now - r.max} over its limit of ${r.max}${fresh}. ${HOW[r.measure]} If it cannot wait, add ${raise} to "raised" in scripts/refactor-limits.json; for main.js and renderer/app.js that needs the maintainer's yes first`);
    } else if (r.listed != null && r.now < r.max - r.slack) bad.push(`${what} is down to ${r.now} (limit ${r.max}): run ${LOWER}`);
  }
  for (const f of now.handedRest || []) bad.push(`${f}: its start function or share() takes a rest (...name), which hides what the file is handed. Name each thing it takes`);
  for (const l of now.mainLoads || []) bad.push(`${l}: a file in main/ does not load another file in main/. main.js starts each one and hands it what it needs; shared rules go in lib/`);
  const known = new Set(all.map(keyOf));
  for (const r of limits.raised || []) {
    if (!known.has(keyOf(r)) || !Number.isInteger(r.by) || r.by <= 0 || !String(r.why || '').trim()) bad.push(`"raised" entry needs a measure (with its file, and its name for a function), by above 0 and a why: ${JSON.stringify(r)}`);
  }
  return bad;
}

/** The limits with every number brought down to today; never up, and nothing new is added.
 *  Files and functions that are gone are dropped. */
function lower(limits0, now, notes = { carried: [], unclear: [] }) {
  // A listed function that was renamed or moved keeps its line (scripts/function-label.js carryOver).
  const c = carryOver(limits0.longFunctions || {}, now.longFunctions || {});
  notes.carried.push(...c.carried); notes.unclear.push(...c.unclear);
  const limits = { ...limits0, longFunctions: c.listed };
  const out = { topLevelVars: {}, longFunctions: {}, handed: {}, reach: {}, textTests: limits.textTests, raised: [] };
  const over = {}; // how much of a raise is still in use
  for (const r of rows(limits, now)) {
    if (r.listed == null || r.now == null) continue;
    over[keyOf(r)] = Math.max(0, r.now - r.listed);
    const n = Math.min(r.listed, r.now);
    if (r.measure === 'textTests') out.textTests = n;
    else if (r.measure === 'longFunctions') (out.longFunctions[r.file] ||= {})[r.name] = n;
    else out[r.measure][r.file] = n;
  }
  for (const f of Object.keys(limits.longFunctions || {})) out.longFunctions[f] ||= {};
  for (const r of limits.raised || []) {
    const k = keyOf(r);
    // A raise for something new (not listed) stays as it is while that thing is over its limit.
    const fresh = rows(limits, now).find((x) => keyOf(x) === k && x.listed == null && x.now != null);
    if (fresh) { if (fresh.now > fresh.max - raisedBy(limits, r)) out.raised.push(r); continue; }
    if (over[k] == null) continue; // gone
    const by = Math.min(r.by, over[k]);
    over[k] -= by;
    if (by > 0) out.raised.push({ ...r, by });
  }
  return out;
}

module.exports = { measure, check, lower, rows, topLevelVars, longFunctions, handed, reach, mainLoads, patternNames, NEW_FILE_HANDED, LONG, SLACK, TEXT_TEST };

if (require.main === module) {
  if (!process.execArgv.includes('--expose-internals')) {
    process.exit(require('child_process').spawnSync(process.execPath, ['--expose-internals', __filename, ...process.argv.slice(2)], { stdio: 'inherit' }).status);
  }
  const now = measure();
  // --baseline writes today's numbers once, when there is no file yet: for the pull
  // request that adds the measures. After that a number goes up only through "raised".
  if (process.argv.includes('--baseline')) {
    if (fs.existsSync(LIMITS)) { console.log('scripts/refactor-limits.json is there already. --baseline only makes the first one; a number goes up through "raised", with a reason.'); process.exit(2); }
    fs.writeFileSync(LIMITS, JSON.stringify({ topLevelVars: now.topLevelVars, longFunctions: now.longFunctions, handed: now.handed, reach: now.reach, textTests: now.textTests, raised: [] }, null, 2) + '\n');
  }
  let limits = JSON.parse(fs.readFileSync(LIMITS, 'utf8'));
  if (process.argv.includes('--lower')) {
    const notes = { carried: [], unclear: [] };
    limits = lower(limits, now, notes);
    for (const n of notes.carried) console.log('carried over: ' + n);
    for (const n of notes.unclear) console.log('not carried over: ' + n);
    fs.writeFileSync(LIMITS, JSON.stringify(limits, null, 2) + '\n');
  }
  for (const r of rows(limits, now)) {
    const note = r.measure === 'longFunctions' ? now.where[r.file + '|' + r.name] : r.measure === 'handed' && now.handedParts[r.file] ? `${now.handedParts[r.file].atStart} at start + ${now.handedParts[r.file].shared} shared`
      : r.measure === 'reach' ? Object.entries(now.reachOf[r.file] || {}).map(([k, n]) => `${n} of ${k}`).join(', ') : '';
    console.log(String(r.now).padStart(6), '/', String(r.max).padStart(6), describe(r), note ? ` (${note})` : '');
  }
  const bad = check(limits, now);
  for (const b of bad) console.log('- ' + b);
  process.exit(bad.length ? 1 : 0);
}
