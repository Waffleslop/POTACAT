#!/usr/bin/env node
'use strict';
// The names of every message between the windows and the main process, and of
// every ECHOCAT event the main process listens for on the remote server, kept as
// a committed list (scripts/message-names.json). test/message-names-test.js fails
// when the code and the list differ, so a new, renamed or lost message (or a lost
// second listener: each name has its count) is a
// visible line in a pull request.
//   node scripts/message-names.js           what differs between the code and the list
//   node scripts/message-names.js --update  write the list from the code
// Whether each window message is handled exactly once is test/ipc-messages-test.js.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LIST = path.join(__dirname, 'message-names.json');
const UPDATE = 'node scripts/message-names.js --update';
const LISTENS = /^(on|once|addListener|prependListener)$/;

/** ECHOCAT events one main-process file listens for: remoteServer.on('x', ...),
 *  and rs.on('x', ...) inside onRemoteServer((rs) => { ... }). */
function echocatEvents(src) {
  const { each, str } = require('./ipc-messages');
  const { parse } = require('./js-names');
  const names = [], unread = [];
  const listens = (n, holder) => {
    if (n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression' || n.callee.computed || !LISTENS.test(n.callee.property.name)) return;
    const o = n.callee.object;
    const who = o.type === 'Identifier' ? o.name : o.type === 'MemberExpression' && !o.computed ? o.property.name : '';
    if (who !== holder) return;
    const name = str(n.arguments[0]);
    if (name == null) unread.push(n.loc.start.line); else names.push(name);
  };
  each(parse(src), (n) => {
    listens(n, 'remoteServer');
    // Cloud requests are attached through one wrapper (main.js cloudBridge).
    if (n.type === 'CallExpression' && n.callee.name === 'cloudBridge') { const name = str(n.arguments[0]); if (name == null) unread.push(n.loc.start.line); else names.push(name); return; }
    if (n.type !== 'CallExpression' || n.callee.name !== 'onRemoteServer') return;
    const fn = n.arguments[0];
    if (!fn || !/Function/.test(fn.type)) { unread.push(n.loc.start.line); return; }
    const p = fn.params[0];
    if (p && p.type === 'Identifier' && p.name !== 'remoteServer') each(fn.body, (x) => listens(x, p.name));
  });
  return { names, unread };
}

/** The lists as the code has them today, each sorted. A name that is handled or
 *  listened for more than once has its count, so a lost second listener shows. */
function fromCode(root = ROOT) {
  const { survey } = require('./ipc-messages');
  const s = survey(root);
  const counted = (pairs) => { const o = {}; for (const [n, c] of [...pairs].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) if (c > 0) o[n] = (o[n] || 0) + c; return o; };
  const kind = (k) => counted([...s.handled].map(([n, h]) => [n, h.filter((x) => x.kind === k).length]));
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
  const dir = path.join(root, 'main');
  const files = ['main.js', ...(fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort().map((f) => 'main/' + f) : [])];
  const echocat = [], unread = [];
  for (const f of files) {
    const src = read(f);
    if (!/remoteServer/i.test(src)) continue;
    const e = echocatEvents(src);
    echocat.push(...e.names);
    for (const l of e.unread) unread.push(`${f}:${l}`);
  }
  // What each preload script sends and listens for: a name can be in several.
  const preloads = {};
  for (const k of ['invoke', 'send', 'listen']) for (const [n, from] of s[k]) for (const f of from) ((preloads[f] ||= { invoke: [], send: [], listen: [] })[k]).push(n);
  const byFile = {};
  for (const f of Object.keys(preloads).sort()) byFile[f] = { invoke: preloads[f].invoke.sort(), send: preloads[f].send.sort(), listen: preloads[f].listen.sort() };
  return {
    names: {
      mainHandles: { handle: kind('handle'), on: kind('on') },
      preloads: byFile,
      echocat: counted(echocat.map((n) => [n, 1])),
    },
    unread,
  };
}

/** Every entry as 'list: name' -> how many. A list of names counts one each. */
function flat(o, prefix = '', out = new Map()) {
  if (Array.isArray(o)) for (const n of o) out.set(`${prefix}: '${n}'`, (out.get(`${prefix}: '${n}'`) || 0) + 1);
  else for (const [k, v] of Object.entries(o || {})) {
    if (typeof v === 'number') out.set(`${prefix}: '${k}'`, v);
    else flat(v, prefix ? `${prefix}.${k}` : k, out);
  }
  return out;
}

/** @returns {string[]} one line for each name that is in the code but not the list, the
 *  other way round, or there a different number of times */
function differences(listed, code) {
  const a = flat(listed), b = flat(code), out = [];
  for (const [k, n] of b) {
    if (!a.has(k)) out.push(`${k} is in the code and not in the list`);
    else if (a.get(k) !== n) out.push(`${k} is there ${n} time(s) in the code and ${a.get(k)} in the list${n < a.get(k) ? ': a handler or listener was lost' : ''}`);
  }
  for (const k of a.keys()) if (!b.has(k)) out.push(`${k} is in the list and no longer in the code`);
  return out;
}

module.exports = { echocatEvents, fromCode, differences, flat, UPDATE, LIST };

if (require.main === module) {
  if (!process.execArgv.includes('--expose-internals')) {
    process.exit(require('child_process').spawnSync(process.execPath, ['--expose-internals', __filename, ...process.argv.slice(2)], { stdio: 'inherit' }).status);
  }
  const code = fromCode();
  if (process.argv.includes('--update')) fs.writeFileSync(LIST, JSON.stringify(code.names, null, 2) + '\n');
  const listed = fs.existsSync(LIST) ? JSON.parse(fs.readFileSync(LIST, 'utf8')) : {};
  const n = code.names, size = (o) => Object.keys(o).length;
  console.log(`${size(n.mainHandles.handle)} handle, ${size(n.mainHandles.on)} on, ${size(n.preloads)} preload scripts, ${size(n.echocat)} ECHOCAT events (${Object.values(n.echocat).filter((c) => c > 1).length} with more than one listener)`);
  const diff = differences(listed, code.names);
  for (const d of diff) console.log('- ' + d);
  if (diff.length) console.log(`If the change is meant: ${UPDATE}`);
  if (code.unread.length) console.log('names not read: ' + code.unread.join(', '));
  process.exit(diff.length ? 1 : 0);
}
