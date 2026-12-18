#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// The phone's activation recap asks the desktop to place contacts; the reply
// now carries what the LOG says (state, grid, band), never a call-area guess
// as a state (NA4DQ 2026-10-24). Run: node test/activation-map-data-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { logDetailsFor } = require('../lib/activation-map-data');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}

const recs = [
  { CALL: 'K1ABC', QSO_DATE: '20260101', TIME_ON: '1200', STATE: 'CT', GRIDSQUARE: 'FN31', BAND: '40M', FREQ: '7.200', MY_SIG_INFO: 'US-0001' },
  { CALL: 'K1ABC', QSO_DATE: '20261024', TIME_ON: '1800', STATE: 'MA', GRIDSQUARE: 'FN42', BAND: '20M', FREQ: '14.285', MY_SIG_INFO: 'US-7589' },
  { CALL: 'K1ABC', QSO_DATE: '20261025', TIME_ON: '0100', STATE: 'NH', GRIDSQUARE: 'FN43', BAND: '20M', MY_SIG_INFO: 'US-0002' },
  { CALL: 'W9XYZ', QSO_DATE: '20261024', TIME_ON: '181500', BAND: '40M', FREQ: '7.180' },
  { CALL: 'N0NE', QSO_DATE: '20261024', TIME_ON: '1820', STATE: 'MN' },
];

test('a record logged at this park wins over a newer one elsewhere', () => {
  const m = logDetailsFor(recs, ['k1abc'], 'US-7589');
  assert.deepStrictEqual(m.get('K1ABC'), { state: 'MA', gridsquare: 'FN42', band: '20m', freq: '14.285' });
});

test('without a park match, the newest record', () => {
  const m = logDetailsFor(recs, ['K1ABC'], 'US-9999');
  assert.strictEqual(m.get('K1ABC').state, 'NH');
});

test('only fields the record holds; calls not asked for are left out', () => {
  const m = logDetailsFor(recs, ['W9XYZ', 'NOTLOGGED'], 'US-7589');
  assert.deepStrictEqual(m.get('W9XYZ'), { band: '40m', freq: '7.180' });
  assert.ok(!m.has('NOTLOGGED') && !m.has('N0NE'));
});

test('multi-park refs: a comma list in MY_SIG_INFO matches its park', () => {
  const m = logDetailsFor([{ CALL: 'K2X', QSO_DATE: '20261024', STATE: 'NY', MY_SIG_INFO: 'US-0001,US-7589' }], ['K2X'], 'us-7589');
  assert.strictEqual(m.get('K2X').state, 'NY');
});

test('wiring: the reply places by a logged grid first and never takes a state from the call area', () => {
  const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
  const at = main.indexOf("remoteServer.on('get-activation-map-data'");
  const h = main.slice(at, main.indexOf("remoteServer.on('get-all-qsos'", at));
  assert.ok(/ActivationMapData\.logDetailsFor\(parseAllRawQsos\(logPath\)/.test(h));
  assert.ok(h.indexOf('gridToLatLon(grid)') < h.indexOf('resolveCallsign('), 'grid before cty.dat');
  assert.ok(/\.\.\.\(logged\.state \? \{ state: logged\.state \} : \{\}\)/.test(h), 'state only from the log');
  assert.ok(!/state: (entity|loc|area)/.test(h), 'no state from the call area');
});

// #1220: an Australian activation with contacts in Japan, China, Australia and
// New Zealand showed "3 STATES" and "AU-ACT,AU-NSW". States are a US/Canada
// stat; anywhere else the tile counts DXCC entities.
const { placesTile, describeLocation } = require('../lib/activation-map-data');

test('#1220 a US activation still counts states (unchanged)', () => {
  const t = placesTile({ locationDesc: 'US-ME', parkRefs: ['US-0001'], contacts: [
    { state: 'ct', country: 'United States' }, { state: 'MA', country: 'United States' },
    { state: 'CT', country: 'United States' }, { state: '', country: 'Japan' },
  ] });
  assert.deepStrictEqual(t, { kind: 'states', count: 2, label: 'States' });
  assert.strictEqual(placesTile({ locationDesc: 'US-ME', contacts: [{ state: 'CT' }] }).count, 0, 'one state is not shown');
  assert.strictEqual(placesTile({ parkRefs: ['K-0001'], contacts: [{ state: 'CT' }, { state: 'NY' }] }).kind, 'states', 'old US refs');
  assert.strictEqual(placesTile({ locationDesc: 'CA-ON', contacts: [{ state: 'ON' }, { state: 'QC' }] }).kind, 'states', 'Canada');
  assert.strictEqual(placesTile({ contacts: [{ state: 'CT' }, { state: 'NY' }] }).kind, 'states', 'no park known: as before');
});

test('#1220 a non-US activation counts countries (DXCC entities), not states', () => {
  const contacts = [
    { state: 'NSW', country: 'Australia' }, { state: 'VIC', country: 'Australia' },
    { state: 'QLD', country: 'Australia' }, { country: 'Japan' }, { country: 'JAPAN' },
    { country: 'China' }, { country: 'New Zealand' }, { country: '' },
  ];
  assert.deepStrictEqual(placesTile({ locationDesc: 'AU-ACT,AU-NSW', parkRefs: ['AU-0001'], contacts }),
    { kind: 'countries', count: 4, label: 'Countries' });
  // Without a location the reference's program decides; a Sicily name counts as Italy (one DXCC).
  assert.deepStrictEqual(placesTile({ parkRefs: ['IT-0001'], contacts: [{ country: 'Italy' }, { country: 'Sicily' }] }),
    { kind: 'countries', count: 0, label: 'Country' });
  assert.strictEqual(placesTile({ locationDesc: 'VE-A', contacts: [{ country: 'Venezuela' }, { country: 'Colombia' }] }).kind,
    'countries', 'VE- as a location is Venezuela');
});

test('#1220 the location line names the place, not the raw POTA code', () => {
  assert.strictEqual(describeLocation('US-ME'), 'Maine, USA');
  assert.strictEqual(describeLocation('US-ME,US-NH'), 'Maine & New Hampshire, USA');
  assert.strictEqual(describeLocation('CA-ON'), 'Ontario, Canada');
  assert.strictEqual(describeLocation('AU-ACT,AU-NSW'), 'Australia');
  assert.strictEqual(describeLocation('GB-ENG,GB-WLS'), 'England & Wales');
  assert.strictEqual(describeLocation('JP-TK'), 'Japan');
  assert.strictEqual(describeLocation('XX-ZZZ'), 'XX-ZZZ', 'unknown: the code as before');
  assert.strictEqual(describeLocation(''), '');
});

test('#1220 wiring: the share image and the phone recap use the same rule', () => {
  const root = path.join(__dirname, '..');
  const main = readSrc(path.join(root, 'main.js')).replace(/\r\n/g, '\n');
  const at = main.indexOf("remoteServer.on('get-activation-map-data'");
  const h = main.slice(at, main.indexOf("remoteServer.on('get-all-qsos'", at));
  assert.ok(/ActivationMapData\.placesTile\(/.test(h) && /sendActivationMapData\(\{ parkRef, park, resolvedContacts, places \}\)/.test(h), 'phone recap');
  const img = main.slice(main.indexOf("ipcMain.handle('actmap-save-image'"));
  assert.ok(/ActivationMapData\.shareFacts\(/.test(img.slice(0, 1500)), 'share image');
  const shareJs = readSrc(path.join(root, 'renderer', 'actmap-share.js'));
  assert.ok(!/data\.states/.test(shareJs) && /data\.places/.test(shareJs), 'the image draws the tile it is given');
  const pop = readSrc(path.join(root, 'renderer', 'actmap-popout.js'));
  assert.ok(!/states: states/.test(pop), 'the window no longer counts states itself');
});

// #1328: the share image's date and UTC span come from the contacts' logged
// times, never from when the activation was opened or resumed.
test('#1328 activationSpan: date and UTC first-to-last span from the logged records', () => {
  const { activationSpan } = require('../lib/activation-map-data');
  const span = activationSpan([
    { qsoDate: '20261217', timeOn: '1540' },
    { qsoDate: '20261217', timeOn: '140210' },
    { qsoDate: '20261217', timeOn: '1505' },
  ]);
  assert.deepStrictEqual(span, { date: '2026-12-17', timeSpan: '14:02–15:40 UTC' });
  assert.deepStrictEqual(activationSpan([{ qsoDate: '2026-12-17', timeOn: '0930' }]), { date: '2026-12-17', timeSpan: '09:30 UTC' }, 'one contact, dashed date');
  assert.deepStrictEqual(activationSpan([{ qsoDate: '20261217', timeOn: '2350' }, { qsoDate: '20261218', timeOn: '0010' }]),
    { date: '2026-12-17', timeSpan: '23:50–00:10 UTC' }, 'past midnight: the first contact\'s date');
  assert.strictEqual(activationSpan([]), null);
  assert.strictEqual(activationSpan([{ timeOn: '1200' }, { qsoDate: 'junk', timeOn: '1200' }, null]), null, 'no dated record: null (the caller falls back)');
});
test('#1328 shareFacts: the logged date and span win over the window\'s opened date', () => {
  const { shareFacts } = require('../lib/activation-map-data');
  const f = shareFacts({ date: '2026-12-18', contactTimes: [{ qsoDate: '20261217', timeOn: '1402' }, { qsoDate: '20261217', timeOn: '1540' }] });
  assert.strictEqual(f.date, '2026-12-17');
  assert.strictEqual(f.timeSpan, '14:02–15:40 UTC');
  const none = shareFacts({ date: '2026-12-18' });
  assert.ok(!('date' in none) && !('timeSpan' in none), 'no times: the window\'s date stands');
});
test('#1328 wiring: the window sends each contact\'s logged time; the image shows the span', () => {
  const root = path.join(__dirname, '..');
  const pop = readSrc(path.join(root, 'renderer', 'actmap-popout.js'));
  assert.ok(/contactTimes:/.test(pop) && /qsoDate/.test(pop), 'actmap-popout.js sends contactTimes');
  const shareJs = readSrc(path.join(root, 'renderer', 'actmap-share.js'));
  assert.ok(/data\.timeSpan/.test(shareJs), 'actmap-share.js draws the span');
});

console.log(`\nActivation map data: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
