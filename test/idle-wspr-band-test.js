#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// artificialjumpprotection (IC-7100, no HF antenna, 2026-11-05): idle-RX WSPR
// went to 20 m with 20 m turned off in the rig's bands, and 2 m was not on
// offer though the WSPR table has its dial (144.489).
// Below that: idle JTTY and JS8 went to 20 m or 40 m on a radio with neither.
// Run: node test/idle-wspr-band-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const W = require('../lib/idle-wspr-band');
const wsprBands = require('../lib/wspr/bands');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}

test('2 m is an idle WSPR band, with the 144.489 dial', () => {
  assert.ok(W.IDLE_WSPR_BANDS.includes('2m'));
  assert.strictEqual(wsprBands.dialForBand('2m'), 144.489);
  for (const b of W.IDLE_WSPR_BANDS) assert.ok(wsprBands.dialForBand(b), b + ' has a dial');
});

test('a VHF-only radio with 20 m saved listens on 2 m, never 20 m', () => {
  assert.strictEqual(W.pickIdleWsprBand('20m', ['2m', '70cm']), '2m');
});

test('the saved band is kept when the radio has it; an unrestricted radio keeps it too', () => {
  assert.strictEqual(W.pickIdleWsprBand('17m', ['40m', '20m', '17m']), '17m');
  assert.strictEqual(W.pickIdleWsprBand('20m', null), '20m');
  assert.strictEqual(W.pickIdleWsprBand('2m', null), '2m');
});

test('a saved band that is not an idle band, or none at all: the first band the radio has', () => {
  assert.strictEqual(W.pickIdleWsprBand('6m', ['6m', '30m']), '30m');
  assert.strictEqual(W.pickIdleWsprBand(undefined, ['15m', '10m']), '15m');
  assert.strictEqual(W.pickIdleWsprBand('20m', ['6m', '70cm']), null, 'nothing to listen on');
});

test('the WSPR hop skips bands the radio is not used on', () => {
  assert.deepStrictEqual(W.hopBandsForRig(['40m', '20m', '2m'], ['2m', '40m']), ['40m', '2m']);
  assert.deepStrictEqual(W.hopBandsForRig(['40m', '20m'], null), ['40m', '20m']);
});

test('main uses it for the idle start, the settings it hands out and the hop; the Settings dropdown offers 2 m', () => {
  const main = readSrc(path.join(__dirname, '..', 'main.js'));
  assert.ok(/const band = idleHfBand\.startBand\('wspr'\);/.test(main));
  assert.ok(/idleWsprBand: IdleWsprBand\.pickIdleWsprBand\(settings\.idleWsprBand, activeRigBands\(\)\)/.test(main));
  assert.ok(/const bands = IdleWsprBand\.hopBandsForRig\(jtcatWsprHopBands, activeRigBands\(\)\);/.test(main));
  const html = readSrc(path.join(__dirname, '..', 'renderer', 'index.html'));
  const settingsSel = html.slice(html.indexOf('id="set-idle-wspr-band"'), html.indexOf('</select>', html.indexOf('id="set-idle-wspr-band"')));
  assert.ok(/value="2m"/.test(settingsSel)); // the Welcome no longer carries Idle Mode (a shorter first run)
});

// Idle JTTY, JS8, WSPR and PSK31 on a radio without their bands. This runs main.js's own idle
// tick, start and JS8 band move, with the radio and the windows as fakes.
const { createIdleHfBand, NOT_SET_UP } = require('../lib/idle-hf-band');
function idleRig({ mode, bands, day = true, hz = 145500000, paused = false, winlink = false, set = {} }) {
  const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
  const cut = (from) => { const i = main.indexOf(from); assert.ok(i >= 0, from); return main.slice(i, main.indexOf('\n}\n', i) + 3); };
  const table = main.match(/const JS8_DIAL_KHZ = \{[^}]*\};/)[0];
  const dials = main.match(/const JTTY_IDLE_DIALS = \{[^}]*\};/)[0] + main.match(/const PSK_IDLE_DIALS = \{[^}]*\};/)[0];
  const x = { bands, day, hz, now: 1e12, log: [], tuned: [], opened: [], begun: 0, saved: 0, resumed: 0, winlinkStarts: 0 };
  x.settings = { enableAutoSstv: true, idleRxMode: mode, autoSstvInactivityMin: 90, jtcatLastMode: 'FT8', jtcatLastBandFreq: 14074, ...set };
  const names = { x, createIdleHfBand, IdleHfBand: { NOT_SET_UP }, IdleRadioUse: require('../lib/idle-radio-use'), IdleWsprBand: W, wsprBands, FreqDots: require('../lib/freq-dots') };
  const src = `
    const settings = x.settings, app = { isPackaged: true }, process = { env: {} }, console = { log() {} }, Date = { now: () => x.now };
    let autoSstvTimer = null, autoSstvActive = false, autoIdleJtcatActive = false, autoIdleJs8Active = false, autoIdleAprsActive = false, autoIdleWinlinkActive = false;
    let autoIdleRxLabel = null, autoIdleJttyBand = null, autoIdlePrevJtcatMode = null, autoIdleJtcatOpenedPopout = false, autoIdleJs8OpenedPopout = false, autoIdleAprsOwnsListen = false;
    let _autoRxDeferLogged = false, _autoRxAprsDeferLogged = false, _idleRxCheckingRadio = false, idlePolePaused = ${paused}, lastActivityTime = 0, autoSstvCurrentFreq = 0;
    let autoSstvPrevFreq, autoSstvPrevMode, autoSstvOpenedPopout, idleRxHome = null, _currentMode = 'FM', remoteServer = null, jtcatPopoutWin = null, js8PopoutWin = null, sstvPopoutWin = null, openSstvPopout = null;
    let js8RxAssembler, _jtcatExpectedDialHz; class Js8RxAssembler {}
    const cat = { connected: true, resumePolling() { x.resumed++; }, tune(hz) { x.tuned.push(hz / 1000); } };
    const sendCatLog = (s) => x.log.push(s), saveSettings = () => { x.saved++; }, pushActivityState = () => {}, js8DropTx = () => {};
    const tuneRadio = (khz) => { x.tuned.push(khz); x.hz = khz * 1000; };
    const activeRigBands = () => x.bands, isDaytimeAtStation = () => x.day, isRemoteMode = () => false, scanStateNow = () => null, aprsListenHoldsRadio = () => false, autoSstvBlockedByJtcat = () => false, getSstvAutoFreq = () => null;
    const winlinkListenSettings = () => ({ on: ${winlink} }), winlinkListenStartIdle = () => { x.winlinkStarts++; }, idleRxBegin = () => { x.begun++; }, jtcatJttyRxQueue = (u) => x.log.push(u.text);
    // The windows tune as they open: JTCAT to the saved band, JS8 when its engine starts.
    const openJtcatPopout = () => { x.opened.push('jtcat'); tuneRadio(settings.jtcatLastBandFreq); };
    const ipcMain = { emit: () => { x.opened.push('js8'); js8QsyOnStart(); } };
    const setInterval = (fn) => { x.tick = fn; return 1; }, clearInterval = () => {};
    ${table}\n${dials}
    ${(main.match(/const idleHfBand = .*/) || [''])[0].replace('IdleHfBand.createIdleHfBand', 'createIdleHfBand')}
    ${['function js8TuneBand(', 'function js8OnJs8Dial(', 'function js8DefaultBand(', 'function js8QsyOnStart(', 'function autoIdleJttyFollowSun(', 'function startAutoSstvTimer(', 'function stopAutoSstvTimer(', 'function triggerAutoSstv('].map(cut).join('\n').replace(/_currentFreqHz/g, 'x.hz')}
    x.active = () => autoSstvActive; x.js8Engine = () => js8QsyOnStart(); x.used = () => { lastActivityTime = x.now; };
    startAutoSstvTimer();`;
  new Function(...Object.keys(names), src)(...Object.values(names));
  return x;
}
const VHF = ['2m', '70cm', '23cm'], HF = ['80m', '40m', '20m', '10m'];

for (const mode of ['jtty', 'js8']) {
  const day = mode === 'jtty' ? 14090 : 14078, night = mode === 'jtty' ? 7090 : 7078;
  test(`idle ${mode} on a VHF-only radio: no tune, no window, nothing saved, one line that says why`, () => {
    const x = idleRig({ mode, bands: VHF });
    x.tick(); x.tick(); x.tick();
    assert.deepStrictEqual([x.tuned, x.opened, x.begun, x.saved, x.active()], [[], [], 0, 0, false]);
    assert.strictEqual(x.settings.jtcatLastMode, 'FT8', 'the JTCAT mode is as the operator left it');
    assert.strictEqual(x.log.length, 1, x.log.join('\n'));
    assert.ok(x.log[0].includes(mode.toUpperCase()) && x.log[0].includes(NOT_SET_UP), x.log[0]);
    x.used(); x.now += 2 * 3600000; x.tick();
    assert.strictEqual(x.log.length, 2, 'said again the next time the radio is idle');
  });
  test(`idle ${mode} on a VHF-only radio leaves paused CAT polling paused (no resume every minute)`, () => {
    const x = idleRig({ mode, bands: VHF, paused: true });
    x.tick(); x.tick(); x.tick();
    assert.strictEqual(x.resumed, 0);
  });
  test(`idle ${mode}: an HF radio, and one whose bands are not known, go where they always went`, () => {
    for (const bands of [HF, null]) {
      for (const [d, khz] of [[true, day], [false, night]]) {
        const x = idleRig({ mode, bands, day: d });
        x.tick();
        assert.deepStrictEqual([x.tuned, x.begun, x.active()], [[khz], 1, true], `${bands} ${d}`);
      }
    }
  });
  test(`idle ${mode}: a radio with one of the two bands uses that one, as SSTV does`, () => {
    const x = idleRig({ mode, bands: ['40m', '10m'], day: true });
    x.tick();
    assert.deepStrictEqual(x.tuned, [night]);
  });
  test(`idle ${mode}: a change to an HF radio while idle lets it start on the next tick`, () => {
    const x = idleRig({ mode, bands: VHF });
    x.tick(); x.bands = HF; x.tick();
    assert.deepStrictEqual(x.tuned, [day]);
  });
}

test('idle jtty: sunset and sunrise still move an HF radio; one changed to a VHF-only radio stays put', () => {
  const x = idleRig({ mode: 'jtty', bands: HF });
  x.tick(); x.day = false; x.tick();
  assert.deepStrictEqual(x.tuned, [14090, 7090]);
  assert.ok(x.log.some((l) => /^Band changed to 40m \(.*\) at sunset$/.test(l)), x.log.join('\n'));
  x.bands = VHF; x.day = true; x.tick();
  assert.deepStrictEqual(x.tuned, [14090, 7090]);
});

test('idle js8: a radio changed to VHF-only before the engine starts again is not tuned', () => {
  const x = idleRig({ mode: 'js8', bands: HF });
  x.tick(); x.bands = VHF; x.hz = 145500000; x.js8Engine();
  assert.deepStrictEqual(x.tuned, [14078]);
});

test('idle js8 on a radio already on a JS8 dial it has: starts there without a tune, as before', () => {
  const x = idleRig({ mode: 'js8', bands: ['10m', '6m'], hz: 28078000 });
  x.tick();
  assert.deepStrictEqual([x.opened, x.tuned], [['js8'], []]);
});

test('a mode picked while idle (Settings or the phone) is judged on the next tick', () => {
  const x = idleRig({ mode: 'jtty', bands: VHF });
  x.tick(); x.settings.idleRxMode = 'wspr'; x.tick();
  assert.deepStrictEqual(x.tuned, [144489]);
});

for (const mode of ['wspr', 'psk31']) {
  const name = mode.toUpperCase(), key = mode === 'wspr' ? 'idleWsprBand' : 'idlePskBand';
  const khz = mode === 'wspr' ? { d: 14096, n: 7039, m17: 18105 } : { d: 14070, n: 7070, m17: 18100 };
  // 70 cm and 23 cm: none of the idle bands of either mode.
  const NONE = ['70cm', '23cm'];
  test(`idle ${mode} on a radio with none of its bands: no tune, no window, nothing saved, one line that says why`, () => {
    const x = idleRig({ mode, bands: NONE, paused: true });
    x.tick(); x.tick(); x.tick();
    assert.deepStrictEqual([x.tuned, x.opened, x.begun, x.saved, x.resumed, x.active()], [[], [], 0, 0, 0, false]);
    assert.strictEqual(x.settings.jtcatLastMode, 'FT8');
    assert.strictEqual(x.log.length, 1, x.log.join('\n'));
    assert.ok(x.log[0].includes(name + ' receive not started'), x.log[0]);
  });
  test(`idle ${mode}: a radio that has the chosen band, and one whose bands are not known, go where they always went`, () => {
    for (const bands of [['40m', '20m', '17m'], null]) {
      for (const [set, want] of [[{}, khz.d], [{ [key]: '17m' }, khz.m17], [{ [key]: '40m' }, khz.n]]) {
        for (const day of [true, false]) {
          const x = idleRig({ mode, bands, set, day });
          x.tick();
          assert.deepStrictEqual([x.tuned, x.begun], [[want], 1], `${bands} ${JSON.stringify(set)}`);
          assert.ok(!x.log.some((l) => /instead/.test(l)));
        }
      }
    }
  });
  test(`idle ${mode}: without the chosen band it uses one the radio has, says so, and keeps the choice`, () => {
    const x = idleRig({ mode, bands: ['40m', '70cm'], set: { [key]: '17m' } });
    x.tick();
    assert.deepStrictEqual(x.tuned, [khz.n]);
    assert.ok(x.log[0].includes(`${name}: 17m is not one of this radio's bands`) && x.log[0].includes('listening on 40m instead'), x.log[0]);
    assert.strictEqual(x.settings[key], '17m');
  });
  test(`idle ${mode}: a change to a radio with the band while idle lets it start on the next tick`, () => {
    const x = idleRig({ mode, bands: NONE });
    x.tick(); x.bands = HF; x.tick();
    assert.deepStrictEqual(x.tuned, [khz.d]);
  });
}

test('idle psk31 on a VHF-only radio does not start; without the choice it takes 20 m by day, 40 m at night, then any it has', () => {
  const run = (o) => { const x = idleRig({ mode: 'psk31', set: { idlePskBand: '17m' }, ...o }); x.tick(); return x.tuned; };
  assert.deepStrictEqual(run({ bands: VHF }), []);
  assert.deepStrictEqual([run({ bands: HF, day: true }), run({ bands: HF, day: false })], [[14070], [7070]]);
  assert.deepStrictEqual(run({ bands: ['10m', '6m'] }), [28120]);
});

test('idle wspr with band hopping: hop bands outside its own list count, only with hopping on, only those the radio has', () => {
  const run = (hop, bands) => { const x = idleRig({ mode: 'wspr', bands, set: { idleWsprBandHop: hop, wsprHopBands: ['20m', '80m', '6m'] } }); x.tick(); return x.tuned; };
  assert.deepStrictEqual(run(true, ['80m', '6m']), [3569]);
  assert.deepStrictEqual(run(false, ['80m', '6m']), []);
  assert.deepStrictEqual(run(true, ['70cm']), []);
});

test('answering Winlink calls when idle is not held off by the JTTY check', () => {
  const x = idleRig({ mode: 'jtty', bands: VHF, winlink: true });
  x.tick();
  assert.strictEqual(x.winlinkStarts, 1);
});

console.log(`\nIdle WSPR band: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
