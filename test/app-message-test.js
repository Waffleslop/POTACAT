#!/usr/bin/env node
'use strict';
// How long a main-window message stays (#1590): lib/app-message.js.
const assert = require('assert');
const M = require('../lib/app-message');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

test('a message stays for the time asked for, and its fade is just as long', () => {
  for (const [opts, ms] of [[{ duration: 12000 }, 12000], [{ warn: true, duration: 30000 }, 30000], [{ duration: 1500 }, 1500]]) {
    const l = M.look(opts);
    assert.deepStrictEqual([l.ms, l.fade], [ms, ms + 'ms']);
  }
});
test('no time asked for: as before', () => {
  for (const o of [undefined, {}, { duration: 0 }]) assert.deepStrictEqual(M.look(o), { className: 'log-toast', ms: 2200, fade: '' });
  assert.deepStrictEqual(M.look({ warn: true }), { className: 'log-toast warn', ms: 2200, fade: '' });
});
test('sticky: until it is clicked, whatever time came with it', () => {
  assert.deepStrictEqual(M.look({ warn: true, sticky: true, duration: 5000 }), { className: 'log-toast warn sticky', ms: 0, fade: '' });
});
test('the slower fade is for an ordinary message that stays longer', () => {
  assert.deepStrictEqual([{ duration: 2200 }, { duration: 4000 }, { long: true }, { warn: true, duration: 4000 }].map((o) => / long/.test(M.look(o).className)), [false, true, true, false]);
});
test('a message from the main process keeps its time, its colour and "until dismissed"', () => {
  assert.deepStrictEqual(M.noticeOptions({ message: 'x' }), { warn: false, sticky: false, keep: false, clears: false, duration: 5000 });
  assert.strictEqual(M.look(M.noticeOptions({ duration: 12000 })).ms, 12000);
  assert.strictEqual(M.look(M.noticeOptions({ warn: true, sticky: true, keep: true, clears: false, duration: 0 })).ms, 0, 'ECHOCAT is not reachable');
});
test('the two ways a sender writes a message both reach the operator, a warning as a warning (#1591)', () => {
  assert.deepStrictEqual(M.notice({ text: 'nobody can hear it', kind: 'warn' }), { text: 'nobody can hear it', kind: 'warn', message: 'nobody can hear it', warn: true });
  assert.deepStrictEqual(M.notice({ message: 'saved', duration: 9 }), { message: 'saved', duration: 9, warn: false });
  for (const d of [null, {}, { message: '' }]) assert.strictEqual(M.notice(d), null);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
