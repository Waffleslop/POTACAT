#!/usr/bin/env node
'use strict';
// GitHub #250 step 2: the UK Foundation, Intermediate and Full classes.
// Casey, 2026-11-08: a new class is FILTER-ONLY (it hides spots and draws its
// bands) until a licensee in that country checks the table; it never refuses a
// key-down. Power limits are information only.
// The tables come from Ofcom's licence schedule (OFW611 Schedule 1, Tables A-C),
// read from the RSGB exam booklets that reproduce it; see lib/privileges.js.
// Run: node test/uk-licence-classes-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const P = require('../lib/privileges');
const { pointAllowed } = require('../lib/atu-wizard');
const { PassEnforcement } = require('../lib/pass-enforcement');
const ScopeOverlay = require('../lib/scope-overlay');
const SetupTestFreq = require('../lib/setup-test-freq');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}

const UK = ['uk_foundation', 'uk_intermediate', 'uk_full'];
const inside = (cls, khz) => !P.isOutOfPrivilege(khz, 'FT8', cls);

console.log('UK licence classes (#250)');

test('the three UK classes exist, GB, unverified, each citing its Schedule 1 table', () => {
  const table = { uk_foundation: 'Table A', uk_intermediate: 'Table B', uk_full: 'Table C' };
  for (const k of UK) {
    const c = P.CLASSES[k];
    assert.ok(c, k);
    assert.strictEqual(c.country, 'GB', k);
    assert.strictEqual(c.verified, false, k + ' stays filter-only until a UK licensee checks it');
    assert.strictEqual(P.isVerified(k), false, k);
    assert.ok(/OFW611 Schedule 1/.test(c.source) && c.source.includes(table[k]), k + ' source: ' + c.source);
    assert.ok(c.ranges.every(([, , m]) => m === 'all'), k + ': Ofcom sets bands and power, not mode segments');
    assert.ok(Array.isArray(c.power) && c.power.length, k + ' power rows');
  }
  assert.deepStrictEqual(UK.map((k) => P.CLASS_LABELS[k]), ['UK Foundation', 'UK Intermediate', 'UK Full']);
});

test('the source rows are in order and do not overlap', () => {
  for (const k of UK) {
    const rows = P.CLASSES[k].power;
    for (let i = 0; i < rows.length; i++) {
      assert.ok(rows[i][0] < rows[i][1], `${k} row ${i}`);
      if (i) assert.ok(rows[i][0] >= rows[i - 1][1], `${k} row ${i} overlaps the one before`);
    }
  }
});

test('every point of every Schedule 1 row is inside the class; ranges add nothing between rows', () => {
  for (const k of UK) {
    const rows = P.CLASSES[k].power;
    for (const [lo, hi] of rows) for (const f of [lo, (lo + hi) / 2, hi]) assert.ok(inside(k, f), `${k} ${f}`);
    for (let i = 1; i < rows.length; i++) {
      if (rows[i][0] > rows[i - 1][1]) {
        const gap = (rows[i - 1][1] + rows[i][0]) / 2;
        assert.ok(!inside(k, gap), `${k}: the gap at ${gap} kHz is outside`);
      }
    }
  }
});

test('Foundation is inside Intermediate, Intermediate inside Full (each row)', () => {
  const within = (a, b) => P.CLASSES[a].power.every(([lo, hi]) => inside(b, lo) && inside(b, hi) && inside(b, (lo + hi) / 2));
  assert.ok(within('uk_foundation', 'uk_intermediate'));
  assert.ok(within('uk_intermediate', 'uk_full'));
});

// Spot checks straight from the schedule.
const CASES = [
  // [kHz, foundation, intermediate, full]
  [137, true, true, true],
  [475, false, false, true],          // 630 m: Full only
  [1840, true, true, true],
  [3573, true, true, true],
  [3850, false, false, false],        // UK 80 m ends at 3800
  [5357, false, false, true],         // 60 m: Full only, channels
  [5330, false, false, false],        // between the 5313-5323 and 5333-5338 channels
  [5380, false, false, true],
  [7074, true, true, true],
  [7199, true, true, true],
  [7250, false, false, false],        // UK 40 m ends at 7200
  [10136, true, true, true],
  [14010, true, true, true],
  [14350, true, true, true],
  [14351, false, false, false],
  [18100, true, true, true],
  [21074, true, true, true],
  [24915, true, true, true],
  [28074, true, true, true],
  [50313, true, true, true],
  [51500, true, true, true],
  [53000, false, false, false],       // UK 6 m ends at 52 MHz
  [70200, true, true, true],
  [144174, true, true, true],
  [147000, false, false, false],      // UK 2 m ends at 146 MHz
  [432174, true, true, true],
  [1296200, false, true, true],       // 23 cm: not Foundation
  [2320000, false, true, true],
  [2400100, true, true, true],        // 2.4 GHz: Foundation since 21 Feb 2024
  [3400100, false, true, true],
  [5760000, true, true, true],
  [5840000, false, true, true],       // 5830-5850: not Foundation
  [10368000, true, true, true],
  [24048000, false, true, true],
];
test('spot checks against the schedule (in = shown, out = hidden by the spot filter)', () => {
  for (const [khz, ...want] of CASES) {
    UK.forEach((k, i) => assert.strictEqual(inside(k, khz), want[i], `${k} at ${khz} kHz`));
  }
});

test('mode never matters for a UK class: SSB in the CW end of 20 m is not hidden (Full)', () => {
  for (const m of ['CW', 'SSB', 'USB', 'LSB', 'FT8', 'RTTY', 'AM', 'FM']) {
    assert.strictEqual(P.isOutOfPrivilege(14010, m, 'uk_full'), false, m);
    assert.strictEqual(P.isOutOfPrivilege(7250, m, 'uk_full'), true, m);
  }
});

test('power is carried as the licence states it (information only)', () => {
  const want = [
    ['uk_foundation', 14074, '25 W'], ['uk_foundation', 432200, '25 W'], ['uk_foundation', 430500, '25 W ERP'],
    ['uk_foundation', 2400100, '2 W'], ['uk_foundation', 10368000, '1 W'], ['uk_foundation', 136, '1 W ERP'],
    ['uk_foundation', 5357, null],
    ['uk_intermediate', 14074, '100 W'], ['uk_intermediate', 1900, '32 W'], ['uk_intermediate', 430500, '40 W ERP'],
    ['uk_full', 14074, '1000 W'], ['uk_full', 10136, '400 W'], ['uk_full', 1900, '32 W'], ['uk_full', 51500, '100 W'],
    ['uk_full', 70200, '160 W'], ['uk_full', 475, '5 W EIRP'], ['uk_full', 5357, '100 W, not over 200 W EIRP'],
    ['uk_full', 432200, '400 W'], ['uk_full', 144174, '1000 W'],
    ['us_extra', 14074, null], ['none', 14074, null], ['bogus', 14074, null],
  ];
  for (const [k, f, p] of want) assert.strictEqual(P.powerAt(f, k), p, `${k} ${f}`);
});

// ---- Never refuses a key-down ------------------------------------------------
const FREQS = [];
for (const k of UK) for (const [lo, hi] of P.CLASSES[k].power) FREQS.push(lo - 1, lo, (lo + hi) / 2, hi, hi + 1);
FREQS.push(3900, 7250, 14400, 147000, 5330, 29800, 900, 0, -1, NaN);
const MODES = ['CW', 'USB', 'LSB', 'AM', 'FM', 'FT8', 'DIGU', 'DATA', 'SSTV', 'RTTY', 'PKTUSB', 'USB-D'];

test('txPrivilegeRefusal: no UK class ever refuses a key-down, in band or out, any mode', () => {
  let n = 0;
  for (const k of UK) for (const f of FREQS) for (const m of MODES) {
    assert.strictEqual(P.txPrivilegeRefusal({ freqHz: f * 1000, mode: m, licenseClass: k }), null, `${k} ${f} ${m}`);
    n++;
  }
  assert.ok(n > 3000, n);
});

test('the spot filter does hide those same out-of-band frequencies (so the test above means something)', () => {
  assert.strictEqual(P.isOutOfPrivilege(14400, 'FT8', 'uk_full'), true);
  assert.strictEqual(P.isOutOfPrivilege(7250, 'USB', 'uk_foundation'), true);
});

test('Station Setup test frequency: a UK class never refuses or moves the test', () => {
  for (const k of UK) for (const [hz, mode] of [[7250000, 'USB'], [14074000, 'USB'], [14400000, 'USB'], [3900000, 'LSB']]) {
    const withUk = SetupTestFreq.planTestFrequency({ freqHz: hz, mode, licenseClass: k });
    const noClass = SetupTestFreq.planTestFrequency({ freqHz: hz, mode, licenseClass: 'none' });
    assert.deepStrictEqual(withUk, noClass, `${k} ${hz} ${mode}`);
  }
});

test('ATU wizard: a UK class never refuses more than no class does', () => {
  for (const k of UK) for (const f of FREQS) for (const m of ['CW', 'SSB', 'DIGITAL']) {
    if (!Number.isFinite(f)) continue;
    const uk = pointAllowed(f, m, k, 5);
    const none = pointAllowed(f, m, 'none', 5);
    if (none.ok) assert.ok(uk.ok, `${k} ${f} ${m}: ${uk.reason}`);
  }
});
test('ATU wizard: a UK Full 60 m channel the US table lacks is a usable point', () => {
  assert.strictEqual(pointAllowed(5380, 'SSB', 'none', 1).ok, false, 'premise: the US table refuses it');
  assert.strictEqual(pointAllowed(5380, 'SSB', 'uk_full', 1).ok, true);
});

function guest(cls) {
  const pe = new PassEnforcement({ revalidateMs: 0, log: () => {} });
  pe._state = 'active';
  pe._pass = { code: 'T', guest_callsign: 'KF0WWL', privilege_class: cls, privilege_class_short: 'x', max_power_w: 100, allowed_modes: [] };
  pe._expiresAtMs = Date.now() + 3600_000;
  pe._rigPowerReadable = () => true;
  return pe;
}
test('Guest Pass: a UK class never refuses a key-down as out of band', () => {
  for (const k of UK) for (const [hz, mode] of [[14400000, 'USB'], [7250000, 'LSB'], [147000000, 'FM'], [14074000, 'DATA']]) {
    const r = guest(k).interceptCatCommand({ type: 'tx_enable', freqHz: hz, mode, currentWatts: 20, powerAgeMs: 0 });
    assert.notStrictEqual(r.reason, 'out_of_band', `${k} ${hz} ${JSON.stringify(r)}`);
  }
});

// ---- Every surface follows -------------------------------------------------
test('scope overlay: a UK class draws its own bands and shows its name', () => {
  const p = ScopeOverlay.bandPlanFor(7074000, { licenseClass: 'uk_full' });
  assert.strictEqual(p.classLabel, 'UK Full');
  assert.deepStrictEqual(p.allowed, [{ loHz: 7000000, hiHz: 7200000, kind: 'all' }]);
  const g = ScopeOverlay.bandPlanFor(14074000, { licenseClass: 'us_general' });
  assert.strictEqual(g.classLabel, 'General', 'the US short name is unchanged');
});

test('Settings help line: power for information, filter-only, not yet checked by a UK licensee', () => {
  for (const k of UK) {
    const n = P.classNote(k);
    assert.ok(n.includes(P.CLASSES[k].powerNote), k);
    assert.ok(/does not limit power/.test(n), k);
    assert.ok(/never stops you transmitting/.test(n), k);
    assert.ok(/a UK licensee has not checked it yet/.test(n), k);
  }
  assert.strictEqual(P.classNote('us_extra'), '');
  assert.strictEqual(P.classNote('none'), '');
  assert.strictEqual(P.classNote('toString'), '');
});

const ROOT = path.join(__dirname, '..');
const INDEX = readSrc(path.join(ROOT, 'renderer', 'index.html'));
const APP = readSrc(path.join(ROOT, 'renderer', 'app.js'));
test('Settings > Station > License Class offers the UK group, labels from the shared module', () => {
  const m = INDEX.match(/<select id="set-license-class">([\s\S]*?)<\/select>/);
  assert.ok(m);
  const g = m[1].match(/<optgroup label="United Kingdom">([\s\S]*?)<\/optgroup>/);
  assert.ok(g, 'United Kingdom group');
  const opts = [...g[1].matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g)].map(([, v, l]) => [v, l]);
  assert.deepStrictEqual(opts.map(([v]) => v), ['uk_full', 'uk_intermediate', 'uk_foundation']);
  for (const [v, l] of opts) assert.strictEqual(P.CLASSES[v].label, l, v);
});
test('the help line under License Class is filled from Privileges.classNote on load and on change', () => {
  assert.ok(/<span id="set-license-class-note" class="help-text"[^>]*hidden><\/span>/.test(INDEX), 'note element');
  assert.ok(/Privileges\.classNote\(setLicenseClass\.value\)/.test(APP));
  assert.ok(/setLicenseClass\.addEventListener\('change', updateLicenseClassNote\)/.test(APP));
  assert.ok(/setLicenseClass\.value = s\.licenseClass \|\| 'none';\s*updateLicenseClassNote\(\);/.test(APP));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
