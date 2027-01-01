#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
/**
 * VFO view shows only the meters the radio reports (Casey 2026-10-07: "if the
 * radio connected lacks SWR, ALC, Power or S Meter values (because we can't
 * poll it), the VFO should not show these elements. Nothing should.").
 *
 * Runs main.js's own meter-tracking block against stub settings, then guards
 * the wiring: every real meter sender marks its meter, synthetic values never
 * do, the list rides vfo-radio-state, and the VFO window draws only those rows.
 *
 * Run: node test/vfo-meters-test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e).split('\n')[0]); }
}
const root = path.join(__dirname, '..');
const main = readSrc(path.join(root, 'main.js'));
const vfo = readSrc(path.join(root, 'renderer', 'vfo-popout.html'));

// Lift main's block (METER_KEYS .. vfoMetersAvailable) and run it on stubs.
function load(settings) {
  const a = main.indexOf('const METER_KEYS');
  const b = main.indexOf('function sendCatFwdPower(watts)');
  assert.ok(a > 0 && b > a, 'meter block found');
  const saves = []; const pushes = [];
  const factory = new Function('settings', 'saveSettings', 'sendVfoState', 'setTimeout', 'clearTimeout',
    'const pushJtcatPopoutRigPower = () => {}, pushSstvRigState = () => {};\n' + main.slice(a, b) + '\nreturn { noteMeterSeen, vfoMetersAvailable, _metersSeenSession };');
  const api = factory(settings, () => saves.push(1), () => pushes.push(1), (fn) => { fn(); return 1; }, () => {});
  return { ...api, saves, pushes };
}

console.log('VFO view: only the meters the radio reports');

test('nothing reported, nothing shown; a reading shows that meter only', () => {
  const settings = { activeRigId: 'r1', catTarget: { type: 'serial' }, rigs: [{ id: 'r1', model: 'IC-7300', catTarget: { type: 'serial' } }] };
  const m = load(settings);
  assert.deepStrictEqual(m.vfoMetersAvailable(), { smeter: false, swr: false, alc: false, power: false });
  m.noteMeterSeen('smeter');
  assert.deepStrictEqual(m.vfoMetersAvailable(), { smeter: true, swr: false, alc: false, power: false });
  assert.strictEqual(m.pushes.length, 1, 'the VFO window is told at once');
  m.noteMeterSeen('smeter');
  assert.strictEqual(m.pushes.length, 1, 'only the first reading pushes');
});

test('remembered per rig and connection type, so TX meters show before the first TX', () => {
  const settings = { activeRigId: 'r1', catTarget: { type: 'serial' }, rigs: [{ id: 'r1', model: 'TS-480', catTarget: { type: 'serial' } }] };
  const a = load(settings);
  a.noteMeterSeen('swr'); a.noteMeterSeen('alc');
  assert.deepStrictEqual(settings.rigs[0].metersSeen, { sig: 'serial|TS-480', list: ['swr', 'alc'] });
  assert.ok(a.saves.length >= 1, 'persisted');
  const b = load(settings); // next session, nothing seen yet
  assert.deepStrictEqual(b.vfoMetersAvailable(), { smeter: false, swr: true, alc: true, power: false });
  settings.rigs[0].catTarget = { type: 'rigctld' }; settings.catTarget = { type: 'rigctld' };
  assert.deepStrictEqual(load(settings).vfoMetersAvailable(), { smeter: false, swr: false, alc: false, power: false },
    'a different connection type starts over: rigctld may not answer what serial did');
});

test('a No-CAT (VOX) rig never shows a meter', () => {
  const settings = { activeRigId: 'r1', catTarget: { type: 'none' }, rigs: [{ id: 'r1', model: 'Pebble HF', catTarget: { type: 'none' } }] };
  const m = load(settings);
  m.noteMeterSeen('smeter');
  assert.deepStrictEqual(m.vfoMetersAvailable(), { smeter: false, swr: false, alc: false, power: false });
});

test('main: real readings mark meters; synthetic values never do', () => {
  for (const [fn, key] of [['sendCatSmeter', 'smeter'], ['sendCatSwr', 'swr'], ['sendCatAlc', 'alc']]) {
    const at = main.search(new RegExp(`function ${fn}\\(val(, dbm)?\\) \\{`));
    assert.ok(at >= 0, fn + ' found');
    const body = main.slice(at, at + 200);
    assert.ok(body.includes(`noteMeterSeen('${key}')`), fn);
  }
  const fwd = main.slice(main.indexOf('function sendCatFwdPower(watts) {'), main.indexOf('function sendCatPower('));
  assert.ok(/function sendCatFwdPower\(watts\) \{\n?\r?\n?\s*noteMeterSeen\('power'\)/.test(fwd), 'a measured wattmeter reading marks PWR');
  assert.ok(/_fwdPowerHold\.reset\(\); push\(0\);/.test(fwd), 'the 3 s decay to 0 uses push(), not sendCatFwdPower, so it never counts');
  assert.ok(/smartSdr\.on\('swr-ratio', \(swr\) => \{\s*noteMeterSeen\('swr'\)/.test(main), 'Flex true SWR counts');
  assert.ok(/meters: vfoMetersAvailable\(\)/.test(main), 'the list rides vfo-radio-state');
  assert.ok(/async function connectCat\(\) \{[\s\S]{0,300}_metersSeenSession\.clear\(\)/.test(main), 'a new connection starts with nothing seen');
  assert.ok(/SETUP_KEYS = \[[^\]]*'metersSeen'/.test(main), 'a rig-list save from the renderer keeps metersSeen');
});

test('JTCAT hears of every radio change, a No CAT one included (#1453)', () => {
  const at = main.search(/(async )?function connectCat\(/);
  assert.ok(/_metersSeenSession\.clear\(\);\n[^\n]*_currentTxPower = 0;[^\n]*\n\s*pushJtcatPopoutRigPower\(\);/.test(main.slice(at, at + 900).replace(/\r\n/g, '\n')));
});

test('SSTV window (#1466): ALC appears on its first reading and clears on a rig change', () => {
  // Exercise the SSTV meter with the same events Electron delivers. The first
  // sample must enable the meter before drawing it, even when the value is zero.
  const vm = require('node:vm');
  const read = name => readSrc(path.join(root, name));
  const html = read('renderer/sstv-popout.html');
  const js = read('renderer/sstv-popout.js');
  assert.match(html, /id="m-swr"[\s\S]*id="m-pwr"[\s\S]*class="meter hidden" id="m-alc"[\s\S]*id="gear-btn"/);
  assert.match(html, /lib\/alc-meter\.js[\s\S]*sstv-popout\.js/);
  assert.match(read('preload-sstv-popout.js'), /onCatAlc: .*ipcRenderer\.on\('cat-alc'/);
  assert.match(main, /_metersSeenSession\.clear\(\);[\s\S]{0,350}pushSstvRigState\(\);/);

  const bar = { style: {} };
  const readout = { textContent: '—' };
  const group = {
    dataset: {}, hidden: true,
    classList: { toggle(name, hidden) { assert.equal(name, 'hidden'); group.hidden = hidden; } },
    querySelector: () => readout,
  };
  const api = {
    onCatAlc(fn) { this.sample = fn; },
    onSstvRigState(fn) { this.state = fn; },
  };
  const meter = js.slice(js.indexOf('const alcGroup ='), js.indexOf('let _pwrMax'));
  const listener = js.slice(js.indexOf('if (window.api.onSstvRigState)'), js.indexOf('// ---- Status lines over the pictures'));
  const rigButton = {};
  vm.runInNewContext(meter + listener, {
    window: { api }, AlcMeter: require('../lib/alc-meter'),
    document: { getElementById(id) { return ({ 'm-alc': group, 'alc-bar': bar })[id] || rigButton; } },
    atuBtn: rigButton, tripEl: {}, rigHasAtu: false, updateTxState() {}, fitCanvases() {},
  });
  const events = [];
  const settings = { activeRigId: 'one', catTarget: { type: 'serial' }, rigs: [] };
  const ctx = vm.createContext({
    settings, _metersSeenSession: new Set(), METER_KEYS: ['alc'], _activeRigForMeters: () => null,
    _currentAlc: 0, _currentAtuState: false, _swrTripped: false, _swrTripMessage: '',
    _stationSetupTxTest: null, _voiceTxCheck: null, win: null, vfoPopoutWin: null,
    jtcatPopoutWin: null, remoteServer: null, sendVfoState() {}, pushJtcatPopoutRigPower() {},
    sstvPowerState: () => null,
    sstvPopoutWin: { isDestroyed: () => false, webContents: { send(channel, data) {
      events.push(channel);
      if (channel === 'sstv-rig-state') api.state(data);
      if (channel === 'cat-alc') api.sample(data);
    } } },
  });
  for (const name of ['noteMeterSeen', 'vfoMetersAvailable', 'sendCatAlc', 'pushSstvRigState']) {
    const start = main.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name);
    vm.runInContext(main.slice(start, main.indexOf('\n}', start) + 2), ctx);
  }
  ctx.pushSstvRigState();
  assert.equal(group.hidden, true);
  events.length = 0;
  ctx.sendCatAlc(0);
  assert.deepEqual(events, ['sstv-rig-state', 'cat-alc']);
  assert.equal(group.hidden, false);
  assert.equal(readout.textContent, '0%');
  ctx.sendCatAlc(204);
  ctx.pushSstvRigState();
  assert.equal(readout.textContent, '80%');
  assert.equal(bar.style.width, '80%');
  settings.activeRigId = 'two';
  ctx.pushSstvRigState();
  assert.equal(readout.textContent, '—');
  assert.equal(bar.style.width, '0%');
  ctx._metersSeenSession.clear();
  ctx.pushSstvRigState();
  assert.equal(group.hidden, true);
});

test('VFO window: rows follow the list; with none the meter block is gone', () => {
  assert.ok(/if \(s && s\.meters\) \{ radioMeters = s\.meters; applyMeterRows\(\); \}/.test(vfo));
  assert.ok(/let radioMeters = null;/.test(vfo), 'nothing is drawn before main says what the radio reports');
  assert.ok(/classList\.toggle\('visible', !!vfoWidgets\.smeter && any\)/.test(vfo), 'the block shows only with at least one row');
  assert.ok(/function applyWidgets\(\) \{[\s\S]{0,400}applyMeterRows\(\);/.test(vfo), 'the widget toggle cannot bring back empty rows');
});

// K3SBP 2026-10-18 (potacat-app txpower-echo-after-suppression): a phone-set TX
// power or RF gain never echoed back on a Flex over LAN — the radio's readback
// landed inside the 500 ms echo-suppress window and nothing broadcast after it.
test('TX power and RF gain set from ECHOCAT are confirmed once the echo window closes', () => {
  assert.ok(/let _rfGainEchoTimer = null;\s*let _txPowerEchoTimer = null;/.test(main), 'one timer per level');
  assert.ok(/_txPowerSuppressBroadcast = Date\.now\(\) \+ 500;\s*if \(_txPowerEchoTimer\) clearTimeout\(_txPowerEchoTimer\);\s*_txPowerEchoTimer = setTimeout\(\(\) => \{ _txPowerEchoTimer = null; broadcastRemoteRadioStatus\(\); \}, 550\);/.test(main),
    'set-txpower re-broadcasts the status after the 500 ms window');
  assert.ok(/_rfGainSuppressBroadcast = Date\.now\(\) \+ 500;[^\n]*\n\s*if \(_rfGainEchoTimer\) clearTimeout\(_rfGainEchoTimer\);\s*_rfGainEchoTimer = setTimeout\(\(\) => \{ _rfGainEchoTimer = null; broadcastRemoteRadioStatus\(\); \}, 550\);/.test(main),
    'set-rfgain does the same');
  // The window the timer outlives: the status builder still blanks the field inside it.
  assert.ok(/now < _txPowerSuppressBroadcast\) \|\| !txPowerKnown\) \? undefined : _currentTxPower/.test(main), 'suppression inside the window is unchanged');
  // N4RDX 2026-10-14: an unread level (0 = unknown) is left out, never sent as 0 W.
  assert.ok(/const txPowerKnown = _currentTxPower > 0 \|\| !!\(_lastPowerReadback && _lastPowerReadback\.at\);/.test(main), 'unknown TX power is not reported as 0 W');
});

console.log(`\nVFO meters: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
