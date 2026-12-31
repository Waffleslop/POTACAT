#!/usr/bin/env node
'use strict';
// The names of every message between the windows and the main process, and of
// every ECHOCAT event the main process listens for on the remote server, kept as
// a committed list (scripts/message-names.json). test/message-names-test.js fails
// when the code and the list differ, so a new, renamed or lost message is a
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

/** The lists as the code has them today, each sorted. */
function fromCode(root = ROOT) {
  const { survey } = require('./ipc-messages');
  const s = survey(root);
  const sorted = (it) => [...new Set(it)].sort();
  const kind = (k) => sorted([...s.handled].filter(([, h]) => h.some((x) => x.kind === k)).map(([n]) => n));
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
  return {
    names: {
      mainHandles: { handle: kind('handle'), on: kind('on') },
      windowsSend: { invoke: sorted(s.invoke.keys()), send: sorted(s.send.keys()) },
      windowsListen: sorted(s.listen.keys()),
      echocat: sorted(echocat),
    },
    unread,
  };
}

const LISTS = [['mainHandles', 'handle'], ['mainHandles', 'on'], ['windowsSend', 'invoke'], ['windowsSend', 'send'], ['windowsListen'], ['echocat']];
const pick = (o, keys) => keys.reduce((a, k) => (a == null ? a : a[k]), o) || [];

/** @returns {string[]} one line for each name in the code but not the list, or the other way round */
function differences(listed, code) {
  const out = [];
  for (const keys of LISTS) {
    const a = new Set(pick(listed, keys)), b = new Set(pick(code, keys)), label = keys.join('.');
    for (const n of b) if (!a.has(n)) out.push(`${label}: '${n}' is in the code and not in the list`);
    for (const n of a) if (!b.has(n)) out.push(`${label}: '${n}' is in the list and no longer in the code`);
  }
  return out;
}

module.exports = { echocatEvents, fromCode, differences, UPDATE, LIST };

if (require.main === module) {
  if (!process.execArgv.includes('--expose-internals')) {
    process.exit(require('child_process').spawnSync(process.execPath, ['--expose-internals', __filename, ...process.argv.slice(2)], { stdio: 'inherit' }).status);
  }
  const code = fromCode();
  if (process.argv.includes('--update')) fs.writeFileSync(LIST, JSON.stringify(code.names, null, 2) + '\n');
  const listed = fs.existsSync(LIST) ? JSON.parse(fs.readFileSync(LIST, 'utf8')) : {};
  for (const keys of LISTS) console.log(String(pick(code.names, keys).length).padStart(5), keys.join('.'));
  const diff = differences(listed, code.names);
  for (const d of diff) console.log('- ' + d);
  if (diff.length) console.log(`If the change is meant: ${UPDATE}`);
  if (code.unread.length) console.log('names not read: ' + code.unread.join(', '));
  process.exit(diff.length ? 1 : 0);
}
