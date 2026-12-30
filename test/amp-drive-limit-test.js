'use strict';
const { readSrc } = require('./_src');
// The per-rig amplifier drive limit (B10 row 10): the module's rules, the radio
// clients that enforce it, and the wiring in main and the rig editor.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const AmpDrive = require('../lib/amp-drive-limit');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok   ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
  finally { AmpDrive.setLimitSource(null); }
}

console.log('\n=== amplifier drive limit ===');

test('limitW: absent, zero, negative and junk mean no limit', () => {
  assert.strictEqual(AmpDrive.limitW(null), 0);
  assert.strictEqual(AmpDrive.limitW({}), 0);
  assert.strictEqual(AmpDrive.limitW({ ampDriveLimitW: 0 }), 0);
  assert.strictEqual(AmpDrive.limitW({ ampDriveLimitW: -5 }), 0);
  assert.strictEqual(AmpDrive.limitW({ ampDriveLimitW: 'x' }), 0);
  assert.strictEqual(AmpDrive.limitW({ ampDriveLimitW: 7 }), 7);
  assert.strictEqual(AmpDrive.limitW({ ampDriveLimitW: 7.25 }), 7.3);
  assert.strictEqual(AmpDrive.limitW({ ampDriveLimitW: 99999 }), 2000);
});

test('clampW: above the limit comes down, at or below is untouched, no limit passes', () => {
  assert.strictEqual(AmpDrive.clampW(100, 7), 7);
  assert.strictEqual(AmpDrive.clampW(7, 7), 7);
  assert.strictEqual(AmpDrive.clampW(5, 7), 5);
  assert.strictEqual(AmpDrive.clampW(100, 0), 100);
});

test('flexPctLimit: percent of full power, rounded down, never under 1 %', () => {
  assert.strictEqual(AmpDrive.flexPctLimit(7, 100), 7);
  assert.strictEqual(AmpDrive.flexPctLimit(7.9, 100), 7);
  assert.strictEqual(AmpDrive.flexPctLimit(50, 500), 10); // an Aurora
  assert.strictEqual(AmpDrive.flexPctLimit(0.2, 100), 1);
  assert.strictEqual(AmpDrive.flexPctLimit(0, 100), 0);
  assert.strictEqual(AmpDrive.flexPctLimit(7, 0), 7); // full power unknown: 100 W
});

test('overLimit: half a watt of slack for rounding', () => {
  assert.strictEqual(AmpDrive.overLimit(7.4, 7), false);
  assert.strictEqual(AmpDrive.overLimit(8, 7), true);
  assert.strictEqual(AmpDrive.overLimit(100, 0), false);
});

test('parseField: unticked is none, ticked needs a positive number', () => {
  assert.strictEqual(AmpDrive.parseField(false, '7'), 0);
  assert.strictEqual(AmpDrive.parseField(true, ''), 0);
  assert.strictEqual(AmpDrive.parseField(true, '7'), 7);
});

test('current(): no source, or a source that throws, is no limit', () => {
  assert.strictEqual(AmpDrive.currentLimitW(), 0);
  AmpDrive.setLimitSource(() => { throw new Error('boom'); });
  assert.strictEqual(AmpDrive.currentLimitW(), 0);
});

// ── RigController ───────────────────────────────────────────────────────
function controller(codec) {
  const { RigController } = require('../lib/rig-controller');
  const t = new EventEmitter(); t.connect = () => {}; t.disconnect = () => {}; t.write = () => {};
  const rc = new RigController({ brand: 'Test', protocol: 'kenwood', caps: {}, cw: {} }, t, codec);
  rc.connected = true;
  return rc;
}
function wattsCodec() {
  const sent = [];
  const c = new EventEmitter();
  c.setTxPower = (w) => sent.push(w);
  return { codec: c, sent };
}

test('RigController.setTxPower (a watts codec) stops at the limit', () => {
  AmpDrive.setLimitSource(() => ({ watts: 7, fullW: 100 }));
  const { codec, sent } = wattsCodec();
  const rc = controller(codec);
  rc.setTxPower(100);
  assert.deepStrictEqual(sent, [7]);
});

test('RigController.setTxPower below the limit and with no limit is unchanged', () => {
  const { codec, sent } = wattsCodec();
  const rc = controller(codec);
  rc.setTxPower(50);
  AmpDrive.setLimitSource(() => ({ watts: 7, fullW: 100 }));
  rc._lastPcTime = 0;
  rc.setTxPower(5);
  assert.deepStrictEqual(sent, [50, 5]);
});

test('RigController.setTxPowerWatts stops at the limit', () => {
  AmpDrive.setLimitSource(() => ({ watts: 7, fullW: 100 }));
  const { codec, sent } = wattsCodec();
  const rc = controller(codec);
  rc.setTxPowerWatts(25);
  assert.deepStrictEqual(sent, [7]);
});

test('rigctld: a fraction over the limit goes out as the limit in watts', () => {
  const { RigctldCodec } = require('../lib/codecs/rigctld-codec');
  const writes = [];
  const model = { brand: 'Hamlib', protocol: 'rigctld', caps: {}, cw: {}, maxPower: 100 };
  const codec = new RigctldCodec(model, (d) => writes.push(String(d)));
  assert.strictEqual(Math.round(codec.wattsForFraction(1)), 100);
  AmpDrive.setLimitSource(() => ({ watts: 7, fullW: 100 }));
  const rc = controller(codec);
  rc.setTxPower(1); // "L RFPOWER 1.000" = full power without the limit
  assert.ok(writes.some((w) => /L RFPOWER 0\.070/.test(w)), writes.join(' | '));
  assert.ok(!writes.some((w) => /L RFPOWER 1\.000/.test(w)), writes.join(' | '));
});

// ── SmartSdrClient (Flex) ───────────────────────────────────────────────
test('Flex: rfpower and tunepower stop at the limit as a percent', () => {
  const { SmartSdrClient } = require('../lib/smartsdr');
  const c = new SmartSdrClient();
  const sent = [];
  c._send = (s) => sent.push(s);
  AmpDrive.setLimitSource(() => ({ watts: 7, fullW: 100 }));
  c.setTxPower(100);
  c.setTunePower(50);
  c.setTxPower(5);
  assert.deepStrictEqual(sent, ['transmit set rfpower=7', 'transmit set tunepower=7', 'transmit set rfpower=5']);
});

test('Flex: no limit sends what was asked', () => {
  const { SmartSdrClient } = require('../lib/smartsdr');
  const c = new SmartSdrClient();
  const sent = [];
  c._send = (s) => sent.push(s);
  c.setTxPower(100);
  assert.deepStrictEqual(sent, ['transmit set rfpower=100']);
});

// ── The limit is real watts, whatever Full power (W) says (#1433) ────────
const { applyFullPower } = require('../lib/rig-full-power');
const { RIG_MODELS } = require('../lib/rig-models');
const { KenwoodCodec } = require('../lib/codecs/kenwood-codec');
const { CivCodec } = require('../lib/codecs/civ-codec');
const { RigctldCodec } = require('../lib/codecs/rigctld-codec');

/** One rig, its model as main hands it out, a real codec, the real controller. */
function bench(rig, base, Codec, opts) {
  const model = applyFullPower(base, rig);
  const writes = [];
  const codec = new Codec({ ...model, tune: model.tune || {} }, (d) => writes.push(d), opts || {});
  const catInRealWatts = !!(codec.powerInRealWatts && codec.powerInRealWatts());
  const lim = AmpDrive.forRig({ rig, model: codec._model, catInRealWatts });
  AmpDrive.setLimitSource(() => lim);
  const rc = controller(codec);
  writes.length = 0;
  const ask = (w) => { writes.length = 0; rc._lastPcTime = 0; rc.setTxPowerWatts(w); return writes.map(String).join(''); };
  return { ask, rc, codec, writes, lim, model };
}
const pc = (s) => Number((/PC(\d+);/.exec(s) || [])[1]);
const FT991A = RIG_MODELS['FT-991/991A'];

test('#1433 FT-991A, Full power 12, limit 14: asking for 12 W sends 14 W, not 100', () => {
  assert.strictEqual(pc(bench({ fullPowerW: 12 }, FT991A, KenwoodCodec).ask(12)), 100, 'the fault, with no limit: 12 "W" is full drive');
  const b = bench({ fullPowerW: 12, ampDriveLimitW: 14 }, FT991A, KenwoodCodec);
  assert.strictEqual(pc(b.ask(12)), 14);
  assert.strictEqual(pc(b.ask(1.7)), 14);
  assert.strictEqual(pc(b.ask(1)), 8, 'below the limit is untouched');
  assert.strictEqual(pc(bench({ fullPowerW: 12, ampDriveLimitW: 12 }, FT991A, KenwoodCodec).ask(12)), 12);
});

test('#1433 every Full power from 1 to 100 W: the radio never gets more than the limit', () => {
  for (const full of [1, 2, 3, 5, 7.5, 10, 12, 20, 50, 99, 100]) for (const limit of [5, 7, 10, 14, 30]) {
    const rig = { fullPowerW: full, ampDriveLimitW: limit };
    const b = bench(rig, FT991A, KenwoodCodec);
    for (const w of [0.5, full / 2, full, 100]) assert.ok(pc(b.ask(w)) <= limit, `serial: full ${full}, limit ${limit}, asked ${w}: PC${pc(b.ask(w))}`);
    const h = bench(rig, FT991A, RigctldCodec);
    for (const w of [0.5, full / 2, full, 100]) assert.ok(pc(h.ask(w)) <= limit, `rigctld raw: full ${full}, limit ${limit}, asked ${w}: PC${pc(h.ask(w))}`);
    h.writes.length = 0; h.rc._lastPcTime = 0; h.rc.setTxPower(1);
    assert.ok(pc(h.writes.map(String).join('')) <= limit, 'rigctld raw, as a fraction');
  }
});

test('#1433 no Full power entered: nothing changes', () => {
  const b = bench({ ampDriveLimitW: 14 }, FT991A, KenwoodCodec);
  assert.strictEqual(pc(b.ask(100)), 14);
  assert.strictEqual(pc(b.ask(10)), 10);
  assert.strictEqual(b.lim.ratio, 1);
});

test('#1433 a real 5 W radio, confirmed: its limit is on its own scale', () => {
  const ts = RIG_MODELS['TS-2000'];
  const sure = { fullPowerW: 5, fullPowerConfirmedW: 5, ampDriveLimitW: 2 };
  assert.strictEqual(pc(bench(sure, ts, KenwoodCodec).ask(5)), 40, '2 W of 5 W');
  assert.strictEqual(pc(bench({ ...sure, fullPowerConfirmedW: undefined }, ts, KenwoodCodec).ask(5)), 2, 'not confirmed: held low');
  assert.strictEqual(pc(bench({ ...sure, fullPowerW: 4 }, ts, KenwoodCodec).ask(5)), 2, 'confirmed for another number: asked again');
});

test('#1433 Icom: the 0-255 level stops at the limit too', () => {
  const b = bench({ fullPowerW: 12, ampDriveLimitW: 14 }, { ...RIG_MODELS['IC-7300'] }, CivCodec);
  let level = null;
  b.codec._encodeLevelBCD = (v) => { level = v; return [0, 0]; };
  b.ask(12);
  assert.strictEqual(level, Math.round(0.14 * 255));
});

test('#1433 Hamlib RFPOWER is on its own scale: the limit goes out as entered', () => {
  const b = bench({ fullPowerW: 12, ampDriveLimitW: 14 }, { brand: 'Hamlib', protocol: 'rigctld', caps: {}, cw: {}, maxPower: 100 }, RigctldCodec);
  assert.match(b.ask(100), /L RFPOWER 0\.140/);
  const big = bench({ fullPowerW: 12, ampDriveLimitW: 14 }, { brand: 'Hamlib', protocol: 'rigctld', caps: {}, cw: {}, maxPower: 200 }, RigctldCodec);
  assert.match(big.ask(100), /L RFPOWER 0\.070/, 'a 200 W model, before Hamlib has answered');
});

test('#1433 Flex and TCI: the percent is of the model\'s power until confirmed', () => {
  const model = applyFullPower({ protocol: 'smartsdr', maxPower: 100 }, { fullPowerW: 12 });
  const rig = { fullPowerW: 12, ampDriveLimitW: 7 };
  AmpDrive.setLimitSource(() => AmpDrive.forRig({ rig, model }));
  assert.strictEqual(AmpDrive.currentFlexPctLimit(), 7, 'was 58 %');
  AmpDrive.setLimitSource(() => AmpDrive.forRig({ rig: { ...rig, fullPowerConfirmedW: 12 }, model }));
  assert.strictEqual(AmpDrive.currentFlexPctLimit(), 58);
  const aurora = applyFullPower({ protocol: 'smartsdr', maxPower: 100 }, { fullPowerW: 500 });
  AmpDrive.setLimitSource(() => AmpDrive.forRig({ rig: { fullPowerW: 500, ampDriveLimitW: 50 }, model: aurora }));
  assert.strictEqual(AmpDrive.currentFlexPctLimit(), 10, 'more than the model: as before');
});

test('#1433 the readback guard: no loop at the limit, and it still acts above it', () => {
  const { lim, ask, codec } = bench({ fullPowerW: 12, ampDriveLimitW: 14 }, FT991A, KenwoodCodec);
  const read = [];
  codec.on('power', (w) => read.push(w));
  codec.onData(Buffer.from('PC014;PC025;'));
  assert.strictEqual(AmpDrive.overLimit(read[0], lim.watts, lim.ratio), false, 'the radio at its limit: ' + read[0]);
  assert.strictEqual(AmpDrive.overLimit(read[1], lim.watts, lim.ratio), true, 'the radio at 25 W: ' + read[1]);
  assert.strictEqual(pc(ask(lim.watts)), 14);
});

test('#1433 Full power corrected while connected: the live client is still held at the limit', () => {
  for (const Codec of [KenwoodCodec, RigctldCodec]) {
    const b = bench({ fullPowerW: 12, ampDriveLimitW: 14 }, FT991A, Codec);
    for (const saved of [{ fullPowerW: null }, { fullPowerW: 100 }, { fullPowerW: 5, fullPowerConfirmedW: 5 }]) {
      AmpDrive.setLimitSource(() => AmpDrive.forRig({ rig: { ampDriveLimitW: 14, ...saved }, model: b.codec._model }));
      for (const w of [5, 12, 100]) assert.ok(pc(b.ask(w)) <= 14, `${Codec.name} ${JSON.stringify(saved)} asked ${w}: PC${pc(b.ask(w))}`);
    }
  }
});

test('#1433 ...and main rebuilds the client, so the corrected number is used', () => {
  const { activeChanged } = require('../lib/rig-full-power');
  const rigs = (w) => [{ id: 'a', fullPowerW: w }, { id: 'b', fullPowerW: 3 }];
  assert.strictEqual(activeChanged(rigs(12), rigs(null), 'a'), true);
  assert.strictEqual(activeChanged(rigs(12), rigs(12), 'a'), false);
  assert.strictEqual(activeChanged(rigs(12), rigs(null), 'b'), false, 'another rig');
  const m = readSrc(path.join(__dirname, '..', 'main.js'));
  assert.ok(/if \(isPartialSave && fullPowerChanged && !settings\.enableWsjtx\) \{ releaseTxBeforeRigSwitch\('Full power changed'\); connectCatSafe\('Full power changed'\);/.test(m), 'transmit is released before the link drops');
  const at = m.indexOf('RigFullPower.activeChanged(settings.rigs, newSettings.rigs');
  assert.ok(at > 0 && m.indexOf('settings = { ...settings, ...newSettings };', at) > at, 'compared before the save is merged');
});

test('#1433 no loop at the limit on any link that rounds its readback', () => {
  for (const full of [2, 5, 10, 12, 20, 25, 50, 99]) for (const limit of [5, 7, 10, 14, 15]) {
    const rig = { fullPowerW: full, ampDriveLimitW: limit };
    const h = bench(rig, FT991A, RigctldCodec);
    let w = null;
    h.codec.on('power', (x) => { w = x; });
    h.codec._parseLine(`PC${String(pc(h.ask(100))).padStart(3, '0')};`);
    assert.ok(w != null && !AmpDrive.overLimit(w, h.lim.watts, h.lim.ratio), `Hamlib raw ${full}/${limit}: ${w} over ${h.lim.watts}`);
    const c = bench(rig, RIG_MODELS['IC-7300'], CivCodec);
    let level = 0;
    const enc = c.codec._encodeLevelBCD.bind(c.codec);
    c.codec._encodeLevelBCD = (v) => { level = v; return enc(v); };
    c.ask(100);
    const back = require('../lib/rig-full-power').wholeOrTenth(level / 255 * full, c.model);
    assert.ok(!AmpDrive.overLimit(back, c.lim.watts, c.lim.ratio), `Icom ${full}/${limit}: ${back} over ${c.lim.watts}`);
  }
});

test('#1433 a Flex reached through its CAT port only: the PC command stops at the limit', () => {
  const { CatClient } = require('../lib/cat');
  const flex = Object.values(RIG_MODELS).find((m) => m.protocol === 'smartsdr' && m.maxPower === 100);
  const rig = { fullPowerW: 12, ampDriveLimitW: 7 };
  const c = new CatClient();
  const sent = [];
  c.connected = true; c._write = (d) => sent.push(d); c._log = () => {};
  c.setPowerModel(applyFullPower(flex, rig));
  AmpDrive.setLimitSource(() => AmpDrive.forRig({ rig, model: c._pcModel }));
  c.setTxPower(12);
  assert.strictEqual(pc(sent.join('')), 7);
});

test('#1433 TCI with no Radio Model: a share of 100 W, then of the confirmed Full power', () => {
  const rig = { fullPowerW: 5, ampDriveLimitW: 2 };
  AmpDrive.setLimitSource(() => AmpDrive.forRig({ rig, model: null }));
  assert.strictEqual(AmpDrive.currentFlexPctLimit(), 2);
  AmpDrive.setLimitSource(() => AmpDrive.forRig({ rig: { ...rig, fullPowerConfirmedW: 5 }, model: null }));
  assert.strictEqual(AmpDrive.currentFlexPctLimit(), 40);
});

test('#1433 SmartSDR connected beside another radio (panadapter spots) does not loosen its limit', () => {
  const vm = require('vm');
  const m = readSrc(path.join(__dirname, '..', 'main.js'));
  const i = m.indexOf('function activeAmpDriveLimitW()');
  const src = m.slice(i, m.indexOf('\nAmpDrive.setLimitSource', i));
  const lim = (o) => vm.runInNewContext(src + ';activeAmpDriveLimitW()', { settings: {}, activeAmpDrive: () => ({ realW: 14, watts: 1.68 }), AmpDrive, detectRigType: () => 'yaesu', tciRigTarget: () => null, cat: { connected: true }, smartSdr: null, ...o });
  assert.strictEqual(lim({}), 1.68);
  assert.strictEqual(lim({ smartSdr: { connected: true, canTune: true, mode: 'bound' } }), 1.68, 'spots only');
  assert.strictEqual(lim({ smartSdr: { connected: true }, detectRigType: () => 'flex' }), 14);
  assert.strictEqual(lim({ smartSdr: { connected: true, canTune: true, mode: 'self' } }), 14, 'Flex Direct');
  assert.strictEqual(lim({ tciRigTarget: () => ({}) }), 14);
});

// ── The question in the rig editor ──────────────────────────────────────
const Check = require('../lib/rig-full-power-check');
test('#1433 the editor asks only when Full power is below what the model makes', () => {
  const groups = require('../lib/rig-models').getModelList();
  const max = Check.modelMaxW(groups, 'FT-991/991A');
  assert.strictEqual(max, 100);
  assert.strictEqual(Check.question({ fullW: null, maxW: max }), null);
  assert.strictEqual(Check.question({ fullW: 100, maxW: max }), null);
  assert.strictEqual(Check.question({ fullW: 500, maxW: max }), null);
  assert.strictEqual(Check.question({ fullW: 12, maxW: max, type: 'flrig' }), null, 'flrig never uses it');
  const q = Check.question({ fullW: 12, maxW: max, model: 'FT-991/991A', type: 'serialcat' });
  assert.match(q.text, /The FT-991\/991A makes up to 100 W\./);
  assert.match(q.tick, /12 W at most/);
  assert.strictEqual(Check.modelMaxW(groups, 'nothing'), 100);
});
test('#1433 a rig saved before this is told at start-up, until it is confirmed', () => {
  const groups = require('../lib/rig-models').getModelList();
  const s = (r) => ({ activeRigId: 'a', rigs: [{ id: 'a', name: 'Shack', model: 'FT-991/991A', catTarget: { type: 'serial' }, ...r }] });
  assert.match(Check.heldNotice(s({ fullPowerW: 12, ampDriveLimitW: 14 }), groups), /^Shack: Full power is set to 12 W/);
  assert.strictEqual(Check.heldNotice(s({ fullPowerW: 12, fullPowerConfirmedW: 12, ampDriveLimitW: 14 }), groups), '');
  assert.strictEqual(Check.heldNotice(s({ fullPowerW: 12 }), groups), '', 'no amplifier limit');
  assert.strictEqual(Check.heldNotice(s({ ampDriveLimitW: 14 }), groups), '');
  assert.strictEqual(Check.heldNotice({}, groups), '');
});

// ── Wiring (source checks) ──────────────────────────────────────────────
const root = path.join(__dirname, '..');
const read = (f) => readSrc(path.join(root, f));

test('the legacy CatClient clamps too', () => {
  const s = read('lib/cat.js');
  assert.ok(/watts = AmpDrive\.clampW\(watts, AmpDrive\.currentLimitW\(\)\)/.test(s));
});

test('main: the source, the slider maximum, the raw setter and the readback guard', () => {
  const m = read('main.js');
  assert.ok(/AmpDrive\.setLimitSource\(/.test(m), 'main sets the source');
  assert.ok(/caps\.ampDriveLimitW = ampLimitW/.test(m), 'caps carry the limit');
  assert.ok(/const ampLimitW = activeAmpDriveLimitW\(\);/.test(m), 'on the scale the slider uses (#1433)');
  assert.ok(/AmpDrive\.forRig\(\{ rig, model, catInRealWatts:/.test(m), 'one source for main and the radio clients');
  assert.ok(/caps\.maxPower = caps\.maxPower != null \? Math\.min\(/.test(m), 'slider max stops at the limit');
  assert.ok(/w = AmpDrive\.clampW\(w, activeAmpDriveLimitW\(\)\)/.test(m), 'setRadioTxPowerRaw clamps');
  assert.ok(/ampDriveReadbackGuard\(watts\);/.test(m), 'readback guard in sendCatPower');
  assert.ok(/AmpDrive\.overLimit\(watts, lim, activeAmpDrive\(\)\.ratio\)/.test(m));
});

test('rig editor: loads, resets and saves ampDriveLimitW', () => {
  const html = read('renderer/index.html');
  assert.ok(/id="set-amp-drive-on"/.test(html) && /id="set-amp-drive-w"/.test(html));
  const app = read('renderer/app.js');
  assert.ok(/if \(rigAmpDriveW > 0\) rig\.ampDriveLimitW = rigAmpDriveW; else delete rig\.ampDriveLimitW;/.test(app), 'edit saves');
  // A new rig: the record is built by lib/rig-record.js (shared with the first run).
  assert.ok(/ampDriveLimitW: rigAmpDriveW,/.test(app), 'add passes it on');
  assert.ok(/\.\.\.\(v\.ampDriveLimitW > 0 \? \{ ampDriveLimitW: v\.ampDriveLimitW \} : \{\}\)/.test(require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'rig-record.js'), 'utf8')), 'add saves');
  assert.ok(/rig\.fullPowerConfirmedW = RigFullPowerCheck\.read\(\);/.test(app) && /fullPowerConfirmedW: RigFullPowerCheck\.read\(\)/.test(app), 'the Full power answer is saved, edit and add (#1433)');
  assert.ok(/on\.checked = lim > 0;/.test(app), 'edit restores');
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
