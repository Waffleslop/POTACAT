#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
/**
 * #1151: on a desktop driving a shack, the Band Scope window's span - / + buttons
 * did nothing: the 'scope-span' IPC went to setScopeSpan() with no local rig.
 * It must go to the shack as a C2S scope-span { spanHz }, like Enable does.
 *
 * Run: node test/remote-scope-span-test.js
 */
const assert = require('assert');
const path = require('path');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
const server = readSrc(path.join(__dirname, '..', 'lib', 'remote-server.js')).replace(/\r\n/g, '\n');

function handlerBody() {
  const i = main.indexOf("ipcMain.on('scope-span'");
  assert.ok(i > 0, "ipcMain.on('scope-span') exists");
  return main.slice(i, main.indexOf('\n  });', i));
}

test('remote mode sends scope-span { spanHz } to the shack when linked', () => {
  const h = handlerBody();
  assert.ok(/isRemoteMode\(\)/.test(h), 'branches on isRemoteMode()');
  assert.ok(/isRemoteLinked\(\)/.test(h), 'checks the link');
  assert.ok(/remoteClient\.sendRaw\(\{ type: 'scope-span', spanHz: /.test(h), 'sends scope-span with spanHz');
  assert.ok(/refuseRemoteNotLinked\(null\)/.test(h), 'refuses when not linked');
});
test('the local path is still setScopeSpan', () => {
  assert.ok(/setScopeSpan\(hz, 'Band Scope window'\)/.test(handlerBody()));
});
test('the shack reads spanHz from a client scope-span', () => {
  assert.ok(/case 'scope-span':[\s\S]{0,400}Number\(msg\.spanHz\)/.test(server));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
