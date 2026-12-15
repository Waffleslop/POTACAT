#!/usr/bin/env node
'use strict';
// Answer Winlink calls when idle (Casey 2026-12-08): the 47 CFR 97.221 check
// (lib/winlink-auto-control.js). Inside a 97.221(b) segment any ARDOP
// bandwidth whose whole signal fits; outside one only 500 Hz or less; never
// 60 m; never outside the operator's licence; 6 m and up allowed.
// Run: node test/winlink-auto-control-test.js

const assert = require('assert');
const A = require('../lib/winlink-auto-control');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message || e)); }
}
const chk = (dialKhz, bwHz, licenseClass = 'us_extra') => A.checkChannel({ dialKhz, bwHz, licenseClass });

test('the segments are 97.221(b) as read 2026-12-07', () => {
  const s = A.SEGMENTS.map((x) => `${x.loKhz}-${x.hiKhz}`);
  assert.deepStrictEqual(s, ['3585-3600', '7100-7105', '10140-10150', '14095-14099.5', '14100.5-14112', '18105-18110', '21090-21100', '24925-24930', '28120-28189']);
});

test('the signal sits 1500 Hz above the dial, bw/2 each side', () => {
  const sp = A.signalSpan(14105, 2000);
  assert.strictEqual(sp.centreKhz, 14106.5);
  assert.strictEqual(sp.loKhz, 14105.5);
  assert.strictEqual(sp.hiKhz, 14107.5);
});

test('inside a segment: 2000 Hz allowed when the whole signal fits', () => {
  const r = chk(14105, 2000);
  assert.strictEqual(r.ok, true, r.why);
  assert.strictEqual(r.rule, 'segment');
  assert.strictEqual(r.segment.band, '20m');
  assert.match(r.why, /97\.221\(b\)/);
});

test('inside a segment: a signal over its edge is refused, with the edge and the widest that fits named', () => {
  // 20 m upper segment 14100.5-14112: dial 14110 at 2000 Hz is 14110.5-14112.5.
  const r = chk(14110, 2000);
  assert.strictEqual(r.ok, false);
  assert.match(r.why, /goes past the edge of the 20m/);
  assert.strictEqual(r.maxBwHz, 1000, '14111-14112 fits at 1000 Hz');
  assert.match(r.why, /Pick 1000 Hz or less/);
  assert.strictEqual(chk(14110, 1000).ok, true);
  assert.strictEqual(chk(14110, 1000).rule, 'segment');
  // 30 m: the segment and the band end together at 10150, so it is the privileges that refuse.
  assert.strictEqual(chk(10147.5, 2000).ok, true);
  assert.strictEqual(chk(10148, 2000).ok, false);
});

test('the 40 m segment is only 5 kHz: 2000 Hz fits only with the dial low enough', () => {
  assert.strictEqual(chk(7100, 2000).ok, true); // 7100.5-7102.5
  assert.strictEqual(chk(7102.5, 2000).ok, true); // 7103-7105, right to the edge
  assert.strictEqual(chk(7103, 2000).ok, false); // 7103.5-7105.5
  assert.strictEqual(chk(7098, 2000).ok, false, 'starts below the segment'); // 7098.5-7100.5
});

test('outside a segment: 500 Hz and 200 Hz allowed, 1000 and 2000 refused', () => {
  for (const bw of [200, 500]) {
    const r = chk(14140, bw); // 20 m data, no segment
    assert.strictEqual(r.ok, true, r.why);
    assert.strictEqual(r.rule, 'narrow');
    assert.match(r.why, /500 Hz or less/);
  }
  for (const bw of [1000, 2000]) {
    const r = chk(14140, bw);
    assert.strictEqual(r.ok, false);
    assert.match(r.why, /only 500 Hz or less/);
  }
});

test('the 20 m gap at 14.100 (the beacon frequency) is not a segment', () => {
  // dial 14098 at 2000 Hz: 14098.5-14100.5 crosses 14099.5-14100.5
  const r = chk(14098, 2000);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(chk(14098, 500).ok, true);
});

test('60 m is never allowed, whatever the bandwidth or class', () => {
  for (const d of [5330.5, 5346.5, 5357, 5371.5, 5403.5]) {
    for (const bw of [200, 500]) {
      const r = chk(d, bw);
      assert.strictEqual(r.ok, false, `${d} ${bw}`);
      assert.match(r.why, /60 m/);
    }
  }
});

test('6 m and up: any bandwidth, inside the data privileges', () => {
  const r = chk(145050, 2000);
  assert.strictEqual(r.ok, true, r.why);
  assert.strictEqual(r.rule, 'vhf');
  assert.strictEqual(chk(50300, 2000).ok, true);
  assert.strictEqual(chk(50050, 500).ok, false, '50.0-50.1 is CW only');
  assert.strictEqual(chk(144050, 500).ok, false, '144.0-144.1 is CW only');
});

test('the licence class decides: General has the 20 m segment, Technician has no 20 m or 40 m data', () => {
  assert.strictEqual(chk(14105, 2000, 'us_general').ok, true);
  const t = chk(14105, 500, 'us_technician');
  assert.strictEqual(t.ok, false);
  assert.match(t.why, /US Technician data privileges/);
  assert.strictEqual(chk(28120, 2000, 'us_technician').ok, true, 'Technician 10 m data, inside the 10 m segment');
  assert.strictEqual(chk(7100, 500, 'us_technician').ok, false, 'Technician 40 m is CW only');
});

test('the whole signal must be inside the privileges, not only the dial', () => {
  // US General 80 m data is 3525-3600: dial 3598 at 500 Hz is 3599.25-3599.75 (in); at 2000 3598.5-3600.5 (out, and past the segment).
  assert.strictEqual(chk(3597, 2000, 'us_general').ok, true); // 3597.5-3599.5 inside 3585-3600
  assert.strictEqual(chk(3599, 2000, 'us_general').ok, false);
});

test('no class, a non-US class or an unverified one: refused with the reason', () => {
  assert.match(chk(14105, 500, 'none').why, /licence class first/);
  assert.match(chk(14105, 500, '').why, /licence class first/);
  const ca = chk(14105, 500, 'ca_honours');
  assert.strictEqual(ca.ok, false);
  assert.match(ca.why, /only against the US rules/);
});

test('bad input: plain reasons, never a throw', () => {
  assert.match(chk(0, 500).why, /dial frequency/);
  assert.match(chk('abc', 500).why, /dial frequency/);
  assert.match(chk(14105, 750).why, /200, 500, 1000 or 2000/);
  assert.doesNotThrow(() => A.checkChannel());
  assert.strictEqual(A.checkChannel(null).ok, false);
});

test('it says which class it checked', () => {
  assert.strictEqual(chk(14105, 500, 'us_extra').classLabel, 'US Extra');
  assert.strictEqual(chk(14105, 500, 'us_general').classLabel, 'US General');
});

test('maxBwHz says the widest bandwidth the channel allows', () => {
  assert.strictEqual(chk(14105, 500).maxBwHz, 2000);
  assert.strictEqual(chk(14140, 500).maxBwHz, 500);
  assert.strictEqual(chk(24925, 500).maxBwHz, 2000); // 24925.5-24927.5 fits the 5 kHz segment
});

test('a grant exists only for a passing channel, and is frozen', () => {
  assert.strictEqual(A.listenGrant({ dialKhz: 14140, bwHz: 2000, licenseClass: 'us_extra' }), null);
  const g = A.listenGrant({ dialKhz: 14105, bwHz: 2000, licenseClass: 'us_extra' });
  assert.ok(g && g.granted);
  assert.ok(Object.isFrozen(g));
});

test('patListenArgs: --listen ardop before the http command, only with a grant that still passes', () => {
  const base = ['--config', 'c.json', '--mbox', 'mb', 'http'];
  const g = A.listenGrant({ dialKhz: 14105, bwHz: 2000, licenseClass: 'us_extra' });
  assert.deepStrictEqual(A.patListenArgs(base, g), ['--config', 'c.json', '--mbox', 'mb', '--listen', 'ardop', 'http']);
  assert.deepStrictEqual(base, ['--config', 'c.json', '--mbox', 'mb', 'http'], 'the base is not changed');
  assert.strictEqual(A.patListenArgs(base, null), null);
  assert.strictEqual(A.patListenArgs(base, {}), null);
  // A forged grant for a channel that fails is refused by the second check.
  assert.strictEqual(A.patListenArgs(base, { granted: true, dialKhz: 14140, bwHz: 2000, licenseClass: 'us_extra' }), null);
  assert.strictEqual(A.patListenArgs(base, { granted: true, dialKhz: 5357, bwHz: 500, licenseClass: 'us_extra' }), null);
  assert.strictEqual(A.patListenArgs(['--config', 'c'], g), null, 'no http command: nothing');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
