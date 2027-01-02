#!/usr/bin/env node
'use strict';
const { readSrc, readFileOnly } = require('./_src');
// connectRemote() removes every listener from the old RemoteServer and builds
// a new one. Anything main.js wires onto the server must therefore live
// inside connectRemote() or go through onRemoteServer(), which re-runs on
// every rebuild. A pair-request listener attached once at startup is how a
// fresh install that enabled ECHOCAT after launch got "asking for approval"
// on the mobile device and no window on the desktop until a restart
// (2026-09-26). Run: node test/remote-server-rewire-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
const src = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
const lines = src.split('\n');
const start = lines.findIndex((l) => /^function connectRemote\(\) \{/.test(l));
const end = lines.findIndex((l) => /^function disconnectRemote\(\) \{/.test(l));

console.log('remote server rewire');

test('connectRemote runs every onRemoteServer hook on the new server', () => {
  assert.ok(start > 0 && end > start, 'connectRemote/disconnectRemote not found');
  const body = lines.slice(start, end).join('\n');
  assert.ok(/remoteServer = new RemoteServer\(\);\n\s*serverOwner\.set\(remoteServer\);\n\s*for \(const hook of _remoteServerHooks\)/.test(body));
});

test('no listener or one-time setter is attached to remoteServer outside connectRemote', () => {
  const offenders = [];
  // A main/echocat-*.js file attaches its listeners in one onRemoteServer block whose parameter is
  // named remoteServer, so a handler reads the same there, indentation included, as it did inside connectRemote().
  let inHook = false;
  lines.forEach((l, i) => {
    if (i >= start && i < end) return;
    if (/^onRemoteServer\(\(\/\*\* @type \{RemoteServer\} \*\/ remoteServer\) => \{$/.test(l)) { inHook = true; return; }
    if (inHook) { if (l === '});') inHook = false; return; }
    if (/^\s*\/\//.test(l)) return;
    if (/\bremoteServer\.on\(/.test(l) || /\bremoteServer\.set(PassValidator|PassAuthCallback)\(/.test(l)) {
      offenders.push(`main.js:${i + 1}: ${l.trim()}`);
    }
  });
  assert.deepStrictEqual(offenders, [], 'use onRemoteServer((rs) => rs.on(...)):\n' + offenders.join('\n'));
});

// main/echocat-*.js: handlers moved out of connectRemote(). A hook runs when the server is made, which is
// earlier than the place the handler had in connectRemote(). That changes nothing only while the hook does
// nothing but attach listeners, and no other listener waits for the same event (listeners for one event
// run in the order they were attached).
test('a main/echocat file only attaches listeners, each for an event nobody else listens for', () => {
  const dir = path.join(__dirname, '..', 'main');
  const files = fs.readdirSync(dir).filter((f) => /^echocat-.*\.js$/.test(f));
  assert.ok(files.length >= 16, 'main/echocat-*.js not found');
  for (const f of files) {
    const ls = readFileOnly(path.join(dir, f)).split('\n');
    const a = ls.indexOf('onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {');
    const z = ls.indexOf('});', a);
    assert.ok(a > 0 && z > a, f + ': one onRemoteServer((/** @type {RemoteServer} */ remoteServer) => { ... }); block');
    assert.strictEqual(ls.filter((l) => /\bonRemoteServer\(/.test(l) && !/^\s*\/\//.test(l)).length, 1, f + ': one block');
    const names = [];
    // The Cloud account answers through one wrapper, which attaches the listener it is given and nothing else.
    const w = ls.indexOf('  const cloudBridge = (event, handler) => {');
    const wEnd = w < 0 ? -1 : ls.indexOf('  };', w);
    if (w >= 0) assert.ok(f === 'echocat-cloud-account.js' && ls[w + 1] === '    remoteServer.on(event, async (...args) => {' && ls[wEnd - 1] === '    });' && ls.slice(w + 2, wEnd - 1).every((l) => /^ {6}/.test(l)), f + ': the wrapper only attaches');
    for (const [i, l] of ls.slice(a + 1, z).entries()) {
      if (a + 1 + i === w || (w >= 0 && a + 1 + i === wEnd)) continue;
      if (l === '' || /^ {3}/.test(l) || /^ {2}(\/\/|\}\);$)/.test(l)) continue; // inside a handler, its last line, or a comment
      const m = (w >= 0 ? /^ {2}(?:remoteServer\.on|cloudBridge)\('([^']+)', / : /^ {2}remoteServer\.on\('([^']+)', /).exec(l);
      assert.ok(m, `${f}: the block holds handlers only, found: ${l}`);
      names.push(m[1]);
    }
    assert.ok(names.length, f + ': no handler');
    for (const n of names) {
      const hits = src.split('\n').filter((l) => new RegExp(`\\b((remoteServer|rs)\\.on|cloudBridge)\\('${n}'`).test(l) && !/^\s*\/\//.test(l));
      assert.strictEqual(hits.length, 1, `${f}: '${n}' has ${hits.length} listeners in the main process`);
    }
  }
});

test('pairing, Guest Pass and VFO lock are wired through onRemoteServer', () => {
  assert.ok(/onRemoteServer\(\(rs\) => \{\n\s*rs\.on\('pair-request'/.test(src), 'pair-request');
  assert.ok(/onRemoteServer\(\(rs\) => \{\n(\s*\/\/[^\n]*\n|\s*if \(rs\.setLeaseCall\)[^\n]*\n)*\s*rs\.setPassValidator\(/.test(src), 'pass validator');
  assert.ok(/rs\.setPassAuthCallback\(/.test(src), 'pass auth callback');
  assert.ok(/rs\.on\('vfo-set-lock'/.test(src), 'vfo lock');
});

test('onRemoteServer applies to the current server immediately and to later ones', () => {
  const m = src.match(/const _remoteServerHooks = \[\];\nfunction onRemoteServer\(fn\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'registry not found');
  // eslint-disable-next-line no-new-func
  const make = new Function('let remoteServer = null;\n' + m[0] +
    '\nreturn { on: onRemoteServer, hooks: _remoteServerHooks, set: (s) => { remoteServer = s; } };');
  const r = make();
  const seen = [];
  r.set('A');
  r.on((s) => seen.push(s));
  r.hooks.forEach((h) => h('B')); // what connectRemote does on a rebuild
  assert.deepStrictEqual(seen, ['A', 'B']);
});

// The owner of the server is told before the hooks run, so a hook and what it calls find the files in main/
// on the new server. Run here: the lines of connectRemote() that make the server, with a real owner.
test('a new server reaches its owner first, then every hook, in the order they were added', () => {
  const made = lines.slice(start, end).join('\n').match(/ {2}remoteServer = new RemoteServer\(\);\n[\s\S]*?\n {2}\}\n/);
  const registry = src.match(/const _remoteServerHooks = \[\];\nfunction onRemoteServer\(fn\) \{[\s\S]*?\n\}/);
  assert.ok(made && registry, 'not found');
  const seen = [], serverOwner = require('../lib/owned-value').ownedValue();
  let n = 0, reader = null;
  serverOwner.watch((s) => { reader = s; });
  // eslint-disable-next-line no-new-func
  const r = new Function('RemoteServer', 'serverOwner', 'sendCatLog', `let remoteServer = null;\n${registry[0]}
    return { onRemoteServer, connect() { ${made[0]} } };`)(function RemoteServer() { this.n = ++n; }, serverOwner, () => { seen.push('failed'); });
  r.onRemoteServer((s) => { seen.push('first ' + s.n + (reader === s)); });
  r.onRemoteServer(() => { throw new Error('a hook that fails'); });
  r.onRemoteServer((s) => { seen.push('last ' + s.n + (reader === s)); });
  r.connect(); r.connect();
  assert.deepStrictEqual(seen, ['first 1true', 'failed', 'last 1true', 'first 2true', 'failed', 'last 2true']);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
