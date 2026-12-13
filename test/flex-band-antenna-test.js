// lib/flex-band-antenna.js: per-band Flex antennas, blank RX follows TX
// (Casey 2026-12-13), the radio's ant_list / tx_ant_list, legacy names.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const A = require('../lib/flex-band-antenna');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

// Casey's shack: loop on RX_A for 80/60/40, EFHW on ANT1 for TX.
const casey = { '80m': { rx: 'RX_A', tx: 'ANT1' }, '60m': { rx: 'RX_A', tx: 'ANT1' }, '40m': { rx: 'RX_A', tx: 'ANT1' } };

check('parses the radio lists', () => {
  assert.deepStrictEqual(A.parseAntList('ANT1,ANT2,RX_A,RX_B,XVTA,XVTB'), ['ANT1', 'ANT2', 'RX_A', 'RX_B', 'XVTA', 'XVTB']);
  assert.deepStrictEqual(A.parseAntList(' ant1, ANT1 ,,xvtr_a'), ['ANT1', 'XVTA']);
  assert.deepStrictEqual(A.parseAntList(null), []);
  assert.deepStrictEqual(A.parseAntList(''), []);
});

check('legacy transverter names map to the radio spelling', () => {
  assert.strictEqual(A.normalizeName('XVTR_A'), 'XVTA');
  assert.strictEqual(A.normalizeName('XVTR_B'), 'XVTB');
  assert.strictEqual(A.normalizeName(' ant2 '), 'ANT2');
  assert.deepStrictEqual(A.cleanMap({ '2m': { rx: 'XVTR_A', tx: 'XVTR_A' }, '20m': { rx: '', tx: '' } }), { '2m': { rx: 'XVTA', tx: 'XVTA' } });
});

check('a saved name matches the radio spelling (RX_A vs RXA)', () => {
  assert.strictEqual(A.matchToList('RX_A', ['ANT1', 'RXA']), 'RXA');
  assert.strictEqual(A.matchToList('RX_A', []), 'RX_A');
  assert.strictEqual(A.matchToList('', ['ANT1']), '');
});

check('choices: fixed lists before the radio reports, the radio lists after', () => {
  assert.deepStrictEqual(A.antennaChoices({}), { rx: ['ANT1', 'ANT2', 'RX_A', 'RX_B'], tx: ['ANT1', 'ANT2'] });
  const c = A.antennaChoices({ rxList: ['ANT1', 'ANT2', 'RX_A', 'XVTA'], txList: ['ANT1', 'ANT2', 'XVTA'] });
  assert.deepStrictEqual(c.rx, ['ANT1', 'ANT2', 'RX_A', 'XVTA']);
  assert.ok(!c.tx.includes('RX_A'), 'a receive-only port is never offered for TX');
});

check('choices keep a saved name the list lacks', () => {
  const c = A.antennaChoices({ map: { '2m': { rx: 'XVTR_B', tx: 'XVTR_B' } } });
  assert.ok(c.rx.includes('XVTB') && c.tx.includes('XVTB'));
});

check('empty map: nothing is ever sent', () => {
  assert.strictEqual(A.pickBandAntenna({ map: {}, band: '20m', slice: { txant: 'ANT1', rxant: 'RX_A' } }), null);
  assert.strictEqual(A.pickBandAntenna({ map: undefined, band: '20m' }), null);
  assert.strictEqual(A.pickBandAntenna({ map: { '20m': { rx: '', tx: '' } }, band: '20m', slice: { txant: 'ANT1' } }), null);
});

check('a band with RX set receives there', () => {
  const r = A.pickBandAntenna({ map: casey, band: '40m', slice: { rxant: 'ANT1', txant: 'ANT1' } });
  assert.deepStrictEqual(r, { rx: 'RX_A', tx: '', rxFrom: 'band', band: '40m' }); // TX already ANT1: not resent
});

check('40 m on RX_A then 20 m: receive goes back to the TX antenna', () => {
  const r = A.pickBandAntenna({ map: casey, band: '20m', slice: { rxant: 'RX_A', txant: 'ANT1' } });
  assert.deepStrictEqual(r, { rx: 'ANT1', tx: '', rxFrom: 'radio-tx', band: '20m' });
});

check('blank RX follows the band TX', () => {
  const map = { ...casey, '20m': { rx: '', tx: 'ANT2' } };
  const r = A.pickBandAntenna({ map, band: '20m', slice: { rxant: 'RX_A', txant: 'ANT1' } });
  assert.deepStrictEqual(r, { rx: 'ANT2', tx: 'ANT2', rxFrom: 'band-tx', band: '20m' });
});

check('no read-back: sends what it has, without skipping', () => {
  const r = A.pickBandAntenna({ map: casey, band: '40m', slice: {} });
  assert.deepStrictEqual(r, { rx: 'RX_A', tx: 'ANT1', rxFrom: 'band', band: '40m' });
  // Unmapped band, radio TX unknown: nothing to follow, nothing sent.
  assert.strictEqual(A.pickBandAntenna({ map: casey, band: '20m', slice: {} }), null);
});

check('already on the right ports: nothing sent', () => {
  assert.strictEqual(A.pickBandAntenna({ map: casey, band: '40m', slice: { rxant: 'RX_A', txant: 'ANT1' } }), null);
  assert.strictEqual(A.pickBandAntenna({ map: casey, band: '20m', slice: { rxant: 'ANT1', txant: 'ANT1' } }), null);
});

check('legacy saved name is sent as the radio spells it', () => {
  const r = A.pickBandAntenna({ map: { '2m': { rx: '', tx: 'XVTR_A' } }, band: '2m', slice: { rxant: 'ANT1', txant: 'ANT1', rxList: ['ANT1', 'XVTA'], txList: ['ANT1', 'XVTA'] } });
  assert.deepStrictEqual(r, { rx: 'XVTA', tx: 'XVTA', rxFrom: 'band-tx', band: '2m' });
});

// Glue: main asks the lib with the slice's read-back; Settings loads the lib;
// smartsdr.js records ant_list / tx_ant_list.
check('wiring', () => {
  const root = path.join(__dirname, '..');
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.ok(/FlexBandAntenna\.pickBandAntenna\(/.test(main), 'main uses the lib');
  assert.strictEqual((main.match(/getFlexBandAntenna\(_tuneBand, sliceIndex\)/g) || []).length, 2, 'both Flex tune paths pass the slice');
  const sdr = fs.readFileSync(path.join(root, 'lib', 'smartsdr.js'), 'utf8');
  assert.ok(sdr.includes("get('ant_list')") && sdr.includes("get('tx_ant_list')"), 'smartsdr records both lists');
  const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
  assert.ok(html.indexOf('../lib/flex-band-antenna.js') > 0 && html.indexOf('../lib/flex-band-antenna.js') < html.indexOf('src="app.js"'), 'lib loads before app.js');
  const app = fs.readFileSync(path.join(root, 'renderer', 'app.js'), 'utf8');
  assert.ok(!/XVTR_A/.test(app), 'no legacy port names offered');
});

// smartsdr.js parses a real-shaped status line into the per-slice state.
check('smartsdr records the slice antennas from status', () => {
  const SmartSdr = require('../lib/smartsdr');
  const Ctor = SmartSdr.SmartSdrClient || SmartSdr;
  const c = new Ctor();
  c._parseSliceStatus('S1A2B3C4|slice 0 in_use=1 RF_frequency=7.074000 rxant=RX_A txant=ANT1 ant_list=ANT1,ANT2,RX_A,RX_B,XVTA tx_ant_list=ANT1,ANT2,XVTA');
  assert.deepStrictEqual(c.sliceAntennaState(0), { rxant: 'RX_A', txant: 'ANT1', rxList: ['ANT1', 'ANT2', 'RX_A', 'RX_B', 'XVTA'], txList: ['ANT1', 'ANT2', 'XVTA'] });
  assert.deepStrictEqual(c.antennaLists(), { rx: ['ANT1', 'ANT2', 'RX_A', 'RX_B', 'XVTA'], tx: ['ANT1', 'ANT2', 'XVTA'] });
  c._parseSliceStatus('S1A2B3C4|slice 0 rxant=ANT1');
  assert.strictEqual(c.sliceAntennaState(0).rxant, 'ANT1');
  assert.strictEqual(c.sliceAntennaState(0).txant, 'ANT1');
  assert.deepStrictEqual(c.sliceAntennaState(5), {});
});

// The real FLEX-8600 slice status line (test/fixtures/flex-pan/8600-status.txt)
// is the evidence for the key names and the port spellings.
check('real 8600 slice status: ant_list and tx_ant_list', () => {
  const SmartSdr = require('../lib/smartsdr');
  const c = new (SmartSdr.SmartSdrClient || SmartSdr)();
  const line = fs.readFileSync(path.join(__dirname, 'fixtures', 'flex-pan', '8600-status.txt'), 'utf8')
    .split(/\r?\n/).find((l) => l.includes('|slice 0 ') && l.includes('tx_ant_list='));
  assert.ok(line, 'fixture has the slice line');
  c._parseSliceStatus(line.slice(line.indexOf('S')));
  const st = c.sliceAntennaState(0);
  assert.deepStrictEqual(st.rxList, ['ANT1', 'ANT2', 'RX_A', 'RX_B', 'XVTA', 'XVTB']);
  assert.deepStrictEqual(st.txList, ['ANT1', 'ANT2', 'XVTA', 'XVTB']);
  assert.strictEqual(st.txant, 'ANT1');
  // Casey's 20 m tune after 40 m on the loop, on this radio's read-back.
  const r = A.pickBandAntenna({ map: casey, band: '20m', slice: { ...st, rxant: 'RX_A' } });
  assert.deepStrictEqual(r, { rx: 'ANT1', tx: '', rxFrom: 'radio-tx', band: '20m' });
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
