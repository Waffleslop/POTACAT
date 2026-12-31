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
  const n = code.names;
  assert.ok(n.mainHandles.handle.length > 300 && n.mainHandles.on.length > 300 && n.windowsSend.invoke.length > 300 && n.windowsListen.length > 300 && n.echocat.length > 150, 'the messages were read');
  const text = fs.readFileSync(LIST, 'utf8');
  const diff = differences(JSON.parse(text), n);
  assert.strictEqual(diff.length, 0, `${diff.length} message name(s) differ from scripts/message-names.json:\n         ${diff.join('\n         ')}\n       If the change is meant, run: ${UPDATE}\n       and commit scripts/message-names.json with it.`);
  assert.strictEqual(text.replace(/\r\n/g, '\n'), JSON.stringify(n, null, 2) + '\n', `scripts/message-names.json is not as the script writes it (order, spacing). Run: ${UPDATE}`);
  // The one wrapper that attaches a name it is given (main.js cloudBridge); its callers are read.
  assert.strictEqual(code.unread.length, 1, 'an ECHOCAT event name that is not a plain string: ' + code.unread.join(', '));
});

test('it notices a name that is new, lost or renamed, in every list', () => {
  const a = { mainHandles: { handle: ['a'], on: ['b'] }, windowsSend: { invoke: ['a'], send: ['b'] }, windowsListen: ['c'], echocat: ['d'] };
  const copy = () => JSON.parse(JSON.stringify(a));
  assert.deepStrictEqual(differences(a, copy()), []);
  const b = copy(); b.mainHandles.handle.push('new'); b.windowsSend.send = []; b.windowsListen = ['c2']; b.echocat.push('e');
  assert.deepStrictEqual(differences(a, b), [
    "mainHandles.handle: 'new' is in the code and not in the list",
    "windowsSend.send: 'b' is in the list and no longer in the code",
    "windowsListen: 'c2' is in the code and not in the list",
    "windowsListen: 'c' is in the list and no longer in the code",
    "echocat: 'e' is in the code and not in the list",
  ]);
  assert.strictEqual(differences({}, a).length, 6, 'an empty list: every name is new');
});

test('ECHOCAT events are read wherever they are attached', () => {
  const e = echocatEvents("remoteServer.on('a', f); deps.remoteServer.once('b', f); onRemoteServer((rs) => { rs.on('c', f); other.on('no', f); }); onRemoteServer(function (srv) { if (x) srv.on('d', f); });"
    + " cloudBridge('e', f); win.on('no', f); remoteClient.on('no', f); remoteServer.on(name, f); remoteServer.emit('no'); // remoteServer.on('no', f)");
  assert.deepStrictEqual([e.names.sort(), e.unread.length], [['a', 'b', 'c', 'd', 'e'], 1]);
  assert.strictEqual(echocatEvents('onRemoteServer(attach);').unread.length, 1, 'a listener function passed by name cannot be read');
});

console.log(`\nMessage names: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
