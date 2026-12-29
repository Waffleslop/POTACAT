// test/pota-spotter-column-test.js: GitHub #1418. The Spotter column was blank
// on every POTA and WWFF row: who posted the spot went into the spot history
// only, not into the row. Runs main.js's own spot builders.
'use strict';
const { readSrc } = require('./_src');
const assert = require('assert');
const path = require('path');
const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');

function builder(name) {
  const at = main.indexOf('function ' + name + '(raw) {');
  assert.ok(at > 0, name);
  const src = main.slice(at, main.indexOf('\n}\n', at) + 2);
  const stubs = {
    settings: { grid: '' }, gridToLatLon: () => null, haversineDistanceMiles: () => 0, bearing: () => 0,
    ctyDb: null, resolveCallsign: () => null, freqToBand: () => '20m', inferModeFromComment: () => '',
    ParkEntity: { parkEntityOverride: () => '', potaParkEntity: () => null }, dxccCodeForEntity: () => null, ctyEntityByName: () => null,
    _potaSpotIds: new Set(), _potaSpotHistory: [], _wwffSpotIds: new Set(), _wwffSpotHistory: [], _SPOT_HISTORY_CAP: 100,
    wwffProgramToLocation: () => '', getCallAreaCoords: () => null,
  };
  return new Function(...Object.keys(stubs), src + '; return ' + name + ';')(...Object.values(stubs));
}

let pass = 0; let fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e)); }
}
console.log('Spotter column (#1418)');
t('a POTA row carries who posted the spot; none stays blank', () => {
  const rows = builder('processPotaSpots')([
    { spotId: 1, activator: 'K1ABC', frequency: '14074', mode: 'FT8', reference: 'US-0001', spotter: 'N7XYZ', comments: 'RBN' },
    { spotId: 2, activator: 'K2ABC', frequency: '14074', mode: 'FT8', reference: 'US-0002' },
  ]);
  assert.deepStrictEqual(rows.map((r) => r.spotter), ['N7XYZ', '']);
});
t('a WWFF row does too', () => {
  const rows = builder('processWwffSpots')([
    { activator: 'DL1ABC', frequency_khz: 14244, mode: 'SSB', reference: 'DLFF-0001', spotter: 'OK1XYZ', spot_time: 1767000000 },
  ]);
  assert.strictEqual(rows[0].spotter, 'OK1XYZ');
});
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
