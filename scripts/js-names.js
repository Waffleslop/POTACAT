#!/usr/bin/env node
'use strict';
// Which names does a piece of main-process code use without declaring them?
// A function moved out of main.js that still uses something left behind parses
// fine, passes every text test, and throws only when an operator presses the
// button. test/main-process-names-test.js runs this over main.js and main/*.js.
//
// The parser is the acorn inside Node itself, so no package is added; that
// needs --expose-internals:
//   node --expose-internals scripts/js-names.js FILE...        undeclared names
//   node --expose-internals scripts/js-names.js FILE 100-250   what lines
//     100-250 (whole statements) need from the rest of the file, and give to it
const fs = require('fs');

// The checks below ask for the same files many times, so each answer is kept: one
// parse per text, one list per syntax tree. Nobody may change what these give back.
const once = (f, kept = new WeakMap()) => (ast) => { if (!kept.has(ast)) kept.set(ast, f(ast)); return kept.get(ast); };

let acorn;
const trees = new Map(); // source text -> its syntax tree
function parse(src) {
  if (!trees.has(src)) trees.set(src, parseNow(src));
  return trees.get(src);
}
function parseNow(src) {
  if (!acorn) acorn = require('internal/deps/acorn/acorn/dist/acorn');
  return acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'commonjs' in acorn ? 'commonjs' : 'script', allowReturnOutsideFunction: true, allowHashBang: true, locations: true });
}

/** Names a binding pattern declares. */
function patternNames(p, out = []) {
  if (!p) return out;
  if (p.type === 'Identifier') out.push(p.name);
  else if (p.type === 'ObjectPattern') for (const x of p.properties) patternNames(x.type === 'RestElement' ? x.argument : x.value, out);
  else if (p.type === 'ArrayPattern') for (const x of p.elements) patternNames(x, out);
  else if (p.type === 'AssignmentPattern') patternNames(p.left, out);
  else if (p.type === 'RestElement') patternNames(p.argument, out);
  return out;
}
const FN = /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/;

/** Every use of a name, resolved: { name, node, write, scope } where scope is
 *  the declaring scope or null (undeclared: a global, or a mistake). */
const uses = once((ast) => {
  const found = [];
  const mk = (parent, fn) => ({ parent, fn, names: new Set() });
  // Declarations first (hoisting), then references.
  function hoistVars(node, scope) { // var and nested statements, not inner functions
    if (!node || typeof node.type !== 'string') return;
    if (FN.test(node.type) || node.type === 'ClassDeclaration' || node.type === 'ClassExpression') return;
    if (node.type === 'VariableDeclaration' && node.kind === 'var') for (const d of node.declarations) patternNames(d.id).forEach((n) => scope.names.add(n));
    each(node, (c) => hoistVars(c, scope));
  }
  function lexical(body, scope) {
    for (const s of body) {
      if (s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') scope.names.add(s.id.name);
      else if (s.type === 'VariableDeclaration' && s.kind !== 'var') for (const d of s.declarations) patternNames(d.id).forEach((n) => scope.names.add(n));
    }
  }
  function each(node, f) {
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'type') continue;
      const v = node[k];
      if (Array.isArray(v)) v.forEach((x) => x && typeof x.type === 'string' && f(x));
      else if (v && typeof v.type === 'string') f(v);
    }
  }
  function ref(name, node, scope, write) {
    let s = scope;
    while (s && !s.names.has(name)) s = s.parent;
    found.push({ name, node, write: !!write, scope: s });
  }
  function pattern(p, scope, write) { // defaults and computed keys are references; targets are writes when assigning
    if (!p) return;
    if (p.type === 'Identifier') { if (write) ref(p.name, p, scope, true); }
    else if (p.type === 'ObjectPattern') for (const x of p.properties) { if (x.type === 'RestElement') pattern(x.argument, scope, write); else { if (x.computed) walk(x.key, scope); pattern(x.value, scope, write); } }
    else if (p.type === 'ArrayPattern') p.elements.forEach((x) => pattern(x, scope, write));
    else if (p.type === 'AssignmentPattern') { pattern(p.left, scope, write); walk(p.right, scope); }
    else if (p.type === 'RestElement') pattern(p.argument, scope, write);
    else walk(p, scope);
  }
  function walk(node, scope) {
    if (!node) return;
    switch (node.type) {
      case 'Identifier': ref(node.name, node, scope); return;
      case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression': {
        const s = mk(scope, true);
        if (node.type === 'FunctionExpression' && node.id) s.names.add(node.id.name);
        if (node.type !== 'ArrowFunctionExpression') s.names.add('arguments');
        node.params.forEach((p) => patternNames(p).forEach((n) => s.names.add(n)));
        if (node.body.type === 'BlockStatement') { hoistVars(node.body, s); lexical(node.body.body, s); }
        node.params.forEach((p) => pattern(p, s, false));
        if (node.body.type === 'BlockStatement') node.body.body.forEach((x) => walk(x, s)); else walk(node.body, s);
        return;
      }
      case 'ClassDeclaration': case 'ClassExpression': {
        const s = mk(scope); if (node.id) s.names.add(node.id.name);
        walk(node.superClass, s); walk(node.body, s); return;
      }
      case 'MethodDefinition': case 'PropertyDefinition': case 'Property':
        if (node.computed) walk(node.key, scope);
        walk(node.value, scope); return;
      case 'MemberExpression': walk(node.object, scope); if (node.computed) walk(node.property, scope); return;
      case 'BlockStatement': case 'StaticBlock': { const s = mk(scope); lexical(node.body, s); node.body.forEach((x) => walk(x, s)); return; }
      case 'SwitchStatement': { walk(node.discriminant, scope); const s = mk(scope); lexical(node.cases.flatMap((c) => c.consequent), s); node.cases.forEach((c) => { walk(c.test, s); c.consequent.forEach((x) => walk(x, s)); }); return; }
      case 'ForStatement': case 'ForInStatement': case 'ForOfStatement': {
        const s = mk(scope), init = node.type === 'ForStatement' ? node.init : node.left;
        if (init && init.type === 'VariableDeclaration') { if (init.kind !== 'var') lexical([init], s); walk(init, s); }
        else if (node.type === 'ForStatement') walk(init, s); else pattern(init, s, true);
        if (node.type === 'ForStatement') { walk(node.test, s); walk(node.update, s); } else walk(node.right, s);
        walk(node.body, s); return;
      }
      case 'CatchClause': { const s = mk(scope); patternNames(node.param).forEach((n) => s.names.add(n)); pattern(node.param, s, false); walk(node.body, s); return; }
      case 'VariableDeclarator': pattern(node.id, scope, false); walk(node.init, scope); return;
      case 'AssignmentExpression': pattern(node.left, scope, true); if (node.operator !== '=' && node.left.type === 'Identifier') ref(node.left.name, node.left, scope); walk(node.right, scope); return;
      case 'UpdateExpression': if (node.argument.type === 'Identifier') { ref(node.argument.name, node.argument, scope, true); return; } walk(node.argument, scope); return;
      case 'UnaryExpression': if (node.operator === 'typeof' && node.argument.type === 'Identifier') { let s = scope; while (s && !s.names.has(node.argument.name)) s = s.parent; if (!s) return; } walk(node.argument, scope); return;
      case 'LabeledStatement': walk(node.body, scope); return;
      case 'BreakStatement': case 'ContinueStatement': case 'MetaProperty': return;
      default: each(node, (c) => walk(c, scope));
    }
  }
  const top = mk(null, true);
  hoistVars({ type: 'Program', body: ast.body }, top); lexical(ast.body, top);
  ast.body.forEach((x) => walk(x, top));
  return { found, top };
});

/** The same uses, ready to look up: by the node, and the first assignment of a variable.
 *  Searching the list for each name handed over took most of the test's time. */
const index = once((ast) => {
  const { found } = uses(ast), at = new Map(), writes = new Map();
  for (const u of found) {
    if (!at.has(u.node)) at.set(u.node, u);
    if (!u.write || !u.scope) continue;
    if (!writes.has(u.scope)) writes.set(u.scope, new Map());
    const m = writes.get(u.scope);
    if (!m.has(u.name)) m.set(u.name, u);
  }
  return { useOf: (node) => at.get(node), firstWrite: (u) => (writes.get(u.scope) || new Map()).get(u.name) };
});

/** @returns {Map<string, number>} undeclared name -> the first line that uses it */
function undeclared(src, known = new Set()) {
  const out = new Map();
  for (const u of uses(parse(src)).found) if (!u.scope && !known.has(u.name) && !out.has(u.name)) out.set(u.name, u.node.loc.start.line);
  return out;
}

/** What a run of top-level lines needs from the rest of the file and gives to it. */
function edges(src, from, to) {
  const ast = parse(src), { found, top } = uses(ast);
  const inside = (n) => n.loc.start.line >= from && n.loc.end.line <= to;
  const cut = ast.body.filter((s) => s.loc.start.line <= to && s.loc.end.line >= from && !inside(s));
  const own = new Set();
  for (const s of ast.body.filter(inside)) {
    if (s.id) own.add(s.id.name);
    if (s.type === 'VariableDeclaration') s.declarations.forEach((d) => patternNames(d.id).forEach((n) => own.add(n)));
  }
  const needs = {}, gives = {}, add = (o, u) => { const e = (o[u.name] ||= { reads: 0, writes: 0 }); e[u.write ? 'writes' : 'reads']++; };
  for (const u of found) {
    if (u.scope !== top) continue;
    if (inside(u.node) && !own.has(u.name)) add(needs, u);
    if (!inside(u.node) && own.has(u.name)) add(gives, u);
  }
  return { cut: cut.map((s) => s.loc.start.line), own: [...own], needs, gives };
}

const mainRequire = (n) => n && n.type === 'CallExpression' && n.callee.name === 'require' && /^\.\/main\//.test((n.arguments[0] || {}).value || '');

/** The main/ files main.js starts: { file, call }. There is one accepted shape, a
 *  top-level `const x = require('./main/x')({ a, b });`, so that nothing below can
 *  be missed for being written another way; any other require of main/ is `odd`. */
const starts = once((ast) => {
  const calls = [], odd = [], good = new Set();
  for (const s of ast.body) for (const d of (s.type === 'VariableDeclaration' && s.declarations) || []) {
    const c = d.init;
    if (!c || c.type !== 'CallExpression' || !mainRequire(c.callee)) continue;
    const o = c.arguments[0];
    if (c.arguments.length !== 1 || o.type !== 'ObjectExpression' || !o.properties.every((p) => p.type === 'Property' && p.kind === 'init' && !p.computed && !(p.value.type === 'ObjectExpression' && p.value.properties.length))) continue;
    good.add(c.callee); calls.push({ file: c.callee.arguments[0].value, call: c });
  }
  (function each(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(each); return; }
    if (mainRequire(n) && !good.has(n)) odd.push(n.loc.start.line);
    for (const k of Object.keys(n)) if (k !== 'loc') each(n[k]);
  })(ast);
  return { calls, odd };
});

/** Names handed by value to a main/ file's start function that main.js assigns
 *  again somewhere: the moved code would keep the old value. */
function staleHandovers(src) {
  const ast = parse(src), { useOf, firstWrite } = index(ast), { calls, odd } = starts(ast);
  const out = odd.map((l) => `line ${l}: start a main/ file with const x = require('./main/x')({ a, b });`);
  for (const { call } of calls) for (const p of call.arguments[0].properties) {
    if (p.value.type !== 'Identifier') continue;
    const u = useOf(p.value);
    const w = u && u.scope && firstWrite(u);
    if (w) out.push(`${u.name} (assigned at line ${w.node.loc.start.line})`);
  }
  return out;
}

/** The same faults seen from a main/ file: it assigns a name it was handed (main.js
 *  keeps the old value), or returns by value a variable that it assigns later. */
function staleReturns(src) {
  const ast = parse(src), { found } = uses(ast), { useOf, firstWrite } = index(ast), out = [];
  const start = ast.body.map((s) => s.type === 'ExpressionStatement' && s.expression.type === 'AssignmentExpression' && s.expression.right).find((f) => f && /Function/.test(f.type));
  if (!start || start.params.length !== 1 || start.params[0].type !== 'ObjectPattern') return ['module.exports = function startX({ ... }) { ... } is missing'];
  const params = new Set(start.params.flatMap((p) => patternNames(p)));
  const inner = (u) => u.scope && u.scope.names.has(u.name) && params.has(u.name);
  for (const u of found) if (u.write && inner(u)) out.push(`${u.name} was handed in and is assigned (line ${u.node.loc.start.line})`);
  const ret = (start.body.body || []).filter((s) => s.type === 'ReturnStatement' && s.argument && s.argument.type === 'ObjectExpression').flatMap((s) => s.argument.properties);
  for (const p of ret) {
    if (!p.value || p.value.type !== 'Identifier') continue;
    const u = useOf(p.value);
    const w = u && u.scope && firstWrite(u);
    if (w) out.push(`${u.name} is returned by value and assigned later (line ${w.node.loc.start.line}): return a function that reads it`);
  }
  return out;
}

/** Variables with an owner that are assigned without telling it at once: a reader
 *  would keep the old value, with no error. Two ways to tell:
 *  - a variable shareWithMain() sends, by x.share({ v }) or by owner.set('name', v):
 *    the next statement is shareWithMain();
 *  - a variable set anywhere else by owner.set(v) or owner.set('name', v): the next
 *    statement is that same set. */
function unshared(src) {
  const ast = parse(src), { found } = uses(ast);
  const fn = ast.body.find((s) => s.type === 'FunctionDeclaration' && s.id.name === 'shareWithMain');
  const useOf = new Map(found.map((u) => [u.node, u]));
  const called = (s) => (s && s.type === 'ExpressionStatement' && s.expression.type === 'CallExpression' ? s.expression : null);
  // The variable in owner.set(v) or owner.set('name', v), and the words of the call.
  const ownerSet = (c) => {
    if (!c || c.type !== 'CallExpression' || c.callee.type !== 'MemberExpression' || c.callee.computed || c.callee.property.name !== 'set') return null;
    const a = c.arguments, v = a[a.length - 1], u = v && v.type === 'Identifier' && useOf.get(v);
    if (!u || !u.scope || (a.length === 2 && typeof a[0].value !== 'string') || a.length > 2 || !owners.has(c.callee.object.name)) return null;
    return { u, text: src.slice(c.start, c.end) };
  };
  // Owners: made by lib/owned-value.js here, or handed to a main/ file as `windows`.
  const owners = new Set(['windows']);
  for (const s of ast.body) if (s.type === 'VariableDeclaration') for (const d of s.declarations) if (d.init && d.id.type === 'Identifier' && /^(require\('\.\/lib\/owned-value'\)\.)?ownedValues?\(/.test(src.slice(d.init.start, d.init.end))) owners.add(d.id.name);

  const want = []; // { scope, name, next: what the statement after an assignment must be }
  for (const s of fn ? fn.body.body : []) {
    const c = called(s), o = ownerSet(c);
    if (o) { want.push({ scope: o.u.scope, name: o.u.name, next: 'shareWithMain()' }); continue; }
    if (!c || c.callee.type !== 'MemberExpression' || c.callee.property.name !== 'share' || c.arguments.length !== 1 || c.arguments[0].type !== 'ObjectExpression') throw new Error(`shareWithMain() line ${s.loc.start.line}: only x.share({ ... }) or owner.set(...)`);
    for (const p of c.arguments[0].properties) { const u = useOf.get(p.value); want.push({ scope: u && u.scope, name: p.value.name, next: 'shareWithMain()' }); }
  }
  const after = new Map(); // the target of `x = ...;` -> the text of the call right after it
  (function each(n) {
    if (!n || typeof n !== 'object' || n === fn) return;
    if (!Array.isArray(n)) {
      const o = ownerSet(n);
      if (o) want.push({ scope: o.u.scope, name: o.u.name, next: o.text });
      for (const k of Object.keys(n)) if (k !== 'loc') each(n[k]);
      return;
    }
    n.forEach((s, i) => {
      const next = called(n[i + 1]);
      if (next && s && s.type === 'ExpressionStatement' && s.expression.type === 'AssignmentExpression') after.set(s.expression.left, src.slice(next.start, next.end));
      each(s);
    });
  })(ast);
  return found.filter((u) => u.write && u.scope && want.some((w) => w.scope === u.scope && w.name === u.name && after.get(u.node) !== w.next)).map((u) => `${u.name} (line ${u.node.loc.start.line})`);
}

/** Owned values that do not reach their readers, over main.js and main/ together
 *  ({ file: source }; main.js first, under 'main.js'). An owner of one value, made by
 *  ownedValue(), goes by its own name:
 *  - a name on the owner's list that no file sets, or two files set;
 *  - a name a main/ file sets and main.js neither watches nor asks for: it never sees that window;
 *  - a copy (what a watcher assigns) that is written anywhere but in its watcher. */
function ownerFaults(sources) {
  const out = [], names = [], single = new Set(), setBy = new Map(), seenByMain = new Set();
  for (const [file, src] of Object.entries(sources)) {
    const ast = parse(src), { found } = uses(ast);
    const useOf = new Map(found.map((u) => [u.node, u]));
    if (file === 'main.js') for (const s of ast.body) if (s.type === 'VariableDeclaration') for (const d of s.declarations) if (d.init && d.id.type === 'Identifier' && /^(require\('\.\/lib\/owned-value'\)\.)?ownedValue\(/.test(src.slice(d.init.start, d.init.end))) { single.add(d.id.name); names.push(d.id.name); }
    const copies = new Map(); // scope + name of a copy -> { name, inside: the nodes its watchers assign }
    (function each(n) {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach(each); return; }
      const c = n.type === 'CallExpression' ? n : null, a = c && c.arguments;
      if (c && file === 'main.js' && /^(require\('\.\/lib\/owned-value'\)\.)?ownedValues$/.test(src.slice(c.callee.start, c.callee.end))) names.push(...a[0].elements.map((e) => e.value));
      const one = c && c.callee.type === 'MemberExpression' && single.has(c.callee.object.name);
      if (one || (c && c.callee.type === 'MemberExpression' && c.callee.object.name === 'windows' && a[0] && typeof a[0].value === 'string')) {
        const name = one ? c.callee.object.name : a[0].value, what = c.callee.property.name, fn = a[one ? 0 : 1];
        if (what === 'set') setBy.set(name, (setBy.get(name) || new Set()).add(file));
        if (what === 'get' && file === 'main.js') seenByMain.add(name);
        const f = what === 'watch' && fn && fn.params && fn.params[0] && fn.body.type === 'BlockStatement' ? fn : null;
        for (const s of f ? f.body.body : []) {
          const e = s.type === 'ExpressionStatement' && s.expression, u = e && e.type === 'AssignmentExpression' && e.right.name === f.params[0].name && useOf.get(e.left);
          if (!u || !u.scope) continue;
          if (file === 'main.js') seenByMain.add(name);
          if (!copies.has(u.scope)) copies.set(u.scope, new Map());
          const m = copies.get(u.scope);
          m.set(u.name, (m.get(u.name) || new Set()).add(u.node));
        }
      }
      for (const k of Object.keys(n)) if (k !== 'loc') each(n[k]);
    })(ast);
    for (const u of found) {
      const inside = u.write && copies.has(u.scope) && copies.get(u.scope).get(u.name);
      if (inside && !inside.has(u.node)) out.push(`${file} line ${u.node.loc.start.line}: ${u.name} is a copy; only its watcher may assign it`);
    }
  }
  for (const n of names) if (!setBy.has(n)) out.push(`${n}: no file sets it`);
  for (const [n, by] of setBy) {
    if (by.size > 1) out.push(`${n}: set by ${[...by].join(' and ')}`);
    if (!by.has('main.js') && !seenByMain.has(n)) out.push(`${n}: main.js neither watches it nor asks for it`);
  }
  return out;
}

/** Watchers in a main/ file (windows.watch('map', (w) => { mapWin = w; })) that do
 *  anything but keep their copy: more could throw while the value is being replaced. */
function busyWatchers(src) {
  const out = [];
  (function each(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(each); return; }
    if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && n.callee.property.name === 'watch') {
      const f = n.arguments[n.arguments.length - 1], b = f && f.body && f.body.type === 'BlockStatement' && f.body.body;
      const e = b && b.length === 1 && b[0].type === 'ExpressionStatement' && b[0].expression;
      const keeps = e && f.params.length === 1 && e.type === 'AssignmentExpression' && e.operator === '=' && e.left.type === 'Identifier' && e.right.type === 'Identifier' && e.right.name === f.params[0].name;
      if (!keeps) out.push(`line ${n.loc.start.line}`);
    }
    for (const k of Object.keys(n)) if (k !== 'loc') each(n[k]);
  })(parse(src));
  return out;
}

/** Where main.js and one main/ file disagree: a name the file asks for that main.js
 *  does not hand over, or one main.js takes back that the file does not return.
 *  Both are undefined at run time, with no error until an operator gets there. */
function interfaceGaps(mainSrc, file, modSrc) {
  const main = parse(mainSrc), call = starts(main).calls.find((c) => c.file === file);
  const start = parse(modSrc).body.map((s) => s.type === 'ExpressionStatement' && s.expression.type === 'AssignmentExpression' && s.expression.right).find((f) => f && /Function/.test(f.type));
  if (!call || !start) return [`${file}: not started, or no start function`];
  const key = (p) => p.key && (p.key.name || p.key.value);
  const given = new Set(call.call.arguments[0].properties.map(key)), out = [];
  for (const p of start.params[0].properties) if (p.value && p.value.type !== 'AssignmentPattern' && !given.has(key(p))) out.push(`${file} asks for ${key(p)}, main.js does not hand it over`);
  const ret = start.body.body.find((s) => s.type === 'ReturnStatement');
  const back = new Set(ret ? ret.argument.properties.map(key) : []);
  const decls = main.body.flatMap((s) => (s.type === 'VariableDeclaration' && s.declarations) || []);
  const own = decls.find((d) => d.init === call.call);
  const taken = own.id.type === 'ObjectPattern' ? [own] : decls.filter((d) => d.id.type === 'ObjectPattern' && d.init && d.init.type === 'Identifier' && d.init.name === own.id.name);
  for (const d of taken) for (const p of d.id.properties) if (!back.has(key(p))) out.push(`main.js takes ${key(p)} from ${file}, which does not return it`);
  return out;
}

/** The first `name.share(...)` call for each name, in the order of the text. */
const shareCalls = once((ast) => {
  const out = new Map();
  (function each(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(each); return; }
    if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && n.callee.property.name === 'share' && !out.has(n.callee.object.name)) out.set(n.callee.object.name, n);
    for (const k of Object.keys(n)) if (k !== 'loc') each(n[k]);
  })(ast);
  return out;
});

/** What a main/ file's share() reads, against what main.js shares with it: a name
 *  left out becomes undefined in the file, with no error. */
function shareGaps(mainSrc, file, modSrc) {
  const main = parse(mainSrc), call = starts(main).calls.find((c) => c.file === file), out = [];
  const find = (root, hit) => { let r = null; (function each(n) {
    if (r || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(each); return; }
    if (hit(n)) { r = n; return; }
    for (const k of Object.keys(n)) if (k !== 'loc') each(n[k]);
  })(root); return r; };
  const names = (o) => new Set(o.properties.map((p) => p.key.name || p.key.value));
  const share = find(parse(modSrc), (n) => n.type === 'FunctionDeclaration' && n.id.name === 'share');
  if (!share || !call) return out;
  const own = main.body.flatMap((s) => (s.type === 'VariableDeclaration' && s.declarations) || []).find((d) => d.init === call.call);
  const sent = shareCalls(main).get(own.id.name);
  if (!sent) return [`main.js never shares with ${file}`];
  const reads = names(find(share.body, (n) => n.type === 'ObjectPattern')), gives = names(sent.arguments[0]);
  for (const n of reads) if (!gives.has(n)) out.push(`${file} reads ${n} in share(), main.js does not share it`);
  for (const n of gives) if (!reads.has(n)) out.push(`main.js shares ${n} with ${file}, which does not read it`);
  return out;
}

/** Names used by value where main.js starts a main/ file, but declared (const, let,
 *  class) further down: main.js stops there with an error at every start. */
function earlyHandovers(src) {
  const ast = parse(src), at = new Map(), out = [];
  for (const s of ast.body) {
    if (s.type === 'ClassDeclaration') at.set(s.id.name, s.end);
    if (s.type === 'VariableDeclaration' && s.kind !== 'var') for (const d of s.declarations) for (const n of patternNames(d.id)) at.set(n, d.end);
  }
  for (const { file, call } of starts(ast).calls) (function each(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(each); return; }
    if (/Function/.test(n.type)) return; // read later, when it is called
    if (n.type === 'Identifier' && at.get(n.name) > call.start) out.push(`${n.name} is handed to ${file} at line ${n.loc.start.line}, before it is declared`);
    if (n.type === 'Property') { each(n.value); return; }
    if (n.type === 'MemberExpression') { each(n.object); if (n.computed) each(n.property); return; }
    for (const k of Object.keys(n)) if (k !== 'loc') each(n[k]);
  })(call.arguments[0]);
  return out;
}

/** What main.js hands to a main/ file that is a lib/ or Node module, or a part of one:
 *  the file can load that itself. Electron is not counted: outside the app it is not there. */
function handedModules(src) {
  const ast = parse(src), { calls } = starts(ast), own = new Set(), out = [];
  const { builtinModules } = require('module');
  const isModule = (n) => {
    while (n && n.type === 'MemberExpression') n = n.object;
    const p = n && n.type === 'CallExpression' && n.callee.name === 'require' && (n.arguments[0] || {}).value;
    return !!p && (/^\.\/lib\//.test(p) || builtinModules.includes(p.replace(/^node:/, '')));
  };
  for (const s of ast.body) if (s.type === 'VariableDeclaration') for (const d of s.declarations) if (isModule(d.init)) patternNames(d.id).forEach((n) => own.add(n));
  for (const { file, call } of calls) for (const p of call.arguments[0].properties) {
    if (isModule(p.value) || (p.value.type === 'Identifier' && own.has(p.value.name))) out.push({ file, name: p.key.name || p.key.value });
  }
  return out;
}

module.exports = { parse, uses, undeclared, edges, staleHandovers, staleReturns, starts, unshared, ownerFaults, busyWatchers, interfaceGaps, shareGaps, earlyHandovers, handedModules, shareCalls };

if (require.main === module) {
  const [file, ...rest] = process.argv.slice(2);
  if (/^\d+-\d+$/.test(rest[0] || '')) {
    const [a, b] = rest[0].split('-').map(Number);
    console.log(JSON.stringify(edges(fs.readFileSync(file, 'utf8'), a, b), null, 1));
  } else for (const f of [file, ...rest]) console.log(JSON.stringify({ file: f, undeclared: Object.fromEntries(undeclared(fs.readFileSync(f, 'utf8'))) }));
}
