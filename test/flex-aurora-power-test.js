#!/usr/bin/env node
'use strict';
// #1347: an Aurora's rfpower is taken as a percent, always of 500 W, 6 m
// included. The rule under test: on no band, and in no order of power, tune and
// restore, does the radio get more than the watts asked or a limit. Screens and
// logs show the real watts on 6 m. No other Flex model changes by a watt.
// main.js's own functions are run here, over the real SmartSdrClient.
// Run: node test/flex-aurora-power-test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { readSrc } = require('./_src');
const { RIG_MODELS } = require('../lib/rig-models');
const AmpDrive = require('../lib/amp-drive-limit');
const FlexPower = require('../lib/flex-power');
const RigPowerView = require('../lib/rig-power-view');
const { SmartSdrClient } = require('../lib/smartsdr');
const { applyFullPower } = require('../lib/rig-full-power');

const root = path.join(__dirname, '..');
const main = readSrc(path.join(root, 'main.js'));
const AURORA = RIG_MODELS['FLEX Aurora'];
const OTHERS = Object.keys(RIG_MODELS).filter((k) => RIG_MODELS[k].brand === 'FlexRadio' && k !== 'FLEX Aurora');
const M20 = 14.074e6, M6 = 50.313e6;
/** What the radio makes at a percent on a band. */
const made = (pct, hz) => pct * (hz === M6 ? 2 : 5);

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
  finally { AmpDrive.setLimitSource(null); FlexPower.setModelSource(null); }
}
function fnSrc(name) {
  const i = main.indexOf(`\nfunction ${name}(`);
  assert.ok(i >= 0, 'main.js has ' + name);
  const line = main.slice(i + 1, main.indexOf('\n', i + 1));
  return line.endsWith('}') ? line : main.slice(i + 1, main.indexOf('\n}\n', i) + 2);
}

let _run = null; // compiled once
/** main's power functions with a radio that takes rfpower, reports it, and keeps it across bands. */
function station(model, { hz = M20, capW = 0, ampW = 0 } = {}) {
  const sent = [];
  FlexPower.setModelSource(() => model);
  AmpDrive.setLimitSource(() => ({ watts: ampW, fullW: model.maxPower, percentOfW: !!model.flexPower }));
  const smartSdr = new SmartSdrClient();
  smartSdr.connected = true;
  smartSdr._send = (s) => {
    sent.push(s);
    const m = /^transmit set rfpower=(-?\d+)$/.exec(s);
    if (m) smartSdr._parseTransmitStatus(`S1|transmit rfpower=${m[1]}`);
  };
  const names = ['effectiveTxFreqHz', 'passPowerState', 'setRadioTxPowerRaw', 'gatedSmartSdrTxPower',
    'flexSettableW', 'flexScaleFollowModel', 'txPowerRealFactor', 'txPowerRealW', 'txPowerFollowDial'];
  const pe = capW ? { interceptCatCommand: ({ watts }) => (watts > capW ? { allowed: false, clampTo: capW } : { allowed: true }) } : null;
  _run = _run || new Function('d', `
    const { smartSdr, FlexPower, AmpDrive, getActiveRigModel, passEnforcement } = d;
    let _currentFreqHz = d.hz, _currentSplit = false, _currentFreqOther = 0, _currentTxPower = 0, _txPowerFactorShown = 1, _flexFullScaleW = null;
    const sendCatPower = (w) => { _currentTxPower = w; };
    let _lastPowerReadback = null, cat = null, win = null, _bandPowerSetW = 0, broadcasts = 0;
    const detectRigType = () => 'flex', broadcastRigState = () => { broadcasts++; }, sendCatLog = () => {}, isRemoteMode = () => false;
    const activeAmpDriveLimitW = () => d.ampW, remoteRig = {};
    smartSdr.on('power', (w) => { _currentTxPower = w; _lastPowerReadback = { watts: w, at: Date.now() }; });
    ${names.map(fnSrc).join('\n')}
    return { gated: gatedSmartSdrTxPower, raw: setRadioTxPowerRaw, state: passPowerState, settable: flexSettableW, real: txPowerRealW,
      level: () => _currentTxPower, dial: (hz) => { _currentFreqHz = hz; txPowerFollowDial(); }, broadcasts: () => broadcasts, followModel: flexScaleFollowModel };`);
  const api = _run({ smartSdr, FlexPower, AmpDrive, getActiveRigModel: () => model, passEnforcement: pe, hz, ampW });
  return { ...api, smartSdr, sent, last: () => sent[sent.length - 1], pct: () => smartSdr._lastRfPower };
}

test('the Aurora entry: 500 W in 5 W steps, 200 W on 6 m; every other Flex stays 100 W', () => {
  assert.strictEqual(AURORA.maxPower, 500);
  assert.strictEqual(AURORA.powerStep, 5);
  assert.deepStrictEqual(AURORA.flexPower, { fullW: 500, sixMW: 200 });
  assert.ok(OTHERS.length >= 5, OTHERS.join());
  for (const k of OTHERS) { assert.strictEqual(RIG_MODELS[k].maxPower, 100, k); assert.ok(!RIG_MODELS[k].flexPower, k); }
});

test('watts go out as a percent of 500 W rounded down, the same on every band', () => {
  for (const hz of [M20, M6, 0]) {
    const s = station(AURORA, { hz });
    for (const [w, pct] of [[500, 100], [100, 20], [104, 20], [145, 29], [50, 10], [5, 1], [4.9, 0], [900, 100]]) {
      s.gated(w);
      assert.strictEqual(s.last(), `transmit set rfpower=${pct}`, `${w} W at ${hz}`);
    }
    s.gated(104);
    assert.strictEqual(s.level(), 100, 'read back as watts');
    assert.strictEqual(s.settable(104), 100);
  }
});

test('never above the asked watts or a limit, on any band, power before or after the tune', () => {
  for (let w = 1; w <= 500; w++) for (const from of [M20, M6, 0]) for (const lim of [{}, { capW: 50 }, { ampW: 52 }]) {
    const top = Math.min(w, lim.capW || Infinity, lim.ampW || Infinity);
    for (const set of ['gated', 'raw']) {
      if (set === 'raw' && lim.capW) continue; // raw is the pass's own set, below
      const s = station(AURORA, { hz: from, ...lim });
      s[set](w);
      for (const to of [M6, M20]) {
        s.dial(to); // a tune by POTACAT or at the radio, or one it refused: the percent stays
        assert.ok(made(s.pct(), to) <= top, `${set} ${w} W from ${from} to ${to}: ${made(s.pct(), to)} W`);
      }
    }
  }
});

test('a Guest Pass cap set by the pass holds after the guest changes band', () => {
  for (const from of [M20, M6]) for (let capW = 1; capW <= 500; capW++) {
    const s = station(AURORA, { hz: from, capW });
    s.raw(capW);
    assert.ok(s.pct() * 5 <= capW && ((s.pct() + 1) * 5 > capW), `${capW} W cap gave ${s.pct()} %`);
    if (s.pct() > 0) for (const to of [M6, M20]) { s.dial(to); assert.ok(s.state().currentWatts <= capW); }
  }
});

test('putting a level back gives the radio the same percent, whatever band it is on by then', () => {
  for (let pct = 1; pct <= 100; pct++) for (const [from, to] of [[M20, M6], [M6, M20]]) {
    const s = station(AURORA, { hz: from });
    s.smartSdr._parseTransmitStatus(`S1|transmit rfpower=${pct}`);
    const saved = s.level();       // Guest Pass, SSTV, WSPR, Station Setup and Winlink all save this
    s.gated(5);
    s.dial(to);
    s.raw(saved);
    assert.strictEqual(s.pct(), pct);
    s.gated(5);
    s.smartSdr.setTxPower(FlexPower.currentToWatts(pct)); // the ATU wizard saves the radio's own number
    assert.strictEqual(s.pct(), pct);
  }
});

test('the tune carrier: the same scale, one level for every band of a wizard run', () => {
  const s = station(AURORA, { hz: M6 });
  for (let w = 1; w <= 100; w++) {
    s.smartSdr.setTunePower(w);
    assert.ok(Number(/tunepower=(\d+)/.exec(s.last())[1]) * 5 <= w, s.last());
  }
  AmpDrive.setLimitSource(() => ({ watts: 52, fullW: 500, percentOfW: true }));
  s.smartSdr.setTunePower(500);
  assert.strictEqual(s.last(), 'transmit set tunepower=10');
  AmpDrive.setLimitSource(() => ({ watts: 3, fullW: 500, percentOfW: true }));
  s.smartSdr.setTxPower(500);
  assert.strictEqual(s.last(), 'transmit set rfpower=0', 'a limit under 1 % goes to 0, never up');
});

test('6 m shows the real watts, and crossing its edge is announced once', () => {
  const s = station(AURORA);
  s.gated(100);
  assert.strictEqual(s.real(s.level()), 100);
  s.dial(M6);
  assert.strictEqual(s.real(s.level()), 40);
  assert.strictEqual(s.level(), 100, 'the level itself does not move');
  assert.strictEqual(s.broadcasts(), 1);
  s.dial(M6 + 1000);
  assert.strictEqual(s.broadcasts(), 1);
  s.dial(M20);
  assert.strictEqual(s.real(s.level()), 100);
  const v = RigPowerView.powerView({ capable: true, settable: true, known: true, watts: 100, maxPower: 500, powerRealFactor: 0.4 });
  assert.strictEqual(v.label, '40W');
  assert.strictEqual(v.watts, 100, 'the slider stays where it was put');
  assert.ok(/up to 200 W/.test(v.realNote), v.realNote);
  const plain = RigPowerView.powerView({ capable: true, known: true, watts: 100, maxPower: 100 });
  assert.deepStrictEqual([plain.label, plain.realNote], ['100W', '']);
});

test('no other Flex model changes: every level, limit and reading is what it was', () => {
  for (const k of OTHERS) {
    for (const hz of [M20, M6]) for (const ampW of [0, 0.5, 7, 7.9, 29, 50, 100]) {
      const lim = AmpDrive.flexPctLimit(ampW, 100);
      const s = station(RIG_MODELS[k], { hz, ampW });
      for (let w = 0; w <= 100; w += 0.5) {
        const old = Math.round(w), want = lim > 0 && old > lim ? lim : old;
        s.gated(w);
        assert.strictEqual(s.last(), `transmit set rfpower=${want}`, `${k} ${w} W, limit ${ampW}`);
        assert.strictEqual(s.real(w), w);
        assert.strictEqual(s.settable(w), w);
        s.smartSdr.setTunePower(w);
        assert.strictEqual(s.last(), `transmit set tunepower=${want}`);
      }
    }
    const g = station(RIG_MODELS[k], { capW: 50 });
    g.gated(80);
    assert.strictEqual(g.last(), 'transmit set rfpower=50');
    assert.strictEqual(g.level(), 50);
    g.dial(M6);
    assert.strictEqual(g.broadcasts(), 0);
  }
});

test('a Full power (W) override cannot change the Aurora scale', () => {
  assert.strictEqual(applyFullPower(AURORA, { fullPowerW: 200 }), AURORA);
});

test('the model set to Aurora while connected: the reading is taken again at once', () => {
  const generic = RIG_MODELS[OTHERS[0]];
  const s = station(generic);
  s.followModel();
  s.gated(100);
  assert.strictEqual(s.level(), 100);
  FlexPower.setModelSource(() => AURORA);
  s.followModel();
  assert.strictEqual(s.level(), 500, 'the radio is at 100 %, which is 500 W, not 100');
  s.smartSdr._parseTransmitStatus('S1|transmit rfpower=10');
  s.followModel();
  assert.strictEqual(s.level(), 50);
  assert.ok(/function broadcastRigState\(\) \{\n  flexScaleFollowModel\(\);/.test(main));
});

test('APRS minus and plus: only levels an Aurora can take, never 0; other radios as before', () => {
  const W = require('../lib/aprs-window-state');
  const v = { shown: true, enabled: true, min: 0, max: 500, step: 5, watts: 5 };
  assert.strictEqual(W.powerStep(v, -1), null);
  const up = [];
  for (let w = 5; w != null; w = W.powerStep({ ...v, watts: w }, 1)) up.push(w);
  assert.ok(up.length > 5 && up.every((w) => w % 5 === 0) && up[up.length - 1] === 500, up.join());
  assert.strictEqual(W.powerStep({ ...v, max: 100, step: 1 }, -1), 3);
});

test('one place converts: nothing else in main.js or lib writes rfpower or tunepower', () => {
  const writers = [];
  const files = ['main.js', ...fs.readdirSync(path.join(root, 'lib')).filter((f) => f.endsWith('.js')).map((f) => 'lib/' + f)];
  for (const f of files) {
    for (const m of readSrc(path.join(root, f)).matchAll(/_send\(`transmit set (rfpower|tunepower)=/g)) writers.push(f + ' ' + m[1]);
  }
  assert.deepStrictEqual(writers, ['lib/smartsdr.js tunepower', 'lib/smartsdr.js rfpower']);
  assert.ok(main.includes('FlexPower.setModelSource(() => getActiveRigModel());'));
  assert.ok(/percentOfW = !!\(m && m\.flexPower\)/.test(main));
  // The radio's own number is put back through the same scale.
  assert.ok(main.includes('smartSdr.setTxPower(FlexPower.currentToWatts(saved.rfpower))'));
  assert.ok(main.includes('smartSdr.setTunePower(FlexPower.currentToWatts(saved.tunePower))'));
});

test('the log, WSPR and the screens take the real watts', () => {
  assert.ok(main.includes('tciMeasuredWattsForLog() : txPowerRealW(_currentTxPower)'));
  assert.ok(main.includes('beaconWatts: txPowerRealW(wsprBeaconWatts()) || 1'));
  assert.ok(main.includes('if (realFactor !== 1) caps.powerRealFactor = realFactor;'));
  for (const f of ['app.js', 'remote.js', 'jtcat-popout.js', 'winlink-popout.js']) {
    assert.ok(readSrc(path.join(root, 'renderer', f)).includes('powerRealFactor'), f);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
