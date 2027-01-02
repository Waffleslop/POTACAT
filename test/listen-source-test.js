#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
/**
 * Who you hear: the radio, or the SDR where the radio cannot go (Casey
 * 2026-10-30: "I may be making a QSO on HF via my Flex, then want to check
 * weather on NOAA ... I should only hear NOAA from the SDR, and when I go
 * back to a freq my Flex can reach, I should only hear my Flex.").
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const L = require('../lib/listen-source');
const { RIG_MODELS } = require('../lib/rig-models');

const ROOT = path.join(__dirname, '..');
let passed = 0, failed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}
const FLEX = RIG_MODELS['FLEX-8400/8600'].rxHz;
const V4 = L.sdrReach({ kind: 'rtl_tcp', tunerType: 6, directSampling: 'off' });

console.log('Reach');
check('the 8600 receives 30 kHz to 54 MHz; an RTL-SDR V4 (R828D) 500 kHz to 1.7 GHz; a Kiwi HF', () => {
  assert.deepStrictEqual(FLEX, [[30e3, 54e6]]);
  assert.ok(L.covers(FLEX, 14.25e6) && L.covers(FLEX, 50.1e6) && !L.covers(FLEX, 162.475e6));
  assert.ok(L.covers(V4, 162.475e6) && L.covers(V4, 147.51e6) && L.covers(V4, 14.25e6));
  assert.ok(L.covers(L.sdrReach({ kind: 'kiwisdr' }), 7.2e6) && !L.covers(L.sdrReach({ kind: 'kiwisdr' }), 162e6));
});
check('an R820T hears from 24 MHz unless direct sampling is on; an unknown tuner gets the assumed range; a WebSDR has none', () => {
  assert.ok(!L.covers(L.sdrReach({ kind: 'rtl_tcp', tunerType: 5, directSampling: 'off' }), 7e6));
  assert.ok(L.covers(L.sdrReach({ kind: 'rtl_tcp', tunerType: 5, directSampling: 'q' }), 7e6));
  assert.deepStrictEqual(L.sdrReach({ kind: 'rtl_tcp', tunerType: null }), L.RTL_TCP_ASSUMED);
  assert.strictEqual(L.sdrReach({ kind: 'websdr' }), null);
  assert.ok(!L.covers(null, 7e6));
});
check('every model with a receive range covers every band it lists', () => {
  const { BANDS } = require('../lib/bands');
  for (const [name, m] of Object.entries(RIG_MODELS)) {
    if (!Array.isArray(m.rxHz)) continue;
    for (const r of m.rxHz) assert.ok(r[0] < r[1], name);
    for (const b of m.bands || []) { const e = BANDS[b]; if (e) assert.ok(L.covers(m.rxHz, e.lower * 1e6 + 1), `${name} lists ${b} but its receive range misses it`); }
  }
});
check('#447: the FTX-1 hears GMRS and the rest of its real range (Yaesu manual EH084M201, p.80)', () => {
  for (const name of ['FTX-1 Field', 'FTX-1 Optima']) {
    const rx = RIG_MODELS[name].rxHz;
    assert.deepStrictEqual(rx, [[30e3, 174e6], [400e6, 470e6]], name);
    assert.strictEqual(L.decide(462.5625e6, rx, null).source, 'rig', name + ': GMRS channel 1');
    assert.strictEqual(L.decide(467.7125e6, rx, null).source, 'rig', name + ': GMRS channel 22');
    assert.strictEqual(L.decide(162.475e6, rx, null).source, 'rig', name + ': NOAA weather');
    assert.strictEqual(L.decide(146.52e6, rx, null).source, 'rig', name + ': 2 m');
    assert.strictEqual(L.decide(14.074e6, rx, null).source, 'rig', name + ': 20 m');
    assert.notStrictEqual(L.decide(300e6, rx, null).source, 'rig', name + ': 300 MHz is outside both ranges');
    assert.notStrictEqual(L.decide(480e6, rx, null).source, 'rig', name + ': above 470 MHz');
  }
});

console.log('The decision (Casey\'s table)');
const sdr = { connected: true, reach: V4, manual: false };
check('14.250: the Flex, SDR connected or not', () => {
  assert.strictEqual(L.decide(14.25e6, FLEX, sdr).source, 'rig');
  assert.strictEqual(L.decide(14.25e6, FLEX, null).source, 'rig');
});
check('162.475 and 147.510: the SDR, because the Flex cannot go there', () => {
  assert.deepStrictEqual(L.decide(162.475e6, FLEX, sdr), { source: 'sdr', reason: 'out-of-rig-reach' });
  assert.strictEqual(L.decide(147.51e6, FLEX, sdr).source, 'sdr');
});
check('back to 14.250: the Flex again', () => {
  assert.strictEqual(L.decide(14.25e6, FLEX, sdr).source, 'rig');
});
check('an SDR that is held back: the refusal says so, and does not ask for an SDR the operator has (#1591)', () => {
  const held = 'Shack dongle failed a moment ago. POTACAT waits 20 s before trying it again by itself.';
  const r = L.refusal(162.55e6, { source: 'none', reason: 'rig-only' }, 'IC-7300', null, { held });
  assert.ok(r.startsWith('162.550') && r.includes("outside IC-7300's range. " + held) && !/Add an SDR/.test(r), r);
  assert.strictEqual(L.refusal(162.55e6, { source: 'none', reason: 'no-rig' }, 'x', null, { held }), 'No radio is connected. ' + held);
  const band = L.refusal(144.2e6, { source: 'none', reason: 'rig-only' }, 'x', null, { held, unlistedBand: '2m' });
  assert.ok(/tick it under/.test(band) && band.endsWith('Edit). ' + held), band);
});
check('450 MHz with no SDR, or an SDR that cannot hear it: refused with a reason', () => {
  assert.deepStrictEqual(L.decide(450e6, FLEX, null), { source: 'none', reason: 'rig-only' });
  assert.deepStrictEqual(L.decide(450e6, FLEX, { connected: true, reach: [[0, 30e6]], manual: false }), { source: 'none', reason: 'neither' });
  assert.deepStrictEqual(L.decide(450e6, null, null), { source: 'none', reason: 'no-rig' });
});
check('the operator\'s own choice of the SDR stays wherever the dial goes (local QRM on HF)', () => {
  assert.deepStrictEqual(L.decide(14.25e6, FLEX, { ...sdr, manual: true }), { source: 'sdr', reason: 'chosen' });
});
check('an SDR whose greeting has not named the tuner yet is trusted off the rig\'s range', () => {
  assert.strictEqual(L.decide(162.475e6, FLEX, { connected: true, reach: null, manual: false }).source, 'sdr');
});
check('the refusal names the frequency, the radio and the way out', () => {
  const r = L.refusal(450e6, L.decide(450e6, FLEX, null), 'FLEX-8400/8600');
  assert.ok(/450\.000\.00 MHz/.test(r) && /FLEX-8400\/8600/.test(r) && /WebSDR/.test(r), r);
  assert.ok(/cannot receive it either/.test(L.refusal(450e6, { source: 'none', reason: 'neither' }, 'the radio', 'pi')));
  assert.strictEqual(L.fmtMhz(162475000), '162.475.00 MHz'); // the VFO way (Casey 2026-11-11)
  assert.strictEqual(L.fmtMhz(14250000), '14.250.00 MHz');
});

check('#277: a ham band the rig is not set up for says where to tick it, not "add an SDR"', () => {
  const HF6 = [[30e3, 54e6]];
  const r = L.refusal(144.2e6, L.decide(144.2e6, HF6, null), 'KX2/KX3', null, { unlistedBand: '2m' });
  assert.ok(/144\.200\.00 MHz/.test(r) && /2m/.test(r) && /KX2\/KX3/.test(r), r);
  assert.ok(/Check all bands you can use with this radio/.test(r) && /Settings > Radio > Edit/.test(r), r);
  assert.ok(!/WebSDR/.test(r), r);
  assert.ok(/WebSDR/.test(L.refusal(162.475e6, L.decide(162.475e6, HF6, null), 'KX2/KX3', null, { unlistedBand: '' })), 'off the ham bands: the SDR advice stays');
  assert.ok(/No radio is connected/.test(L.refusal(144.2e6, { source: 'none', reason: 'no-rig' }, 'x', null, { unlistedBand: '2m' })));
});
check('#277: main names an unlisted ham band in the refusal', () => {
  const m = readSrc(path.join(ROOT, 'main.js'));
  assert.ok(m.includes('ListenSource.refusal(hz, d, rigName, kiwiLiveHost, { unlistedBand: rig.unlistedBand(hz), held: held[0] })') && /unlistedBand: unlistedRigBand\b/.test(m));
  assert.ok(/held\.push\(gate\.why\)/.test(m) && /listenSdrConnectFor\(hz, mode, '[^\n]*', held\)\) return 'sdr'/.test(m));
  assert.ok(/function unlistedRigBand\(hz\) \{[\s\S]{0,400}model\.rxHz[\s\S]{0,400}RigBands\.allowed\(bands, band\)/.test(m));
});

console.log('Wiring');
const main = readSrc(path.join(ROOT, 'main.js'));
check('the SDR files are given the real radio, dial, decoder and scope, and their messages are registered', () => {
  for (const want of ['const radioDial = () => ({ hz: _currentFreqHz, mode: _currentMode });',
    'engines: () => ({ jtcatManager, ft8Engine }), jtcatDialHz: () => _jtcatExpectedDialHz,',
    '{ reachNow: rigReachNow, unlistedBand: unlistedRigBand, name: getActiveRigModelName, sdrOnly: sdrOnlyNow }',
    'if (remoteAudioWin && !remoteAudioWin.isDestroyed()) remoteAudioWin.webContents.send(channel, payload);',
    'const listenSdr = sdrListen.listenSdr;', 'sdr: sdrListen, jtcat: jtcatSdr, scope: scopeForSdr }',
    '{ shareFor: rtlTcpScopeShareFor, sdrConnectFor: sdrConnectSettingsFor, rtlTcpFor: rtlTcpSdrSettingsFor }', '\n  sdrConnect.register();\n']) assert.ok(main.includes(want), want);
});
const app = readSrc(path.join(ROOT, 'renderer/app.js'));
const vfo = readSrc(path.join(ROOT, 'renderer/vfo-popout.html'));
const preload = readSrc(path.join(ROOT, 'preload.js'));
check('tuneRadio asks the arbiter before anything moves; only the radio case carries on', () => {
  const i = main.indexOf("const who = sdrListen.listenSdrArbitrate(freqHz, mode, origin);");
  const j = main.indexOf('// Auto-tune KiwiSDR WebSDR to follow');
  const k = main.indexOf('cat.tune(tuneFreqHz, mode,');
  assert.ok(i > 0 && i < j && j < k);
  assert.ok(/if \(who !== 'rig'\) return;/.test(main));
});
check('the SDR speaks only while live; its idle connection is kept', () => {
  // #243: JTCAT's WebSDR feed may come first (it decodes whether or not the SDR is heard);
  // nothing that plays the SDR runs before the live gate.
  assert.ok(/kiwiClient\.on\('audio', [^\n]*=> \{\s+jtcat\.sdrAudio\(pcmFloat, sampleRate\);\s+if \(!sdr\.listenSdr\.live\) return;/.test(main));
  const idle = /function kiwiGoIdle\(why\) \{[\s\S]*?\n\}/.exec(main)[0];
  assert.ok(!/disconnect\(\)/.test(idle), 'idle never disconnects');
  assert.ok(/sendCatFrequency\(dial\(\)\.hz\)/.test(idle), 'the readouts return to the radio');
});
check('while the SDR holds a frequency the radio cannot reach, the radio\'s dial is tracked, not shown, and the status says what you hear', () => {
  assert.ok(/function sdrHoldsDial\(\) \{ return !!\(listenSdr\.live && listenSdr\.auto\); \}/.test(main));
  assert.ok(/if \(sdrListen\.sdrHoldsDial\(\) && hz !== listenSdr\.hz\) \{ _currentFreqHz = hz; return; \}/.test(main));
  assert.ok(/if \(!\(sdrListen\.sdrHoldsDial\(\) && hz === listenSdr\.hz\)\) _currentFreqHz = hz;/.test(main));
  assert.ok(/freq: sdrListen\.displayFreqHz\(\) \|\| 0,/.test(main));
  assert.ok(/undefined : \(sdrListen\.displayFreqHz\(\) \|\| 0\);/.test(main));
  assert.ok(/undefined : \(sdrListen\.displayMode\(\) \|\| ''\);/.test(main));
});
check('a Flex pan is never asked to centre on the SDR\'s frequency', () => {
  assert.ok(/if \(sdrListen\.sdrHoldsDial\(\) && hz === listenSdr\.hz && yaesuScopeState\.source !== 'sdr'\) \{ hz = _currentFreqHz;/.test(main), 'the gate lives in yaesuScopeNoteFrequency');
});
// GitHub #117 (df1vb IC-7100 + WebSDR): a CHOSEN SDR is live with
// listenSdr.hz never set; keyed on live alone, every readout froze.
check('an SDR the operator chose follows the dial: the readouts show the radio', () => {
  const src = main.slice(main.indexOf('function sdrHoldsDial()'), main.indexOf('function displayMode()'));
  const fns = src + main.slice(main.indexOf('function displayMode()'), main.indexOf('\n', main.indexOf('function displayMode()')));
  const run = (live, auto, hz) => new Function('listenSdr', 'dial',
    fns + '\nreturn [displayFreqHz(), displayMode()];')({ live, auto, hz, mode: 'FM' }, () => ({ hz: 14285000, mode: 'USB' }));
  assert.deepStrictEqual(run(true, false, 0), [14285000, 'USB'], 'chosen SDR: the dial');
  assert.deepStrictEqual(run(true, true, 162550000), [162550000, 'FM'], 'SDR took over: what you hear');
  assert.deepStrictEqual(run(false, false, 0), [14285000, 'USB'], 'no SDR: the dial');
});
check('PTT is refused while the SDR is live for a frequency the radio cannot reach', () => {
  assert.ok(/if \(state && listenSdr\.live && listenSdr\.auto\) \{[\s\S]{0,600}return false;\s+\}/.test(main));
});
check('an operator\'s own SDR pick goes live at once; an automatic one waits for the arbiter', () => {
  assert.ok(/if \(kiwiManual\) kiwiGoLive\(false\);\s+else \{ broadcastKiwiStatus\(false, \{ available: true \}\); listenSdrResume\(\); \}/.test(main));
  assert.ok(/\{ host: rawHost, port: rawPort, password, tls: tlsAsked \}/.test(main));
});
check('the main window learns the SDR\'s reach, and Landmarks shows what it can hear', () => {
  assert.ok(/onKiwiStatus: \(cb\) => ipcRenderer\.on\('kiwi-status'/.test(preload));
  assert.ok(/setTimeout\(sdrListen\.kiwiStatusHint, 500\)/.test(main));
  assert.ok(/function lmkViaSdr\(lm\)/.test(app) && /ok: L\.receivable\(lm, rigBandsList\) \|\| viaSdr, viaSdr/.test(app));
  assert.ok(/class="lmk-sdr"/.test(app));
  assert.ok(/<script src="\.\.\/lib\/listen-source\.js"><\/script>/.test(readSrc(path.join(ROOT, 'renderer/index.html'))));
});
check('one volume knob: the VFO monitor volume drives the SDR audio too', () => {
  assert.ok(/kiwiVolume = monitorVolume;\s+if \(kiwiGainNode\) kiwiGainNode\.gain\.value = kiwiVolume;/.test(vfo));
  // The SDR card's own slider is shown only while VOL is off screen (#118,
  // test/vfo-sdr-volume-test.js) and moves the same value.
  assert.ok(/function syncSdrVolumeRow\(\)/.test(vfo));
});

// ── A radio known only by its bands (no published rxHz) ──────────────────────
const RigBands = require('../lib/rig-bands');
const { BANDS } = require('../lib/bands');
const rangesFor = (model) => (RigBands.bandsForRig(null, model, RIG_MODELS[model]) || [])
  .map((b) => BANDS[b]).filter(Boolean).map((e) => [e.lower * 1e6, e.upper * 1e6]);
check('a radio with no published range (HF + 2 m + 70 cm, guessed) reaches NOAA weather 162.45 MHz and marine 156.8 MHz', () => {
  // The guess, for the 32 models with no rxHz (the FTX-1 had one until #447).
  const reach = L.generalCoverage([[1.8e6, 2e6], [14e6, 14.35e6], [50e6, 54e6], [144e6, 148e6], [420e6, 450e6]]);
  assert.ok(L.covers(reach, 162.45e6) && L.covers(reach, 156.8e6));
  assert.strictEqual(L.decide(162.45e6, reach, null).source, 'rig');
});
check('the FTX-1 published range reaches NOAA weather and marine too', () => {
  const rx = RIG_MODELS['FTX-1 Field'].rxHz;
  assert.ok(L.covers(rx, 162.45e6) && L.covers(rx, 156.8e6));
});
check('an HF + 6 m radio still hands a 2 m click to the SDR', () => {
  const reach = L.generalCoverage([[1.8e6, 2e6], [14e6, 14.35e6], [50e6, 54e6]]);
  assert.ok(!L.covers(reach, 146.52e6));
  assert.strictEqual(L.decide(146.52e6, reach, sdr).source, 'sdr');
});
check('an HF radio hears WWV on 10 MHz between its bands', () => {
  assert.ok(L.covers(L.generalCoverage([[7e6, 7.3e6], [14e6, 14.35e6]]), 10e6));
});
check('no bands known: generalCoverage says nothing (main then never refuses)', () => {
  assert.strictEqual(L.generalCoverage([]), null);
  assert.strictEqual(L.generalCoverage(null), null);
});
check('main uses it for a rig known only by its bands; a published range still wins', () => {
  const at = main.indexOf('function rigReachNow()');
  const body = main.slice(at, main.indexOf('\n}', at));
  assert.ok(/if \(model && Array\.isArray\(model\.rxHz\) && model\.rxHz\.length\) return model\.rxHz;/.test(body));
  assert.ok(/return ListenSource\.generalCoverage\(out\) \|\| \[\[0, Infinity\]\];/.test(body));
});
check('main has BANDS in scope (hoogskev 11-01: the loop threw a ReferenceError, so every rig fell to the catch)', () => {
  assert.ok(/const \{[^}]*BANDS[^}]*\} = require\('\.\/lib\/bands'\)/.test(main), 'BANDS imported from lib/bands');
  // Run the loop body as main does, with the real table: an FTX-1's bands reach 70 cm.
  const { BANDS } = require('../lib/bands');
  const out = [];
  for (const b of ['160m', '20m', '6m', '2m', '70cm']) { const e = BANDS[b]; if (e) out.push([Math.round(e.lower * 1e6), Math.round(e.upper * 1e6)]); }
  const reach = L.generalCoverage(out);
  assert.ok(L.covers(reach, 162.55e6), 'NOAA between 2 m and 70 cm');
  assert.ok(!L.covers(reach, 1.2e9), 'not above the top band');
});

check('the VFO knob and wheel never step from an unknown dial of 0 (hoogskev 0.017.200)', () => {
  const vfo = readSrc(path.join(ROOT, 'renderer/vfo-popout.html'));
  // The knob (processDelta) and stepTune, which the wheel, the Step buttons
  // and the arrow keys share (#256).
  assert.strictEqual((vfo.match(/if \(vfoLocked \|\| !currentFreqHz\) return( false)?;/g) || []).length, 2);
  assert.ok(/function handleFreqWheel\(e\) \{[\s\S]*?stepTune\(dir\);\n\}/.test(vfo), 'the wheel steps through stepTune');
});

// #329 (Casey 2026-11-10): Channels and Landmarks "on the wire so ECHOCAT
// can tune to them - especially on SDRs". A phone tune used to be refused
// with no radio link or a no-CAT rig even when an SDR could hear it.
check('#329: a phone tune with no radio control goes to the SDR when one can hear it', () => {
  const NOAA = 162550000, CB9 = 27065000;
  const rtl = { connected: true, reach: V4, manual: false };
  const kiwi = { connected: true, reach: L.KIWI_REACH, manual: false };
  assert.strictEqual(L.routeWithoutRig(NOAA, null, rtl, false), 'sdr', 'no radio, rtl_tcp covers NOAA');
  assert.strictEqual(L.routeWithoutRig(NOAA, null, kiwi, false), 'none', 'a KiwiSDR does not reach 162 MHz');
  assert.strictEqual(L.routeWithoutRig(CB9, null, kiwi, false), 'sdr', 'CB 9 on a KiwiSDR');
  assert.strictEqual(L.routeWithoutRig(NOAA, null, null, true), 'connect', 'a listed SDR is brought up');
  assert.strictEqual(L.routeWithoutRig(NOAA, null, null, false), 'none');
  assert.strictEqual(L.routeWithoutRig(NOAA, null, { connected: true, reach: null, manual: false }, false), 'sdr', 'reach not known yet: benefit of the doubt, as decide()');
  assert.strictEqual(L.routeWithoutRig(14074000, null, { connected: true, reach: V4, manual: true }, false), 'sdr', 'the SDR the operator chose');
  // A no-CAT radio still hears its own range: set it by hand, as before.
  assert.strictEqual(L.routeWithoutRig(14074000, [[30e3, 54e6]], rtl, true), 'hand');
  assert.strictEqual(L.routeWithoutRig(NOAA, [[30e3, 54e6]], rtl, false), 'sdr', 'no-CAT HF radio, NOAA through the SDR');
});
check('#329: the ECHOCAT tune handler asks routeWithoutRig before refusing', () => {
  const main = readSrc(path.join(ROOT, 'main.js'));
  const at = main.indexOf("remoteServer.on('tune', ({ freqKhz, mode, bearing, channelId");
  const h = main.slice(at, at + 4000);
  const route = h.indexOf('ListenSource.routeWithoutRig(hz, rigReachNow(), sdrListen.listenSdrState(), !!sdrListen.sdrCandidateFor(hz))');
  assert.ok(route > 0, 'routeWithoutRig in the handler');
  assert.ok(route < h.indexOf("type: 'tune-blocked'"), 'before any refusal');
  assert.ok(/if \(route === 'sdr'\) \{ sdrListen\.listenSdrTakeWithoutRig\(hz, mode, why\); return; \}/.test(h)); // #1100: the take shared with the desktop
  assert.ok(/if \(route === 'connect' && sdrListen\.listenSdrConnectFor\(hz, mode, why\)\) return;/.test(h));
  const arb = main.slice(main.indexOf('function listenSdrArbitrate('), main.indexOf('function listenSdrResume('));
  assert.ok(/listenSdrTake\(hz, mode, 'is outside the radio\\'s range'\)/.test(arb), 'the desktop path uses the same helper');
  assert.ok(/'sdr-tune-without-rig'/.test(readSrc(path.join(ROOT, 'lib', 'remote-server.js'))), 'hello capability');
});

check('#1235: a TCI radio (Zeus / Thetis) counts as linked, so it has a reach and tunes', () => {
  assert.strictEqual(L.rigLinked({ tciLinked: true }), true, 'TCI link alone');
  assert.strictEqual(L.rigLinked({ catConnected: true }), true);
  assert.strictEqual(L.rigLinked({ smartSdrConnected: true }), true);
  assert.strictEqual(L.rigLinked({ noCat: true }), true);
  assert.strictEqual(L.rigLinked({}), false, 'nothing linked');
  assert.strictEqual(L.rigLinked(), false);
  // With the TCI radio linked and a reach, a spot inside it goes to the rig instead of being refused.
  assert.deepStrictEqual(L.decide(14074000, [[0, Infinity]], null), { source: 'rig', reason: 'rig' });
  const main = readSrc(path.join(ROOT, 'main.js'));
  const fn = main.slice(main.indexOf('function rigReachNow()'), main.indexOf('function unlistedRigBand('));
  assert.ok(/ListenSource\.rigLinked\(\{/.test(fn), 'rigReachNow asks ListenSource.rigLinked');
  assert.ok(/tciLinked: tciRigLinked\(\)/.test(fn), 'and passes the TCI link');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
