#!/usr/bin/env node
'use strict';
// Every message the windows send is handled in the main process, once, by the
// right kind of handler. Two ipcMain.handle calls for one name throw at launch;
// a lost one is a button that does nothing. `node --expose-internals
// scripts/ipc-messages.js` prints the whole list.
if (!process.execArgv.includes('--expose-internals')) {
  process.exit(require('child_process').spawnSync(process.execPath, ['--expose-internals', __filename], { stdio: 'inherit' }).status);
}
const assert = require('assert');
const path = require('path');
const { survey, problems, handlers, preload } = require('../scripts/ipc-messages');

const KNOWN = {
  unhandled: ['jtcat-qso-state-update'], // preload.js sendJtcatQsoState, a leftover: nothing in main listens
  neverSent: ['modem-bridge-port'], // the preload's own name for a port it opens
};

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

test('every message between the windows and the main process is handled exactly once', () => {
  const s = survey(path.join(__dirname, '..'));
  assert.ok(s.handled.size > 600 && s.invoke.size > 300 && s.listen.size > 300, 'the messages were read');
  assert.deepStrictEqual(problems(s, KNOWN), []);
  // The handleCatTest wrapper, and the two places that emit a name from a list
  // (a window's call relayed from the other PC; the windows open at last quit).
  assert.strictEqual(s.unread.length, 3, 'a name that is not a plain string: ' + s.unread.join(', '));
  assert.ok(s.emitted.has('tx-drive-set') && s.emitted.has('rx-level-set'), 'what main.js sends itself is checked too');
});

test('it notices a handler that is lost, doubled, or of the wrong kind', () => {
  const s = (src) => {
    const handled = new Map();
    for (const x of handlers(src).out) (handled.get(x.name) || handled.set(x.name, []).get(x.name)).push({ kind: x.kind, at: 'x:' + x.line });
    const p = preload("ipcRenderer.invoke('a'); ipcRenderer.send('b'); ipcRenderer.on('c', f);");
    const m = (set) => new Map([...set].map((n) => [n, ['p']]));
    return problems({ handled, invoke: m(p.invoke), send: m(p.send), listen: m(p.listen), said: new Set(['c']) });
  };
  assert.deepStrictEqual(s("ipcMain.handle('a', f); ipcMain.on('b', f); // ipcMain.handle('a', f)"), []);
  assert.ok(/'a' is handled 2 times/.test(s("ipcMain.handle('a', f); ipcMain.handle('a', f); ipcMain.on('b', f)")[0]));
  assert.ok(/'b' .*no handler/.test(s("ipcMain.handle('a', f)")[0]));
  const h = handlers("deps.ipcMain.handle('a', f); electron.ipcMain['on']('b', f); ipcMain.emit('c'); const { handle } = ipcMain; ipcMain.on(x, f)");
  assert.deepStrictEqual([h.out.map((x) => x.kind + ' ' + x.name), h.emitted.length, h.unread.length], [['handle a', 'on b'], 1, 2]);
  assert.ok(/'c' .*no handler/.test(problems({ handled: new Map(), emitted: new Map([['c', ['main.js:1']]]), invoke: new Map(), send: new Map(), listen: new Map() })[0]));
  assert.ok(/'a' is sent with invoke/.test(s("ipcMain.on('a', f); ipcMain.on('b', f)")[0]));
});

console.log(`\nWindow messages: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
