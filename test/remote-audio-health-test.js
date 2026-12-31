#!/usr/bin/env node
'use strict';
// main/remote-audio-health.js, started as the app starts it, with fakes: what
// the audio window's report tells the phone, and what the status push reads.
const assert = require('assert');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

function station() {
  const s = { on: new Map(), sent: [], log: [], pushes: 0, squelch: false, server: null };
  s.newServer = () => { s.server = { running: true, sendToClient: (m) => s.sent.push(m) }; return s.server; };
  s.newServer();
  s.health = require('../main/remote-audio-health')({
    ipcMain: { on: (name, fn) => { assert.ok(!s.on.has(name), name + ' twice'); s.on.set(name, fn); } },
    getRemoteServer: () => s.server,
    sendCatLog: (m) => s.log.push(m),
    audioSilenceIsSquelch: () => s.squelch,
    broadcastRemoteRadioStatus: () => { s.pushes++; },
  });
  s.health.register();
  s.report = (state) => s.on.get('remote-audio-health')(null, state);
  return s;
}

test('it listens for one message, and audio is good until a report says otherwise', () => {
  const s = station();
  assert.deepStrictEqual([...s.on.keys()], ['remote-audio-health']);
  assert.strictEqual(s.health.isSilent(), false);
});

test('silence is told to the phone once, with its reason and start time, and the status is pushed', () => {
  const s = station();
  const before = Date.now();
  s.report({ silent: true, reason: 'peak-zero' });
  assert.strictEqual(s.health.isSilent(), true);
  assert.strictEqual(s.sent.length, 1);
  assert.strictEqual(s.sent[0].type, 'audio-health');
  assert.strictEqual(s.sent[0].ok, false);
  assert.strictEqual(s.sent[0].reason, 'peak-zero');
  assert.ok(s.sent[0].since >= before);
  assert.strictEqual(s.pushes, 1);
  s.report({ silent: true, reason: 'peak-zero' });
  assert.strictEqual(s.sent.length, 1, 'the same answer again tells nobody');
  assert.strictEqual(s.pushes, 1);
});

test('recovery is told too', () => {
  const s = station();
  s.report({ silent: true });
  s.report({ silent: false });
  assert.strictEqual(s.health.isSilent(), false);
  assert.deepStrictEqual(s.sent[1], { type: 'audio-health', ok: true });
  assert.strictEqual(s.sent[0].reason, 'peak-zero', 'a report with no reason is sent as peak-zero');
  assert.ok(s.log.some((l) => /OK \(recovered\)/.test(l)));
});

test('FM with the squelch closed is not a fault: nothing is sent, and it is logged once', () => {
  const s = station();
  s.squelch = true;
  s.report({ silent: true, reason: 'peak-zero' });
  s.report({ silent: true, reason: 'peak-zero' });
  assert.strictEqual(s.health.isSilent(), false);
  assert.deepStrictEqual(s.sent, []);
  assert.strictEqual(s.log.filter((l) => /squelch closed/.test(l)).length, 1);
});

test('reset forgets an old silence, so the next audio window can report it again', () => {
  const s = station();
  s.report({ silent: true });
  s.health.reset();
  assert.strictEqual(s.health.isSilent(), false);
  s.report({ silent: true });
  assert.strictEqual(s.sent.length, 2);
});

test('it uses the server there is now, and none is no error', () => {
  const s = station();
  const first = s.sent;
  s.server = null;
  s.report({ silent: true });
  assert.strictEqual(s.health.isSilent(), true);
  assert.strictEqual(first.length, 0);
  s.newServer();
  s.report({ silent: false });
  assert.deepStrictEqual(s.sent, [{ type: 'audio-health', ok: true }]);
  s.server.running = false;
  s.report({ silent: true });
  assert.strictEqual(s.sent.length, 1, 'a stopped server is sent nothing');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
