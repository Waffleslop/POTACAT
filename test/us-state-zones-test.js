// test/us-state-zones-test.js — #1366: every W1AW state call was logged with
// W1AW's home zones (CQ 5 / ITU 8), Oregon and California included. Zones come
// from the state or call area the call names, and stay blank where it does not say.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { loadCtyDat, resolveOperatingCall, resolveZones } = require('../lib/cty');
const { usStateZones, usAreaZones, usAreaState, ITU_SPLIT } = require('../lib/us-state-zones');
const { US_CALL_DISTRICT } = require('../lib/event-progress');
const { expandContact } = require('../lib/qso-expand');
const { dxccCodeForEntity } = require('../lib/dxcc-codes');
const { zoneResolver, stampSpotZones, withQsoZones } = require('../lib/call-zones');
const db = loadCtyDat(path.join(__dirname, '..', 'assets', 'cty.dat'));

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
}
const z = (call) => { const r = resolveZones(call, db); return r && [r.cqZone, r.ituZone]; };
const STATES = Object.keys(US_CALL_DISTRICT).filter((s) => /^\d$/.test(US_CALL_DISTRICT[s]));

console.log('US state and call area zones (#1366):');
t('every state has a CQ zone, and an ITU zone unless it lies in two', () => {
  assert.strictEqual(STATES.length, 49, '48 states and DC');
  assert.strictEqual(ITU_SPLIT.length, 12);
  for (const s of STATES) {
    const r = usStateZones(s);
    assert.ok([3, 4, 5].includes(r.cqZone), s + ' CQ');
    if (ITU_SPLIT.includes(s)) assert.strictEqual(r.ituZone, null, s + ' ITU');
    else assert.ok([6, 7, 8].includes(r.ituZone), s + ' ITU');
  }
  assert.deepStrictEqual(usStateZones('ZZ'), { cqZone: null, ituZone: null });
});
t('a state call has its state\'s zones, not the home call\'s', () => {
  assert.deepStrictEqual(z('W1AW/7OR'), [3, 6]);
  assert.deepStrictEqual(z('W1AW/0CO'), [4, 7]);
  assert.deepStrictEqual(z('W1AW/8WV'), [5, 8]);
  assert.deepStrictEqual(z('W1AW/4AL'), [4, 8]);
  assert.deepStrictEqual(z('W1AW/7UT'), [3, null], 'Utah lies in two ITU zones');
  assert.deepStrictEqual(z('W1AW/7OR/P'), [3, 6]);
  for (const s of STATES) {
    const w = usStateZones(s);
    assert.deepStrictEqual(z(`W1AW/${US_CALL_DISTRICT[s]}${s}`), [w.cqZone, w.ituZone], s);
  }
});
t('a call area has a zone only where all its states share it', () => {
  const want = { 0: [4, null], 1: [5, 8], 2: [5, 8], 3: [5, 8], 4: [null, null], 5: [4, null], 6: [3, 6], 7: [null, null], 8: [null, null], 9: [4, null] };
  for (const [d, w] of Object.entries(want)) {
    const r = usAreaZones(d);
    assert.deepStrictEqual([r.cqZone, r.ituZone], w, 'area ' + d);
    assert.deepStrictEqual(z('W1AW/' + d), w, 'W1AW/' + d);
  }
});
t('Alaska, Hawaii and other entities: where they operate, on either side of the slash', () => {
  assert.deepStrictEqual(z('W1AW/KL7'), [1, 1]);
  assert.deepStrictEqual(z('W1AW/KH6'), [31, 61]);
  assert.deepStrictEqual(z('KL7XX/7'), z('KL7XX'), 'kept as Alaska, like its entity');
  assert.deepStrictEqual(z('K1ABC/VE7'), z('VE7/K1ABC'));
  assert.deepStrictEqual(z('IK2HKT/6W'), z('6W/IK2HKT'));
});
t('plain and foreign calls are as before', () => {
  assert.deepStrictEqual(z('W1AW'), [5, 8]);
  assert.deepStrictEqual(z('W6ABC'), [3, 6]);
  assert.deepStrictEqual(z('W6ABC/P'), [3, 6]);
  assert.deepStrictEqual(z('JA1ABC/0'), z('JA1ABC'));
  assert.strictEqual(z(''), null);
});
t('usAreaState reads a digit with a state of that area only', () => {
  assert.strictEqual(usAreaState('7OR'), 'OR');
  for (const p of ['4OR', '9TL', '7O', 'OR', 'KL7', '']) assert.strictEqual(usAreaState(p), '', p);
});
t('a US call in a state is the United States even for an Alaska call', () => {
  assert.strictEqual(resolveOperatingCall('KL7XX/7OR', db).entity.name, 'United States');
});

// main.js's own entityFor (logContact), run as written.
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
const start = main.indexOf('    entityFor: (c) => {');
const end = main.indexOf('\n    },\n', start);
const entityFor = new Function('ctyDb', 'resolveOperatingCall', 'resolveZones', 'dxccCodeForEntity', 'sendCatLog', 'quiet',
  'return ({' + main.slice(start, end) + '\n    } }).entityFor;')(db, resolveOperatingCall, resolveZones, dxccCodeForEntity, () => {}, true);
t('the log record: zones of the place, blank where unknown, never W1AW\'s own from QRZ', () => {
  assert.ok(start > 0 && end > start, 'entityFor found in main.js');
  const qrz = { name: 'ARRL', state: 'CT', cqz: '5', ituz: '8' };
  const log = (call) => {
    const r = expandContact({ callsign: call, mode: 'CW', qsoDate: '20261224', timeOn: '1200' }, { entityFor, callInfo: () => qrz })[0];
    return [r.callsign, r.country, r.dxcc, r.cont, r.cqz, r.ituz];
  };
  assert.deepStrictEqual(log('W1AW/7OR'), ['W1AW/7OR', 'United States', '291', 'NA', '3', '6']);
  assert.deepStrictEqual(log('W1AW/7AZ'), ['W1AW/7AZ', 'United States', '291', 'NA', '3', '']);
  assert.deepStrictEqual(log('W1AW/7'), ['W1AW/7', 'United States', '291', 'NA', '', '']);
  assert.deepStrictEqual(log('W1AW/KH6'), ['W1AW/KH6', 'Hawaii', '110', 'OC', '31', '61']);
  assert.deepStrictEqual(log('W1AW'), ['W1AW', 'United States', '291', 'NA', '5', '8']);
});
t('spots and Logbook rows show the same, and a logged zone stands', () => {
  const zonesOf = zoneResolver((c) => resolveZones(c, db));
  const [s] = stampSpotZones([{ callsign: 'W1AW/7' }], zonesOf);
  assert.deepStrictEqual([s.cqZone, s.ituZone], [null, null]);
  const [a, b] = withQsoZones([{ CALL: 'W1AW/7OR' }, { CALL: 'W1AW/7OR', CQZ: '5', ITUZ: '8' }], zonesOf);
  assert.deepStrictEqual([a._cqz, a._ituz], ['3', '6']);
  assert.deepStrictEqual([b.CQZ, b.ITUZ, b._cqz], ['5', '8', undefined]);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
