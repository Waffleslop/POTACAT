// The TX VFO's mode on a Kenwood (#1204, TS-480 operator): Split up turned
// split on and set VFO B's frequency, but B kept whatever mode it was last
// left in, so a CW-segment split could transmit USB. The non-Icom half of
// #1169. On a TS-480 or TS-590S/SG, MD has no VFO parameter: it reads and
// sets the mode of the VFO the radio RECEIVES on. So B is reached by
// receiving on it for a moment: FR1; (read B) MD<A's mode>; FR0; FT1;.
// Command facts: TS-480HX/SAT PC Control Command Reference (2003/11/28),
// FR/FT p. 10-11, MD p. 13 (no DA command on this radio); TS-590S/SG PC
// Command Reference B5A-0316-00, FR/FT p. 13 (FR selects simplex), DA p. 7
// (DA in CW/FSK is an error), MD p. 17. Page numbers are PDF pages.
// Run: node test/kenwood-split-mode-other-test.js
'use strict';

const assert = require('assert');
const { KenwoodCodec } = require('../lib/codecs/kenwood-codec');
const { RIG_MODELS } = require('../lib/rig-models');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
}

function radio(modelName) {
  const writes = [];
  const codec = new KenwoodCodec(RIG_MODELS[modelName], (d) => writes.push(String(d)));
  const logs = [], errors = [], modes = [], vfos = [], splits = [], das = [];
  codec.on('log', (l) => logs.push(l));
  codec.on('error', (e) => errors.push(e));
  codec.on('mode', (m) => modes.push(m));
  codec.on('vfo', (v) => vfos.push(v));
  codec.on('split', (s) => splits.push(s));
  codec.on('da', (d) => das.push(d));
  codec.setTxHint(false);
  return { codec, writes, logs, errors, modes, vfos, splits, das };
}
// The receive VFO as the poll last reported it, and split on (TX on the other VFO).
function inSplit(r, md, da) {
  if (da != null) r.codec.onData(`DA${da};`);
  r.codec.onData(`MD${md};`);
  r.codec.onData('FR0;');
  r.codec.onData('FT1;');
  r.writes.length = 0;
  r.modes.length = 0; r.vfos.length = 0; r.splits.length = 0; r.das.length = 0;
}
// An IF; answer (38 incl. ';'): P8 TX at idx 28, P10 RX VFO at 30, P12 split at 32.
const ifFrame = ({ tx, vfo, split }) => 'IF00014060000' + '    ' + '+00000' + '000' + '00' + (tx ? '1' : '0') + '3' + (vfo === 'B' ? '1' : '0') + '0' + (split ? '1' : '0') + '0' + '00' + '0';
// The writes up to and including the FT; read that ends the sequence.
const seq = (writes) => writes.slice(0, writes.indexOf('FT;') + 1);

console.log('Kenwood other-VFO mode in split (#1204)');

test('TS-480: Split up copies A\'s CW to B by receiving on B for a moment, reading B first', () => {
  const r = radio('TS-480');
  inSplit(r, 3);
  assert.strictEqual(r.codec.copyModeToOther({ save: true }), true);
  assert.deepStrictEqual(seq(r.writes), ['FR1;', 'FR;', 'MD;', 'MD3;', 'FR0;', 'FR;', 'FT1;', 'FT;']);
  assert.ok(r.writes.slice(8).includes('IF;'), 'reads the VFO/split state straight back');
});

test('TS-480: no DA is ever sent (the radio has no DA command), even with DATA set on A', () => {
  const r = radio('TS-480');
  inSplit(r, 2);
  r.codec._dataOn = true;
  r.codec.copyModeToOther({ save: true });
  assert.ok(!r.writes.some(w => w.startsWith('DA')), r.writes.join(' '));
});

test('CW-R stays CW-R on the TX VFO (MD7, not MD3)', () => {
  const r = radio('TS-480');
  inSplit(r, 7);
  r.codec.copyModeToOther({ save: false });
  assert.deepStrictEqual(seq(r.writes), ['FR1;', 'FR;', 'MD7;', 'FR0;', 'FR;', 'FT1;', 'FT;']);
});

test('TS-590S/SG: DATA follows A (DA1 after MD), DA0 goes before MD, and CW sends no DA at all', () => {
  let r = radio('TS-590S/SG');
  inSplit(r, 2, 1);
  r.codec.copyModeToOther({ save: true });
  assert.deepStrictEqual(seq(r.writes), ['FR1;', 'FR;', 'MD;', 'DA;', 'MD2;', 'DA1;', 'FR0;', 'FR;', 'FT1;', 'FT;']);
  r = radio('TS-590S/SG');
  inSplit(r, 2, 0);
  r.codec.copyModeToOther({ save: false });
  assert.deepStrictEqual(seq(r.writes), ['FR1;', 'FR;', 'DA0;', 'MD2;', 'FR0;', 'FR;', 'FT1;', 'FT;']);
  r = radio('TS-590S/SG');
  inSplit(r, 3, 0);
  r.codec.copyModeToOther({ save: false });
  assert.deepStrictEqual(seq(r.writes), ['FR1;', 'FR;', 'MD3;', 'FR0;', 'FR;', 'FT1;', 'FT;']);
});

test('B\'s replies while the radio listens on it are B\'s: no mode, VFO or split flicker reaches the app', () => {
  const r = radio('TS-590S/SG');
  inSplit(r, 3, 0);
  r.codec.copyModeToOther({ save: true });
  // The radio answers in order: FR1 (read), MD2 (B), DA0 (B), echoes, then IF; on A.
  r.codec.onData('FR1;MD2;DA0;FR0;FT1;');
  assert.deepStrictEqual(r.modes, [], 'B\'s USB is not shown as the receive mode');
  assert.deepStrictEqual(r.das, [], 'B\'s DATA is not shown as the receive DATA');
  assert.deepStrictEqual(r.vfos, [], 'the VFO badge never says B');
  assert.ok(!r.splits.includes(false), 'split never shows off');
  assert.strictEqual(r.codec.cwReverseNow(), false, 'A\'s CW sideband memory untouched');
  assert.strictEqual(r.codec._rxVfo, 'A');
  // After the sequence the codec reads the radio again as normal.
  r.codec.onData('MD3;');
  assert.deepStrictEqual(r.modes, ['CW']);
});

test('an IF; read while the radio listens on B does not flip the display', () => {
  const r = radio('TS-480');
  inSplit(r, 3);
  r.codec.copyModeToOther({ save: true });
  r.codec.onData('FR1;');
  // IF; with P10 = 1 (VFO B) and P12 = 0 (simplex): the FR1 moment.
  const ifB = ifFrame({ tx: false, vfo: 'B', split: false });
  assert.strictEqual(ifB.length, 37);
  r.codec.onData(ifB + ';');
  assert.deepStrictEqual(r.vfos, []);
  assert.ok(!r.splits.includes(false));
});

test('Split off puts B\'s own mode back the same way, once', () => {
  const r = radio('TS-590S/SG');
  inSplit(r, 3, 0);
  r.codec.copyModeToOther({ save: true });
  r.codec.onData('FR1;MD2;DA1;FR0;FT1;');
  r.writes.length = 0;
  assert.strictEqual(r.codec.restoreModeOther(), true);
  assert.deepStrictEqual(seq(r.writes), ['FR1;', 'FR;', 'MD2;', 'DA1;', 'FR0;', 'FR;', 'FT1;', 'FT;']);
  r.writes.length = 0;
  assert.strictEqual(r.codec.restoreModeOther(), false, 'once only');
  assert.deepStrictEqual(r.writes, []);
});

test('a re-copy (new N while already in split) keeps the first saved mode', () => {
  const r = radio('TS-480');
  inSplit(r, 3);
  r.codec.copyModeToOther({ save: true });
  r.codec.onData('FR1;MD2;FR0;FT1;');
  r.codec.copyModeToOther({ save: false });
  r.codec.onData('FR1;MD3;FR0;FT1;');
  r.writes.length = 0;
  assert.strictEqual(r.codec.restoreModeOther(), true);
  assert.deepStrictEqual(seq(r.writes), ['FR1;', 'FR;', 'MD2;', 'FR0;', 'FR;', 'FT1;', 'FT;'], 'B\'s original USB, not the copied CW');
});

test('B in CW on a TS-590: the "?;" answer to DA; is taken as no DATA, not an error, and no DA is restored', () => {
  const r = radio('TS-590S/SG');
  inSplit(r, 2, 0);
  r.codec.copyModeToOther({ save: true });
  r.codec.onData('FR1;MD3;?;FR0;FT1;');
  assert.deepStrictEqual(r.errors, []);
  r.writes.length = 0;
  r.codec.restoreModeOther();
  assert.deepStrictEqual(seq(r.writes), ['FR1;', 'FR;', 'MD3;', 'FR0;', 'FR;', 'FT1;', 'FT;']);
});

test('nothing put back when B\'s mode was never read (no save, or no answer)', () => {
  let r = radio('TS-480');
  inSplit(r, 3);
  r.codec.copyModeToOther({ save: false });
  r.codec.onData('FR1;FR0;FT1;');
  r.writes.length = 0;
  assert.strictEqual(r.codec.restoreModeOther(), false);
  assert.deepStrictEqual(r.writes, []);
  r = radio('TS-480');
  inSplit(r, 3);
  r.codec.copyModeToOther({ save: true });
  r.writes.length = 0;
  assert.strictEqual(r.codec.restoreModeOther(), false, 'the radio never answered FR;/MD;');
});

test('listening on B with TX on A: the other VFO is A (FR0 ... FR1; FT0;)', () => {
  const r = radio('TS-480');
  r.codec.onData('MD3;FR1;FT0;');
  r.writes.length = 0;
  assert.strictEqual(r.codec._rxVfo, 'B');
  r.codec.copyModeToOther({ save: false });
  assert.deepStrictEqual(seq(r.writes), ['FR0;', 'FR;', 'MD3;', 'FR1;', 'FR;', 'FT0;', 'FT;']);
});

test('never while transmitting: POTACAT keyed, or the radio says TX on IF;', () => {
  let r = radio('TS-480');
  inSplit(r, 3);
  r.codec.setTxHint(true);
  assert.strictEqual(r.codec.copyModeToOther({ save: true }), false);
  assert.deepStrictEqual(r.writes, []);
  r = radio('TS-480');
  inSplit(r, 3);
  const ifTx = ifFrame({ tx: true, vfo: 'A', split: true });
  r.codec.onData(ifTx + ';');
  r.writes.length = 0;
  assert.strictEqual(r.codec.copyModeToOther({ save: true }), false);
  assert.deepStrictEqual(r.writes, []);
  // Restore is refused the same way while keyed, and the saved mode is kept for later.
  r = radio('TS-480');
  inSplit(r, 3);
  r.codec.copyModeToOther({ save: true });
  r.codec.onData('FR1;MD2;FR0;FT1;');
  r.codec.setTxHint(true);
  r.writes.length = 0;
  assert.strictEqual(r.codec.restoreModeOther(), false);
  assert.deepStrictEqual(r.writes, []);
  r.codec.setTxHint(false);
  assert.strictEqual(r.codec.restoreModeOther(), true);
});

test('only while split is on, and only with a mode from the radio', () => {
  let r = radio('TS-480');
  r.codec.onData('MD3;FR0;FT0;');
  r.writes.length = 0;
  assert.strictEqual(r.codec.copyModeToOther({ save: true }), false, 'split off');
  assert.deepStrictEqual(r.writes, []);
  r = radio('TS-480');
  r.codec.onData('FR0;FT1;');
  r.writes.length = 0;
  assert.strictEqual(r.codec.copyModeToOther({ save: true }), false, 'no mode yet');
  assert.deepStrictEqual(r.writes, []);
});

test('models whose manual was not checked, or whose CAT differs, send nothing new', () => {
  for (const name of ['TS-2000', 'Zeus SDR (TS-2000 CAT)', 'TS-890S', 'TS-990S', 'K3/K3S', 'K4/K4D', 'KX2/KX3', 'QMX', 'QDX', '(tr)uSDX', 'X6100',
    'FT-991/991A', 'FT-710', 'FT-891', 'FTDX10', 'FTDX101D', 'FTDX101MP', 'FTX-1 Field']) {
    const r = radio(name);
    r.codec._lastRawMd = 3; r.codec._splitOn = true;
    r.writes.length = 0;
    assert.strictEqual(r.codec.copyModeToOther({ save: true }), false, name);
    assert.strictEqual(r.codec.restoreModeOther(), false, name);
    assert.deepStrictEqual(r.writes, [], name);
  }
});

test('the capability is declared only on the two models whose references were read', () => {
  const on = Object.entries(RIG_MODELS).filter(([, m]) => m.splitModeOther).map(([k]) => k).sort();
  assert.deepStrictEqual(on, ['TS-480', 'TS-590S/SG']);
  assert.deepStrictEqual(RIG_MODELS['TS-480'].splitModeOther, { via: 'fr', da: false });
  assert.deepStrictEqual(RIG_MODELS['TS-590S/SG'].splitModeOther, { via: 'fr', da: true });
});

test('the test is in the runner list', () => {
  const fs = require('fs');
  const path = require('path');
  assert.ok(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'run-tests.js'), 'utf8').includes("'test/kenwood-split-mode-other-test.js'"));
});

console.log(`\nkenwood-split-mode-other-test: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
