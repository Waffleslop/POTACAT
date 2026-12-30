// test/us-state-zones-test.js — #1366: every W1AW state call was logged with
// W1AW's home zones (CQ 5 / ITU 8), Oregon and California included. Zones come
// from the state or call area the call names, and stay blank where it does not say.
'use strict';
const { readSrc } = require('./_src');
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
t('usAreaState reads a digit with a state, whatever the digit; nothing else', () => {
  assert.strictEqual(usAreaState('7OR'), 'OR');
  assert.strictEqual(usAreaState('5SC'), 'SC', 'typed for 4SC');
  for (const p of ['9TL', '7AK', '4PR', '7O', 'OR', 'KL7', '']) assert.strictEqual(usAreaState(p), '', p);
});
t('W1AW with any digit and state is the United States, that state; no cty.dat prefix looks like one', () => {
  for (const s of STATES) for (let d = 0; d <= 9; d++) {
    const r = resolveOperatingCall(`W1AW/${d}${s}`, db);
    assert.deepStrictEqual([r.entity.name, r.state, r.away], ['United States', s, true], `${d}${s}`);
    assert.strictEqual(db.prefixMap[`${d}${s}`], undefined, `${d}${s} is a cty.dat prefix`);
  }
  assert.strictEqual(resolveOperatingCall('W1AW/KL7', db).state, 'AK');
  assert.strictEqual(resolveOperatingCall('W1AW/KH6', db).state, 'HI');
  for (const c of ['W1AW', 'W1AW/7', 'W1AW/KP4', 'K1ABC/VE7', 'KL7XX', 'IK2HKT/6W']) assert.ok(!resolveOperatingCall(c, db).state, c);
});
t('a US call in a state is the United States even for an Alaska call', () => {
  assert.strictEqual(resolveOperatingCall('KL7XX/7OR', db).entity.name, 'United States');
});

// main.js's own entityFor (logContact), run as written.
const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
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
t('the log record: the state the call names, never the home state of W1AW from QRZ', () => {
  const qrz = { name: 'ARRL', state: 'CT', county: 'Hartford', grid: 'FN31', qth: 'NEWINGTON' };
  const log = (call, extra, info) => {
    const r = expandContact({ callsign: call, mode: 'CW', qsoDate: '20261224', timeOn: '1200', ...extra },
      { entityFor, callInfo: () => info || qrz, parkInfo: () => ({ states: ['MI'], grid: 'EN82' }) })[0];
    return [r.country, r.state, r.gridsquare, r.county, r.qth];
  };
  for (const s of STATES) assert.deepStrictEqual(log(`W1AW/${US_CALL_DISTRICT[s]}${s}`), ['United States', s, '', '', ''], s);
  assert.deepStrictEqual(log('W1AW/5SC'), ['United States', 'SC', '', '', '']);
  assert.deepStrictEqual(log('W1AW/KL7'), ['Alaska', 'AK', '', '', '']);
  assert.deepStrictEqual(log('W1AW/KH6'), ['Hawaii', 'HI', '', '', '']);
  for (const c of ['W1AW/0', 'W1AW/4', 'W1AW/7']) assert.deepStrictEqual(log(c), ['United States', '', '', '', ''], c);
  assert.deepStrictEqual(log('W1AW/1').slice(0, 3), ['United States', 'CT', 'FN31'], 'Connecticut is in area 1');
  assert.deepStrictEqual(log('K3ABC/4', {}, { state: 'FL', grid: 'EL98' }).slice(0, 3), ['United States', 'FL', 'EL98'], 'moved to Florida');
  assert.deepStrictEqual(log('W1AW').slice(0, 3), ['United States', 'CT', 'FN31']);
  assert.strictEqual(log('W1AW/4SC', { state: 'NC' })[1], 'NC', 'a state the operator typed stands');
  assert.strictEqual(log('W1AW/4SC', { hunted: [{ sig: 'POTA', ref: 'US-0346' }] })[1], 'MI', 'a park contact is logged at the park');
});
t('the activator form never puts the QRZ home state of a slash call in the State box (it is logged as typed)', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
  const src = app.match(/function qrzHomeState\(info, call\) \{[\s\S]*?\n\}/);
  assert.ok(src, 'qrzHomeState found');
  const home = new Function(src[0] + '\nreturn qrzHomeState;')();
  assert.deepStrictEqual(['W1AW/7OR', 'W1AW/4', 'W1AW', 'K3SBP'].map((c) => home({ state: 'CT' }, c)), ['', '', 'CT', 'CT']);
  assert.ok(!/activatorStateInput\.value = info\.state/.test(app), 'every fill goes through it');
  assert.ok(!/contact\.state = info\.state/.test(app), 'and the live activation list');
});
t('the live activation list shows the state that was logged: main sends it, QRZ\'s home state does not replace it', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
  const mainSrc = main.slice(main.indexOf('function announceActivationContact('), main.indexOf('\n}\n', main.indexOf('function announceActivationContact(')) + 2);
  const a0 = app.indexOf('window.api.onWsjtxActivatorQso(');
  const listSrc = app.slice(a0, app.indexOf('\n});\n', a0) + 4);
  const home = app.match(/function qrzHomeState\(info, call\) \{[\s\S]*?\n\}/)[0];
  const shown = (call, state, qrzState) => {
    let sent = null, handler = null;
    const win = { isDestroyed: () => false, webContents: { send: (ch, m) => { sent = m; } } };
    const announce = { activationRecords: (r) => r, groupByCall: (r) => [{ callsign: r[0].callsign, records: r }] };
    new Function('ActivationAnnounce', 'liveActivationMyRefs', 'win', 'remoteServer', mainSrc + '\nreturn announceActivationContact;')(announce, () => [], win, null)(
      [{ callsign: call, state, frequency: '14074', timeOn: '1200', mode: 'FT8', mySigInfo: 'US-0001' }], { window: true });
    const list = [];
    // QRZ answers at once (a thenable), so the row can be read straight after.
    const api = { onWsjtxActivatorQso: (fn) => { handler = fn; }, qrzLookup: () => ({ then: (fn) => { fn({ state: qrzState }); return { catch() {} }; } }) };
    new Function('window', 'activationActive', 'activatorContacts', 'renderActivatorLog', 'updateActivatorCounter', 'actmapPopoutOpen', 'activatorParkRefs', 'qrzDisplayName',
      home + '\n' + listSrc)({ api }, true, list, () => {}, () => {}, false, [], () => 'X');
    handler(sent);
    return list[0].state;
  };
  assert.strictEqual(shown('K3ABC/P', 'PA', 'PA'), 'PA');
  assert.strictEqual(shown('W1AW/4SC', 'SC', 'CT'), 'SC');
  assert.strictEqual(shown('W1AW/4', '', 'CT'), '');
  assert.strictEqual(shown('K3SBP', '', 'PA'), 'PA', 'a home call logged before QRZ answered');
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
