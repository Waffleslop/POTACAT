#!/usr/bin/env node
'use strict';
// scripts/message-names.json lists every message name between the windows and
// the main process, and every ECHOCAT event the main process listens for. This
// fails when the code and the list differ, so a change to that surface is a
// line in the pull request. Meant the change? `node scripts/message-names.js --update`.
if (!process.execArgv.includes('--expose-internals')) {
  process.exit(require('child_process').spawnSync(process.execPath, ['--expose-internals', __filename], { stdio: 'inherit' }).status);
}
const assert = require('assert');
const fs = require('fs');
const { fromCode, differences, echocatEvents, UPDATE, LIST } = require('../scripts/message-names');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

test('the message names in the code are the committed list', () => {
  const code = fromCode();
  const n = code.names, size = (o) => Object.keys(o).length;
  assert.ok(size(n.mainHandles.handle) > 300 && size(n.mainHandles.on) > 300 && n.preloads['preload.js'].invoke.length > 200 && n.preloads['preload.js'].listen.length > 150 && size(n.preloads) > 1 && size(n.echocat) > 150, 'the messages were read');
  assert.ok(n.echocat['client-disconnected'] > 1, 'an event with two listeners has its count');
  const text = fs.readFileSync(LIST, 'utf8');
  const diff = differences(JSON.parse(text), n);
  assert.strictEqual(diff.length, 0, `${diff.length} message name(s) differ from scripts/message-names.json:\n         ${diff.join('\n         ')}\n       If the change is meant, run: ${UPDATE}\n       and commit scripts/message-names.json with it.`);
  assert.strictEqual(text.replace(/\r\n/g, '\n'), JSON.stringify(n, null, 2) + '\n', `scripts/message-names.json is not as the script writes it (order, spacing). Run: ${UPDATE}`);
  // The one wrapper that attaches a name it is given (main.js cloudBridge); its callers are read.
  assert.strictEqual(code.unread.length, 1, 'an ECHOCAT event name that is not a plain string: ' + code.unread.join(', '));
});

test('it notices a name that is new, lost or renamed, in every list', () => {
  const a = { mainHandles: { handle: { a: 1 }, on: { b: 1 } }, preloads: { 'preload.js': { invoke: ['a'], send: ['b'], listen: ['c'] }, 'preload-x.js': { invoke: [], send: ['b'], listen: ['c'] } }, echocat: { d: 2 } };
  const copy = () => JSON.parse(JSON.stringify(a));
  assert.deepStrictEqual(differences(a, copy()), []);
  const b = copy(); b.mainHandles.handle.new = 1; b.preloads['preload.js'].send = []; b.preloads['preload-x.js'].listen = ['c2']; b.echocat.e = 1;
  assert.deepStrictEqual(differences(a, b), [
    "mainHandles.handle: 'new' is in the code and not in the list",
    "preloads.preload-x.js.listen: 'c2' is in the code and not in the list",
    "echocat: 'e' is in the code and not in the list",
    "preloads.preload.js.send: 'b' is in the list and no longer in the code",
    "preloads.preload-x.js.listen: 'c' is in the list and no longer in the code",
  ], 'a name lost from one preload shows though another still has it');
  assert.strictEqual(differences({}, a).length, 8, 'an empty list: every name is new');
});

test('one of two listeners for the same event lost: the names are the same, the count is not', () => {
  const two = "onRemoteServer((rs) => { rs.on('client-disconnected', a); });\nfunction connectRemote() { remoteServer.on('client-disconnected', b); remoteServer.on('other', c); }";
  const one = two.replace("remoteServer.on('client-disconnected', b); ", '');
  const count = (src) => { const o = {}; for (const n of echocatEvents(src).names) o[n] = (o[n] || 0) + 1; return { echocat: o }; };
  assert.deepStrictEqual(count(two).echocat, { 'client-disconnected': 2, other: 1 });
  assert.deepStrictEqual(Object.keys(count(one).echocat), Object.keys(count(two).echocat), 'as a set of names nothing changed');
  assert.deepStrictEqual(differences(count(two), count(one)), ["echocat: 'client-disconnected' is there 1 time(s) in the code and 2 in the list: a handler or listener was lost"]);
  assert.deepStrictEqual(differences(count(one), count(two)), ["echocat: 'client-disconnected' is there 2 time(s) in the code and 1 in the list"]);
});

test('ECHOCAT events are read wherever they are attached', () => {
  const e = echocatEvents("remoteServer.on('a', f); deps.remoteServer.once('b', f); onRemoteServer((rs) => { rs.on('c', f); other.on('no', f); }); onRemoteServer(function (srv) { if (x) srv.on('d', f); });"
    + " cloudBridge('e', f); win.on('no', f); remoteClient.on('no', f); remoteServer.on(name, f); remoteServer.emit('no'); // remoteServer.on('no', f)");
  assert.deepStrictEqual([e.names.sort(), e.unread.length], [['a', 'b', 'c', 'd', 'e'], 1]);
  assert.strictEqual(echocatEvents('onRemoteServer(attach);').unread.length, 1, 'a listener function passed by name cannot be read');
});

console.log(`\nMessage names: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
