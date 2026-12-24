#!/usr/bin/env node
'use strict';
// #1347: an Aurora's rfpower is a percent of 500 W (200 W on 6 m), not watts.
// Watts to percent rounds down; a Guest Pass cap and the amplifier drive limit
// hold on every band; no other Flex model changes by a watt. The functions in
// main.js that write and read the power are run here, not only looked at.
// Run: node test/flex-aurora-power-test.js

const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const { RIG_MODELS } = require('../lib/rig-models');
const AmpDrive = require('../lib/amp-drive-limit');
const { SmartSdrClient } = require('../lib/smartsdr');
const { applyFullPower } = require('../lib/rig-full-power');

const main = readSrc(path.join(__dirname, '..', 'main.js'));
const AURORA = RIG_MODELS['FLEX Aurora'];
const OTHERS = Object.keys(RIG_MODELS).filter((k) => RIG_MODELS[k].brand === 'FlexRadio' && k !== 'FLEX Aurora');
const M20 = 14.074e6, M6 = 50.313e6;

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
  finally { AmpDrive.setLimitSource(null); }
}
function fnSrc(name) {
  const i = main.indexOf(`\nfunction ${name}(`);
  assert.ok(i >= 0, 'main.js has ' + name);
  const line = main.slice(i + 1, main.indexOf('\n', i + 1));
  return line.endsWith('}') ? line : main.slice(i + 1, main.indexOf('\n}\n', i) + 2);
}

let _run = null; // compiled once
/** main.js's own power functions over a real SmartSdrClient, with a radio that obeys rfpower. */
function station(model, { hz = M20, capW = 0, ampW = 0, pct = null, split = false, other = 0, tuned = null } = {}) {
  const sent = [];
  const smartSdr = new SmartSdrClient();
  smartSdr.connected = true;
  smartSdr._lastRfPower = pct;
  if (tuned && tuned.api) smartSdr._tuneAsked = tuned;
  smartSdr._send = (s) => { sent.push(s); const m = /rfpower=(-?\d+)/.exec(s); if (m) smartSdr._lastRfPower = Number(m[1]); };
  const names = ['effectiveTxFreqHz', 'passPowerState', 'setRadioTxPowerRaw', 'gatedSmartSdrTxPower',
    'flexPowerFreqs', 'flexRfpowerFor', 'flexWattsOf', 'flexSettableW', 'flexPowerFollowDial'];
  const pe = capW ? { getState: () => 'active', getSessionStatus: () => ({ maxPowerW: capW }),
    interceptCatCommand: ({ watts }) => (watts > capW ? { allowed: false, clampTo: capW } : { allowed: true }) } : null;
  _run = _run || new Function('d', `
    const { smartSdr, FlexPower, AmpDrive, getActiveRigModel, passEnforcement, passLease } = d;
    const FLEX_TUNE_PENDING_MS = 3000, _lastTuneFreq = d.cat.hz, _lastTuneTime = d.cat.at;
    let _currentFreqHz = d.hz, _currentSplit = d.split, _currentFreqOther = d.other, _currentTxPower = 0, _flexFullWSeen = 0;
    let _lastPowerReadback = { watts: 1, at: 0 }, cat = null, win = null, _bandPowerSetW = 0; const said = [];
    const detectRigType = () => 'flex', broadcastRigState = () => {}, sendCatLog = () => {}, isRemoteMode = () => false;
    const activeAmpDriveLimitW = () => d.ampW, sendCatPower = (w) => { said.push(w); };
    ${names.map(fnSrc).join('\n')}
    return { gated: gatedSmartSdrTxPower, raw: setRadioTxPowerRaw, state: passPowerState, settable: flexSettableW, watts: flexWattsOf, rfpowerFor: flexRfpowerFor,
      dial: (hz) => { _currentFreqHz = hz; flexPowerFollowDial(); }, said };`);
  const api = _run({
    smartSdr, FlexPower: require('../lib/flex-power'), AmpDrive, getActiveRigModel: () => model,
    passEnforcement: pe, passLease: pe ? {} : null, hz, split, other, ampW,
    cat: tuned && !tuned.api ? tuned : { hz: 0, at: 0 } });
  AmpDrive.setLimitSource(() => ({ watts: ampW, fullW: model.maxPower, percentOfW: !!model.flexPower }));
  return { ...api, sent, last: () => sent[sent.length - 1], pct: () => smartSdr._lastRfPower };
}

test('the Aurora entry: 500 W, 200 W on 6 m; every other Flex stays 100 W', () => {
  assert.strictEqual(AURORA.maxPower, 500);
  assert.deepStrictEqual(AURORA.flexPower, { fullW: 500, sixMW: 200 });
  assert.ok(OTHERS.length >= 5, OTHERS.join());
  for (const k of OTHERS) { assert.strictEqual(RIG_MODELS[k].maxPower, 100, k); assert.ok(!RIG_MODELS[k].flexPower, k); }
});

test('Aurora: watts go out as a percent rounded down, and read back as watts', () => {
  const s = station(AURORA);
  for (const [w, pct] of [[500, 100], [100, 20], [104, 20], [145, 29], [50, 10], [5, 1], [4.9, 0], [900, 100]]) {
    s.gated(w);
    assert.strictEqual(s.last(), `transmit set rfpower=${pct}`, w + ' W');
  }
  assert.strictEqual(s.watts(29), 145);
  assert.strictEqual(s.settable(104), 100); // the displays and the log say what the radio is at
});

test('Aurora on 6 m: 200 W is full; a split with one side elsewhere is not 6 m', () => {
  const s = station(AURORA, { hz: M6 });
  s.gated(100);
  assert.strictEqual(s.last(), 'transmit set rfpower=50');
  assert.strictEqual(s.watts(100), 200);
  const x = station(AURORA, { hz: M6, split: true, other: M20 });
  x.gated(100);
  assert.strictEqual(x.last(), 'transmit set rfpower=20');
  const u = station(AURORA, { hz: 0 });
  u.gated(100);
  assert.strictEqual(u.last(), 'transmit set rfpower=20');
});

test('no other Flex model changes: every level, limit and reading is what it was', () => {
  for (const k of OTHERS) {
    for (const hz of [M20, M6]) {
      for (const ampW of [0, 0.5, 7, 7.9, 29, 50, 100]) {
        const lim = AmpDrive.flexPctLimit(ampW, 100);
        for (let w = 0; w <= 100; w += 0.5) {
          const s = station(RIG_MODELS[k], { hz, ampW });
          s.gated(w);
          const old = Math.round(w);
          assert.strictEqual(s.last(), `transmit set rfpower=${lim > 0 && old > lim ? lim : old}`, `${k} ${w} W, limit ${ampW}`);
          assert.strictEqual(s.watts(w), w);
          assert.strictEqual(s.settable(w), w);
        }
      }
    }
    const g = station(RIG_MODELS[k], { capW: 50 });
    g.gated(80);
    assert.strictEqual(g.last(), 'transmit set rfpower=50');
    assert.strictEqual(g.raw(50), 50);
    g.dial(M6);
    assert.deepStrictEqual(g.said, []);
  }
});

test('Aurora: a Guest Pass cap is never exceeded, asked on any band and moved to any other', () => {
  for (const from of [M20, M6]) for (let capW = 1; capW <= 500; capW++) {
    for (const act of ['gated', 'raw']) {
      const s = station(AURORA, { hz: from, capW });
      s[act](act === 'raw' ? capW : 500);
      assert.ok(s.pct() * 5 <= capW, `${act}: ${capW} W cap gave ${s.pct()} %`);
      assert.ok((s.pct() + 1) * 5 > capW || s.pct() === 100, 'and no lower than one step under it');
    }
  }
});

test('Aurora: a power sent right behind a tune off 6 m is for the new band (a VFO profile)', () => {
  for (const api of [true, false]) {
    const s = station(AURORA, { hz: M6, tuned: { hz: M20, at: Date.now(), api } });
    s.gated(100);
    assert.strictEqual(s.last(), 'transmit set rfpower=20', 'not 50 %, which is 250 W on 20 m');
    const old = station(AURORA, { hz: M6, tuned: { hz: M20, at: Date.now() - 4000, api } });
    old.gated(100);
    assert.strictEqual(old.last(), 'transmit set rfpower=50', 'still on 6 m: that tune never took');
    const up = station(AURORA, { hz: M20, tuned: { hz: M6, at: Date.now(), api } });
    up.gated(100);
    assert.strictEqual(up.last(), 'transmit set rfpower=20', 'towards 6 m it waits for the dial');
  }
  const c = new SmartSdrClient();
  c._send = () => {};
  c.tuneSlice(0, 14.074, 'USB');
  assert.strictEqual(c._tuneAsked.hz, M20);
});

test('Aurora: the ATU wizard\'s one tune power holds on every band of its run', () => {
  const s = station(AURORA, { hz: M6 });
  for (let w = 1; w <= 25; w++) assert.ok(s.rfpowerFor(w, { everyBand: true }) * 5 <= w, w + ' W');
  assert.strictEqual(s.rfpowerFor(25, { everyBand: true }), 5);
  for (const k of OTHERS) assert.strictEqual(station(RIG_MODELS[k], { hz: M6 }).rfpowerFor(10, { everyBand: true }), 10, k);
});

test('Aurora: the key-down check judges the watts of the band it is on now', () => {
  const s = station(AURORA, { hz: M6, pct: 25 });
  assert.strictEqual(s.state().currentWatts, 50);
  s.dial(M20);
  assert.strictEqual(s.state().currentWatts, 125); // over a 50 W cap: pass-enforcement refuses and re-clamps
  assert.deepStrictEqual(s.said, [125]);           // and every display says so
  s.dial(M20 + 1000);
  assert.deepStrictEqual(s.said, [125]);
});

test('Aurora: the amplifier drive limit rounds down for power and tune, under 1 % included', () => {
  for (const hz of [M20, M6]) for (let ampW = 1; ampW <= 500; ampW++) {
    const s = station(AURORA, { hz, ampW });
    s.gated(500);
    assert.ok(s.pct() * 5 <= ampW, `${ampW} W limit gave ${s.pct()} %`);
  }
  const c = new SmartSdrClient(), sent = [];
  c._send = (x) => sent.push(x);
  AmpDrive.setLimitSource(() => ({ watts: 52, fullW: 500, percentOfW: true }));
  c.setTunePower(100);
  AmpDrive.setLimitSource(() => ({ watts: 3, fullW: 500, percentOfW: true }));
  c.setTxPower(100);
  assert.deepStrictEqual(sent, ['transmit set tunepower=10', 'transmit set rfpower=0']);
});

test('a Full power (W) override cannot change the Aurora scale the limits use', () => {
  assert.strictEqual(applyFullPower(AURORA, { fullPowerW: 200 }), AURORA);
});

test('main.js: the readback, the tune power and the WSPR range go through the scale', () => {
  assert.ok(/smartSdr\.on\('power', \(rfpower\) => sendCatPower\(flexWattsOf\(rfpower\)\)\);/.test(main));
  assert.ok(/smartSdr\.setTunePower\(flexRfpowerFor\(w, \{ everyBand: true \}\)\)/.test(main));
  assert.ok(/maxW: l\.link === 'flex' \? \(FlexPower\.fullWatts\(model, flexPowerFreqs\(\)\) \|\| 100\)/.test(main));
  assert.ok(/percentOfW = !!\(m && m\.flexPower\)/.test(main));
  // The only raw rfpower write left puts the radio's own percent back.
  const writes = main.match(/smartSdr\.setTxPower\([^\n]*\);/g);
  assert.deepStrictEqual(writes.filter((w) => !/flexRfpowerFor\(/.test(w)), ['smartSdr.setTxPower(saved.rfpower);']);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
