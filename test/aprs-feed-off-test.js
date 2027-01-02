#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// #1162: the APRS-IS switch remembers Off (settings.aprsFeedOn, per profile,
// a missing value means On), the window's open does not start a feed the
// operator turned off, and a confirmed radio beacon does not turn it back on.
// The ECHOCAT device subscribe path is unchanged. Nothing transmits.
// Run: node test/aprs-feed-off-test.js
'use strict';
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const E = require('../lib/aprs-echocat');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
}
function fakeTimers() {
  let t = 1000000;
  return { now: () => t, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 2, clearInterval() {}, advance(ms) { t += ms; } };
}
function rig(extra) {
  const t = fakeTimers();
  let on = false;
  const calls = [];
  const c = E.createController(Object.assign({
    timers: t, now: t.now,
    startFeed: () => { on = true; calls.push('startFeed'); },
    stopFeed: () => { on = false; calls.push('stopFeed'); },
    feedRunning: () => on,
    windowOpen: () => false,
    getState: () => ({ beacon: { rf: { ready: true } } }),
    sendState() {}, sendStations() {}, setWatch() {}, ownLogin: () => 'K3SBP-10', heardChanged() {},
  }, extra || {}));
  return { c, calls, feed: () => on };
}

console.log('the beacon watch');
test('no feedWanted hook: a beacon still starts the feed (unchanged)', () => {
  const r = rig();
  assert.strictEqual(r.c.beaconSent('K3SBP-1'), true);
  assert.strictEqual(r.feed(), true);
});
test('feed wanted (On): a beacon starts the feed', () => {
  const r = rig({ feedWanted: () => true });
  r.c.beaconSent('K3SBP-1');
  assert.strictEqual(r.feed(), true);
});
test('feed Off: a beacon does not start the feed, the heard-watch itself still runs', () => {
  const r = rig({ feedWanted: () => false });
  assert.strictEqual(r.c.beaconSent('K3SBP-1'), true);
  assert.strictEqual(r.feed(), false);
  assert.ok(!r.calls.includes('startFeed'));
});
test('feed Off: a device subscribing still gets its feed (out of scope, unchanged)', () => {
  const r = rig({ feedWanted: () => false });
  r.c.subscribe('ph', { on: true });
  assert.strictEqual(r.feed(), true);
});

console.log('\nmain.js wiring');
const main = readSrc(path.join(__dirname, '..', 'main.js'));
test('the default is On: only an explicit false means Off', () => {
  assert.ok(/feedWanted: \(\) => settings\.aprsFeedOn !== false/.test(main));
});
test('the window open honours Off and shows the switch Off', () => {
  const ready = main.slice(main.indexOf("ipcMain.on('aprs-ready'"), main.indexOf("ipcMain.on('aprs-beacon-get'"));
  assert.ok(/settings\.aprsFeedOn !== false\) aprsInternetFeed\.start\(\)/.test(ready), 'starts only when On');
  assert.ok(/else if \(!aprsInternetFeed\.running\(\)\) aprsWinSend\('aprs-status', \{ state: 'stopped' \}\)/.test(ready), 'Off: the card shows stopped');
});
test('the switch saves its position per profile (not a GLOBAL key)', () => {
  const h = main.slice(main.indexOf("ipcMain.on('aprs-feed-set'"), main.indexOf("ipcMain.handle('flex-gps-get'"));
  assert.ok(/settings\.aprsFeedOn = !!on;[^\n]*\s*saveSettings\(settings\);/.test(h));
  const g = main.slice(main.indexOf('const GLOBAL_KEYS'), main.indexOf(']);', main.indexOf('const GLOBAL_KEYS')));
  assert.ok(!g.includes('aprsFeedOn'));
});
test('registered in scripts/run-tests.js', () => {
  assert.ok(readSrc(path.join(__dirname, '..', 'scripts', 'run-tests.js')).includes("'test/aprs-feed-off-test.js'"));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
