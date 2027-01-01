#!/usr/bin/env node
'use strict';
// Every message name between the windows and the main process, and whether each
// is handled exactly once. Used by test/ipc-messages-test.js; run it alone to
// print the list:
//   node --expose-internals scripts/ipc-messages.js
const fs = require('fs');
const path = require('path');
const { parse } = require('./js-names');

function each(node, f) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((x) => each(x, f)); return; }
  if (typeof node.type === 'string') f(node);
  for (const k of Object.keys(node)) if (k !== 'loc' && k !== 'type' && node[k] && typeof node[k] === 'object') each(node[k], f);
}
const str = (n) => (n && n.type === 'Literal' && typeof n.value === 'string' ? n.value
  : n && n.type === 'TemplateLiteral' && !n.expressions.length ? n.quasis[0].value.cooked : null);

/** Handlers in one main-process file: [{ kind: 'handle'|'on', name, line }], and
 *  the lines where the name is not a plain string. */
function handlers(src) {
  const out = [], unread = [], emitted = [];
  each(parse(src), (n) => {
    // const { handle } = ipcMain would hide every handler registered with it
    if (n.type === 'VariableDeclarator' && n.id.type === 'ObjectPattern' && n.init && /^ipcMain$/i.test(n.init.name || (n.init.property || {}).name || '')) unread.push(n.loc.start.line);
    if (n.type !== 'CallExpression') return;
    const c = n.callee, line = n.loc.start.line;
    // The radio tests register through one wrapper (main.js handleCatTest).
    if (c.type === 'Identifier' && c.name === 'handleCatTest' && str(n.arguments[0])) { out.push({ kind: 'handle', name: str(n.arguments[0]), line }); return; }
    if (c.type !== 'MemberExpression') return;
    const holder = c.object.type === 'MemberExpression' ? c.object.property : c.object; // ipcMain.on, deps.ipcMain.on
    if (!/^ipcMain$/i.test(holder.name || holder.value || '')) return;
    const m = c.computed ? str(c.property) : c.property.name;
    if (m === 'emit') { if (str(n.arguments[0])) emitted.push({ name: str(n.arguments[0]), line }); else unread.push(line); return; }
    if (!/^(handle|handleOnce|on|once|addListener)$/.test(m)) return;
    const name = str(n.arguments[0]);
    if (name == null) unread.push(line);
    else out.push({ kind: /^handle/.test(m) ? 'handle' : 'on', name, line, noop: !n.arguments[1] || n.arguments[1].value === null });
  });
  return { out, unread, emitted };
}

/** What a preload script sends and listens for. */
function preload(src) {
  const invoke = new Set(), send = new Set(), listen = new Set();
  each(parse(src), (n) => {
    if (n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression' || n.callee.object.name !== 'ipcRenderer') return;
    const m = n.callee.property.name, name = str(n.arguments[0]);
    if (name == null) return;
    if (m === 'invoke') invoke.add(name); else if (m === 'send' || m === 'sendSync') send.add(name); else if (m === 'on' || m === 'once') listen.add(name);
  });
  return { invoke, send, listen };
}

function strings(src) { const s = new Set(); each(parse(src), (n) => { const v = str(n); if (v != null) s.add(v); }); return s; }

/** @returns {{ handled: Map<string, {kind, at}[]>, unread: string[], invoke, send, listen: Map<string,string[]>, said: Set<string> }} */
function survey(root) {
  const js = (d) => (fs.existsSync(path.join(root, d)) ? fs.readdirSync(path.join(root, d)).filter((f) => f.endsWith('.js')).map((f) => path.posix.join(d, f)) : []);
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
  const handled = new Map(), unread = [], said = new Set(), emitted = new Map();
  for (const f of ['main.js', ...js('main'), ...js('lib')]) {
    const src = read(f);
    if (/^\s*export\s/m.test(src)) continue; // an ES module: page code
    if (/ipcmain/i.test(src)) {
      const h = handlers(src);
      for (const x of h.out) { if (x.noop) continue; (handled.get(x.name) || handled.set(x.name, []).get(x.name)).push({ kind: x.kind, at: `${f}:${x.line}` }); }
      for (const x of h.emitted) (emitted.get(x.name) || emitted.set(x.name, []).get(x.name)).push(`${f}:${x.line}`);
      for (const l of h.unread) unread.push(`${f}:${l}`);
    }
    strings(src).forEach((x) => said.add(x));
  }
  const maps = { invoke: new Map(), send: new Map(), listen: new Map() };
  for (const f of js('.').filter((x) => /^preload.*\.js$/.test(x))) {
    const p = preload(read(f));
    for (const k of Object.keys(maps)) for (const n of p[k]) (maps[k].get(n) || maps[k].set(n, []).get(n)).push(f);
  }
  return { handled, unread, emitted, ...maps, said };
}

/** @returns {string[]} what is wrong with the messages; empty when all is well */
function problems(s, known = {}) {
  const bad = [];
  const skip = (list, n) => (known[list] || []).includes(n);
  for (const [n, h] of s.handled) if (h.length > 1) bad.push(`'${n}' is handled ${h.length} times: ${h.map((x) => x.at).join(', ')}`);
  // emitted: main.js calling its own handler (ipcMain.emit), which fails without a word when it is gone
  for (const [k, want] of [['invoke', 'handle'], ['send', 'on'], ['emitted', 'on']]) {
    for (const [n, from] of s[k] || []) {
      const h = s.handled.get(n);
      if (!h) { if (!skip('unhandled', n)) bad.push(`'${n}' (${from.join(', ')}) has no handler in the main process`); }
      else if (!h.some((x) => x.kind === want)) bad.push(`'${n}' is sent with ${k} (${from.join(', ')}) but handled with ipcMain.${h[0].kind} at ${h[0].at}`);
    }
  }
  for (const [n, from] of s.listen) if (!s.said.has(n) && !skip('neverSent', n)) bad.push(`'${n}' is listened for (${from.join(', ')}) but the main process never says it`);
  return bad;
}

module.exports = { handlers, preload, survey, problems, each, str };

if (require.main === module) {
  const s = survey(path.join(__dirname, '..'));
  for (const [n, h] of [...s.handled].sort()) console.log(`${h[0].kind.padEnd(6)} ${n}  ${h.map((x) => x.at).join(', ')}`);
  console.log(`${s.handled.size} messages handled; ${s.listen.size} sent to windows`);
  for (const b of problems(s)) console.log('- ' + b);
  if (s.unread.length) console.log('names not read: ' + s.unread.join(', '));
}
