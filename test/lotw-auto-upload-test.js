#!/usr/bin/env node
'use strict';
// #155: automatic LoTW upload after logging. Unsent only, 60 s of quiet,
// never two uploads at once, and the one "safe to upload now" rule.
// Run: node test/lotw-auto-upload-test.js
const assert = require('assert');
const A = require('../lib/lotw-auto-upload');

let pass = 0, fail = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

// Fake timers: advance(ms) fires what is due, in order.
function fakeTimers() {
  let now = 0; let seq = 0; const due = new Map();
  return {
    setTimeout(fn, ms) { const id = ++seq; due.set(id, { at: now + ms, fn }); return id; },
    clearTimeout(id) { due.delete(id); },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of due) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
        if (!next) break;
        due.delete(next[0]);
        now = next[1].at;
        await next[1].fn();
        await new Promise((r) => setImmediate(r));
      }
      now = end;
    },
    count() { return due.size; },
  };
}

test('unsentOnly drops records marked sent to LoTW, keeps the rest in order', () => {
  const log = [
    { CALL: 'K1A', LOTW_QSL_SENT: 'Y' },
    { CALL: 'K1B' },
    { CALL: 'K1C', LOTW_QSL_SENT: 'y' },
    { CALL: 'K1D', LOTW_QSL_SENT: 'N' },
    { CALL: '' },
  ];
  assert.deepStrictEqual(A.unsentOnly(log).map((q) => q.CALL), ['K1B', 'K1D']);
});

test('the activation-wait switch is off today (Casey asked, 2026-12-19)', () => {
  assert.strictEqual(A.WAIT_FOR_ACTIVATION_END, false);
});

test('readyForAutoUpload: an unsent QSO at the running park is uploaded while the switch is off', () => {
  const q = { CALL: 'W1AW', MY_SIG_INFO: 'US-0001' };
  assert.strictEqual(A.readyForAutoUpload(q, { activeRefs: ['US-0001'] }), true);
  assert.strictEqual(A.readyForAutoUpload({ ...q, LOTW_QSL_SENT: 'Y' }, { activeRefs: [] }), false);
});

test('readyForAutoUpload with the switch on holds the running park only', () => {
  const ctx = { waitForActivationEnd: true, activeRefs: ['us-0001', 'US-0002'] };
  assert.strictEqual(A.readyForAutoUpload({ CALL: 'W1AW', MY_POTA_REF: 'US-0002,US-0003' }, ctx), false);
  assert.strictEqual(A.readyForAutoUpload({ CALL: 'W1AW', MY_SIG_INFO: 'US-0001' }, ctx), false);
  assert.strictEqual(A.readyForAutoUpload({ CALL: 'W1AW', MY_SIG_INFO: 'US-9999' }, ctx), true, 'an earlier park goes up');
  assert.strictEqual(A.readyForAutoUpload({ CALL: 'W1AW' }, ctx), true, 'a home QSO goes up');
  assert.strictEqual(A.readyForAutoUpload({ CALL: 'W1AW', MY_SIG_INFO: 'US-0001' }, { waitForActivationEnd: true, activeRefs: [] }), true, 'activation ended');
});

test('autoUploadOn: opt-in, and only with LoTW set up', () => {
  assert.strictEqual(A.autoUploadOn({}), false, 'default off');
  assert.strictEqual(A.autoUploadOn({ lotwAutoUpload: true }), false);
  assert.strictEqual(A.autoUploadOn({ lotwAutoUpload: true, lotwEnable: true }), false, 'no Station Location');
  assert.strictEqual(A.autoUploadOn({ lotwAutoUpload: true, lotwEnable: true, lotwStationLocation: 'Home' }), true);
  assert.strictEqual(A.autoUploadOn({ lotwAutoUpload: false, lotwEnable: true, lotwStationLocation: 'Home' }), false);
});

test('quiet timer: runs once, 60 s after the LAST contact', async () => {
  const t = fakeTimers(); let runs = 0;
  const qt = A.createQuietTimer({ run: async () => { runs++; }, timers: t });
  assert.strictEqual(A.QUIET_MS, 60000);
  qt.note();
  await t.advance(50000);
  qt.note(); // a new contact starts the wait again
  await t.advance(50000);
  assert.strictEqual(runs, 0, 'not yet: 50 s after the second contact');
  await t.advance(10000);
  assert.strictEqual(runs, 1);
  await t.advance(600000);
  assert.strictEqual(runs, 1, 'nothing more without a new contact');
});

test('quiet timer: a contact logged during an upload waits for it, then gets its own run', async () => {
  const t = fakeTimers(); let runs = 0; let release;
  const qt = A.createQuietTimer({
    run: () => { runs++; return runs === 1 ? new Promise((r) => { release = r; }) : Promise.resolve(); },
    timers: t,
  });
  qt.note();
  const firing = t.advance(60000);
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(qt.running(), true);
  qt.note();
  assert.strictEqual(t.count(), 0, 'no second upload starts while one runs');
  release();
  await firing;
  assert.strictEqual(qt.pending(), true);
  await t.advance(60000);
  assert.strictEqual(runs, 2);
});

test('quiet timer: run answering retry (a manual upload is running) waits again', async () => {
  const t = fakeTimers(); let runs = 0;
  const qt = A.createQuietTimer({ run: async () => { runs++; return runs === 1 ? 'retry' : null; }, timers: t });
  qt.note();
  await t.advance(60000);
  assert.strictEqual(runs, 1);
  await t.advance(60000);
  assert.strictEqual(runs, 2);
  qt.cancel();
  assert.strictEqual(qt.pending(), false);
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
