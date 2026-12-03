'use strict';
// A SOTA activator who QSYs to another band left the old band's row in the
// table until it aged out of the feed. processSotaSpots kept one spot per
// callsign+band, and because SOTAwatch lists spots newest first, the Map it
// filled in list order kept the OLDEST spot of each band, not the newest.
// lib/sota.js latestSpotPerActivator now keeps each activator's newest spot.
// GitHub #1185. Run: node test/sota-latest-spot-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const { latestSpotPerActivator } = require('../lib/sota');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}

const ROOT = path.join(__dirname, '..');
const spot = (call, time, frequency, summitCode = 'DM/BW-086') =>
  ({ activatorCallsign: call, timeStamp: '2026-12-02T' + time + ':00Z', frequency, summitCode });

test('a QSY to another band replaces the older band (feed order: newest first)', () => {
  // DL/HB9BCK/P on SOTAwatch, 2026-12-02: 60 m, 17 m, 40 m, then 20 m.
  const feed = [
    spot('DL/HB9BCK/P', '12:59', 14.277),
    spot('DL/HB9BCK/P', '12:50', 7.191),
    spot('DL/HB9BCK/P', '12:46', 18.082),
    spot('DL/HB9BCK/P', '12:34', 5.353),
  ];
  const out = latestSpotPerActivator(feed);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].frequency, 14.277);
});

test('the newest spot wins, not the last one in the list', () => {
  // The old callsign+band Map kept 12:11 here; the activator was last
  // spotted at 12:57.
  const feed = [
    spot('HB9CBR/P', '12:57', 18.082),
    spot('HB9CBR/P', '12:56', 21.056),
    spot('HB9CBR/P', '12:12', 7.027),
    spot('HB9CBR/P', '12:11', 7.027),
  ];
  assert.strictEqual(latestSpotPerActivator(feed)[0].timeStamp, '2026-12-02T12:57:00Z');
  // Same answer in oldest-first order.
  assert.strictEqual(latestSpotPerActivator(feed.slice().reverse())[0].timeStamp, '2026-12-02T12:57:00Z');
});

test('a newer spot on another summit replaces the old summit too', () => {
  const out = latestSpotPerActivator([
    spot('G4ABC/P', '14:10', 7.032, 'G/LD-003'),
    spot('G4ABC/P', '11:05', 7.032, 'G/LD-001'),
  ]);
  assert.deepStrictEqual(out.map((s) => s.summitCode), ['G/LD-003']);
});

test('activators are kept apart; the callsign compares case-insensitively', () => {
  const out = latestSpotPerActivator([
    spot('mm0efi/p', '12:51', 14.293),
    spot('DL6GCA/P', '12:58', 10.119),
    spot('MM0EFI/P', '12:42', 7.103),
  ]);
  assert.deepStrictEqual(out.map((s) => s.frequency).sort(), [10.119, 14.293]);
});

test('a spot with a time beats one without; equal times keep the first (feed order)', () => {
  const noTime = { activatorCallsign: 'K1ABC', timeStamp: '', frequency: 7.1 };
  assert.strictEqual(latestSpotPerActivator([noTime, spot('K1ABC', '10:00', 14.06)])[0].frequency, 14.06);
  assert.strictEqual(latestSpotPerActivator([spot('K1ABC', '10:00', 14.06), spot('K1ABC', '10:00', 7.03)])[0].frequency, 14.06);
});

test('spots without a callsign and empty input are ignored', () => {
  assert.deepStrictEqual(latestSpotPerActivator([{ timeStamp: '2026-12-02T10:00:00Z', frequency: 7.1 }]), []);
  assert.deepStrictEqual(latestSpotPerActivator([]), []);
  assert.deepStrictEqual(latestSpotPerActivator(null), []);
});

test('main.js: processSotaSpots keeps the newest spot per activator, no callsign+band Map', () => {
  const main = readSrc(path.join(ROOT, 'main.js'));
  const i = main.indexOf('async function processSotaSpots(');
  assert.ok(i > 0, 'processSotaSpots exists');
  const body = main.slice(i, main.indexOf('\nfunction ', i + 10));
  assert.ok(body.includes('latestSotaSpotPerActivator(withFreq)'), 'filters by frequency first, then keeps the newest');
  assert.ok(!body.includes("s.callsign + '_' + s.band"), 'the per-band dedupe is gone');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
