'use strict';
const { readSrc } = require('./_src');
// Voice in DATA mode (GitHub #24, Xiegu G90): rig.voiceAsData sends voice
// USB/LSB as DIGU/DIGL and reads the DATA report back as the voice mode.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const V = require('../lib/voice-data-mode');
const { RigController } = require('../lib/rig-controller');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

console.log('voice-data-mode: pure rules');
test('voice requests map to DATA', () => {
  assert.strictEqual(V.voiceToData('USB', 14250000), 'DIGU');
  assert.strictEqual(V.voiceToData('lsb', 7200000), 'DIGL');
  assert.strictEqual(V.voiceToData('SSB', 14250000), 'DIGU');
  assert.strictEqual(V.voiceToData('SSB', 7200000), 'DIGL');
  assert.strictEqual(V.voiceToData('SSB', 5357000), 'DIGU'); // 60 m is USB
});
test('anything else is left alone', () => {
  for (const m of ['CW', 'FM', 'AM', 'DIGU', 'PKTUSB', 'FT8', '', null]) {
    assert.strictEqual(V.voiceToData(m, 14074000), null, String(m));
  }
});
test('every codec name for USB-D/LSB-D reads back as voice', () => {
  for (const m of ['DIGU', 'PKTUSB', 'USB-D', 'DATA-U']) assert.strictEqual(V.dataToVoice(m), 'USB');
  for (const m of ['DIGL', 'PKTLSB', 'LSB-D', 'DATA-L']) assert.strictEqual(V.dataToVoice(m), 'LSB');
  for (const m of ['USB', 'CW', 'FM', 'PKTFM']) assert.strictEqual(V.dataToVoice(m), null);
});

console.log('voice-data-mode: RigController');
function makeRig() {
  const codec = new EventEmitter();
  codec.sent = [];
  codec.setMode = (m) => codec.sent.push(m);
  codec.setFrequency = () => {};
  codec.resolveMode = (m) => m;
  const transport = new EventEmitter();
  transport.write = () => {};
  const rig = new RigController({ brand: 'Xiegu', tune: {} }, transport, codec);
  rig.connected = true;
  rig._startPolling = () => {};
  rig._stopPolling = () => {};
  const seen = [];
  rig.on('mode', (m) => seen.push(m));
  return { rig, codec, seen };
}
function flush(rig) { for (const t of rig._pendingTimers) clearTimeout(t); rig._pendingTimers = []; }

test('off: USB goes out as USB and DIGU reads as DIGU', () => {
  const { rig, codec, seen } = makeRig();
  rig.tune(14250000, 'USB'); flush(rig);
  codec.emit('mode', 'DIGU');
  assert.deepStrictEqual(codec.sent, ['USB']);
  assert.deepStrictEqual(seen, ['DIGU']);
});
test('on: a voice tune goes out as DATA and the report reads as voice', () => {
  const { rig, codec, seen } = makeRig();
  rig.setVoiceAsData(true);
  rig.tune(7200000, 'SSB'); flush(rig);
  assert.deepStrictEqual(codec.sent, ['DIGL']);
  codec.emit('mode', 'PKTLSB');
  assert.deepStrictEqual(seen, ['LSB']);
  assert.deepStrictEqual(rig._requestedMd, { mode: 'DIGL', freqHz: 7200000 }); // a reconnect re-sends DATA
});
test('on: setModeOnly maps too (the mode buttons, presets)', () => {
  const { rig, codec } = makeRig();
  rig.setVoiceAsData(true);
  rig.setModeOnly('USB', 14250000); flush(rig);
  assert.deepStrictEqual(codec.sent, ['DIGU']);
});
test('on: JTCAT asking for DIGU is reported as DIGU', () => {
  const { rig, codec, seen } = makeRig();
  rig.setVoiceAsData(true);
  rig.tune(14250000, 'USB'); flush(rig);
  rig.tune(14074000, 'DIGU'); flush(rig);
  codec.emit('mode', 'DIGU');
  assert.deepStrictEqual(codec.sent, ['DIGU', 'DIGU']);
  assert.deepStrictEqual(seen, ['DIGU']);
});
test('on: the radio reporting CW ends the mapping', () => {
  const { rig, codec, seen } = makeRig();
  rig.setVoiceAsData(true);
  rig.tune(14250000, 'USB'); flush(rig);
  codec.emit('mode', 'CW');
  codec.emit('mode', 'DIGU');
  assert.deepStrictEqual(seen, ['CW', 'DIGU']);
});
test('on: CI-V reports plain USB in DATA; the mapping holds', () => {
  const { rig, codec, seen } = makeRig();
  rig.setVoiceAsData(true);
  rig.tune(14250000, 'USB'); flush(rig);
  codec.emit('mode', 'USB');
  codec.emit('mode', 'DIGU');
  assert.deepStrictEqual(seen, ['USB', 'USB']);
});
test('turning it off stops the read-back translation', () => {
  const { rig, codec, seen } = makeRig();
  rig.setVoiceAsData(true);
  rig.tune(14250000, 'USB'); flush(rig);
  rig.setVoiceAsData(false);
  codec.emit('mode', 'DIGU');
  assert.deepStrictEqual(seen, ['DIGU']);
});

test('turning it off while the radio is in DATA names the voice mode to go back to', () => {
  const { rig } = makeRig();
  rig.setVoiceAsData(true);
  rig.tune(14250000, 'USB'); flush(rig);
  assert.strictEqual(rig.setVoiceAsData(false), 'USB');
  assert.deepStrictEqual(rig._requestedMd, { mode: 'USB', freqHz: 14250000 }); // a reconnect no longer re-sends DIGU
  assert.strictEqual(rig._voiceSentAsData, false);
});
test('LSB-D goes back to LSB', () => {
  const { rig } = makeRig();
  rig.setVoiceAsData(true);
  rig.tune(7200000, 'SSB'); flush(rig);
  assert.strictEqual(rig.setVoiceAsData(false), 'LSB');
});
test('nothing to put back: never sent as DATA, already off, or a JTCAT DIGU', () => {
  const a = makeRig();
  assert.strictEqual(a.rig.setVoiceAsData(false), null);
  a.rig.setVoiceAsData(true);
  assert.strictEqual(a.rig.setVoiceAsData(false), null); // on, but no voice tune yet
  assert.strictEqual(a.rig.setVoiceAsData(false), null);
  const b = makeRig();
  b.rig.setVoiceAsData(true);
  b.rig.tune(14074000, 'DIGU'); flush(b.rig); // JTCAT's own DIGU stays DIGU
  assert.strictEqual(b.rig.setVoiceAsData(false), null);
  assert.strictEqual(b.rig.setVoiceAsData(true), null);
});
test('after turning it off, the next voice tune goes out as voice', () => {
  const { rig, codec } = makeRig();
  rig.setVoiceAsData(true);
  rig.tune(14250000, 'USB'); flush(rig);
  rig.setVoiceAsData(false);
  rig.setModeOnly('USB', 14250000); flush(rig);
  assert.deepStrictEqual(codec.sent, ['DIGU', 'USB']);
});

console.log('voice-data-mode: wiring');
const root = path.join(__dirname, '..');
const main = readSrc(path.join(root, 'main.js'));
const app = readSrc(path.join(root, 'renderer', 'app.js'));
const html = readSrc(path.join(root, 'renderer', 'index.html'));
test('main applies rig.voiceAsData on connect', () => {
  // Through lib/rig-audio-jack.js (#153): never on a microphone-jack rig.
  assert.ok(/const vOn = RigAudioJack\.voiceAsDataOn\(vRig, vJack\);/.test(main));
  assert.ok(/cat\.setVoiceAsData\(vOn\)/.test(main));
});
test('a rig editor save ({rigs} only, no reconnect) applies Voice in DATA mode and CW sideband at once', () => {
  // NA4DQ's IC-7300, 2026-12-15: unticked, but every SSB spot still went out as DIGU until a restart.
  const i = main.indexOf("if (has('rigs') && !isRemoteMode()) {");
  assert.ok(i > 0, 'the save handler rigs block');
  const block = main.slice(i, main.indexOf('\n    }\n', i));
  assert.ok(/applyRigModeOptions\(cat, \{ onSave: true \}\)/.test(block), 'save applies the rig mode options');
  assert.ok(!/isPartialSave/.test(block), 'on every rigs save, partial or full');
  const fn = main.slice(main.indexOf('function applyRigModeOptions('), main.indexOf('function getActiveRigModel('));
  assert.ok(/cat\.setVoiceAsData\(vOn\)/.test(fn) && /cat\.setCwSideband\(CwSideband\.settingOf\(cwRig\)\)/.test(fn));
  assert.ok(/cat\.setModeOnly\(vBack,/.test(fn), 'puts the radio back to USB/LSB');
  assert.ok(/!_isEffectivelyTransmitting\(\)/.test(fn), 'never mid-transmission');
  assert.ok(/applyRigModeOptions\(cat\);/.test(main), 'connect applies them too');
});
test('SSB-over-DATA stands down on a Voice in DATA rig', () => {
  assert.ok(/!yaesuVoice && !voiceInData && audioActive/.test(main));
});
test('rig editor has the box and saves rig.voiceAsData', () => {
  assert.ok(html.includes('id="set-voice-as-data"'));
  assert.ok(app.includes('rig.voiceAsData = true'));
  // A new rig: the record is built by lib/rig-record.js (shared with the first run).
  assert.ok(app.includes('voiceAsData: rigVoiceAsData,') && require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'rig-record.js'), 'utf8').includes('voiceAsData: true'));
});
test('the G90 setup note points at the option', () => {
  const notes = require('../lib/rig-setup-notes');
  const list = notes.NOTES;
  const n = (Array.isArray(list) ? list : []).find((x) => x.id === 'g90-voice-data-port');
  assert.ok(n, 'note present');
  assert.ok(n.steps.join(' ').includes('Voice in DATA mode (USB-D / LSB-D)'));
});

console.log('voice-data-mode: voice key-downs are phone for the licence check (#1139)');
test('a data sideband reads as its voice sideband', () => {
  for (const [m, want] of [['PKTLSB', 'LSB'], ['PKTUSB', 'USB'], ['DIGL', 'LSB'], ['DIGU', 'USB'],
    ['LSB-D', 'LSB'], ['USB-D', 'USB'], ['USB-D1', 'USB'], ['LSB-D3', 'LSB'], ['DATA-U', 'USB'],
    ['DATA-L', 'LSB'], ['PKT-U', 'USB'], ['PKT-L', 'LSB'], ['pktlsb', 'LSB']]) {
    assert.strictEqual(V.voiceEmission(m), want, m);
  }
});
test('voice and other modes are returned as they are; empty is null', () => {
  for (const m of ['USB', 'LSB', 'FM', 'AM', 'CW', 'FT8']) assert.strictEqual(V.voiceEmission(m), m);
  assert.strictEqual(V.voiceEmission(''), null);
  assert.strictEqual(V.voiceEmission(null), null);
});
test('n0par: ECHOCAT voice in L-D on 3.704 MHz passes for an Extra; real data there is still refused', () => {
  const P = require('../lib/privileges');
  const extra = 'us_extra';
  assert.ok(P.isVerified(extra), 'the US Extra table is verified');
  assert.ok(P.txPrivilegeRefusal({ freqHz: 3704000, mode: 'PKTLSB', licenseClass: extra }), 'data in the phone segment is refused');
  assert.strictEqual(P.txPrivilegeRefusal({ freqHz: 3704000, mode: V.voiceEmission('PKTLSB'), licenseClass: extra }), null);
  // Voice in a CW/data-only segment is refused even though the radio says data.
  assert.ok(P.txPrivilegeRefusal({ freqHz: 3580000, mode: V.voiceEmission('PKTLSB'), licenseClass: extra }), 'voice at 3.580 is refused');
});
test('main.js: ECHOCAT voice PTT is marked voice and judged by voiceEmission', () => {
  const main = readSrc('main.js');
  assert.ok(/const pttEmission = opts\.emission \|\|\s*\(opts\.voice \? VoiceDataMode\.voiceEmission\(_currentMode\) : \(opts\.forceDataMode \? 'DATA' : null\)\);/.test(main), 'pttEmission');
  const i = main.indexOf("remoteServer.on('ptt', ({ state }) => {");
  assert.ok(i > 0, 'the ECHOCAT ptt listener');
  const body = main.slice(i, i + 6000);
  assert.ok(body.includes('handleRemotePtt(state, { ...icomLanVoicePttOpts(), voice: true })'), 'Icom LAN voice');
  assert.ok(body.includes('handleRemotePtt(state, { voice: true })'), 'plain voice');
  assert.ok(/tciTxGate\('voice', VoiceDataMode\.voiceEmission\(_currentMode\)/.test(main), 'TCI voice');
});

test('main.js: the desktop voice key-downs are marked voice too; the plain PTT button is not', () => {
  const main = readSrc('main.js');
  assert.ok(main.includes("if (handleRemotePtt(!!state, { audio: true, voice: true }) === false) { // a recording of the operator's voice"), 'voice macro');
  assert.ok(main.includes("handleRemotePtt(true, { audio: true, lanOwner: 'macro', voice: true })"), 'voice macro over the SCU-LAN10');
  assert.strictEqual(main.split("handleRemotePtt(true, { audio: true, lanOwner: 'voice', voice: true })").length - 1, 2, 'live voice over the SCU-LAN10');
  assert.ok(main.includes("handleRemotePtt(!!state, { ...icomLanVoicePttOpts(), voice: true }); // the window's mic"), 'VFO window mic over an Icom LAN');
  // The plain PTT button keys whatever audio reaches the radio (a data program
  // included), so it stays judged by the radio's own mode.
  assert.ok(main.includes('handleRemotePtt(!!state, { audio: false });'), 'plain PTT button unchanged');
  assert.ok(!/handleRemotePtt\(!!state, \{ audio: false, voice: true \}\)/.test(main));
});

console.log(`\nvoice-data-mode: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
