// test/voice-tx-check-test.js — "FT8 works, voice is silent" (KD9OUT, KD9WJY,
// thecoffeepotcodger FT-710; KJ5CHK IC-7300 MK II): a voice over with 0 W and
// no ALC gets one hint naming the radio's audio-input menu.
'use strict';
const { readSrc } = require('./_src');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { decideVoiceTxHint } = require('../lib/voice-tx-check');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
}
const silent = { keyedMs: 4000, fwdEvents: 8, peakW: 0, alcEvents: 8, peakAlc: 0, mode: 'USB' };

console.log('voice TX check:');
t('#946 the transmit-audio step names the device as Windows and a Mac show it', () => {
  for (const brand of ['Yaesu', 'Icom']) {
    const h = decideVoiceTxHint({ ...silent, brand, model: brand === 'Yaesu' ? 'FT-710' : 'IC-7300' }).hint;
    assert.ok(/USB Audio CODEC on Windows/.test(h) && /USB Audio Device on a Mac/.test(h), h);
  }
});
t('FTDX10, 0 W and no ALC: SSB MOD SOURCE = REAR, REAR SELECT = USB (OM EH076H202 p.87), and the sound device', () => {
  const d = decideVoiceTxHint({ ...silent, brand: 'Yaesu', model: 'FTDX10' });
  assert.ok(d && /RADIO SETTING > MODE SSB > SSB MOD SOURCE = REAR, then REAR SELECT = USB/.test(d.hint) && /USB Audio CODEC/.test(d.hint), d && d.hint);
});
t('#911 FT-710: MOD SOURCE = AUTO or USB (OM EH080H201 p.78); never REAR, never REAR SELECT', () => {
  const h = decideVoiceTxHint({ ...silent, brand: 'Yaesu', model: 'FT-710' }).hint;
  assert.ok(/RADIO SETTING > MODE SSB > MOD SOURCE = AUTO or USB/.test(h), h);
  assert.ok(!/REAR SELECT|SOURCE = REAR|SOURCE to REAR/.test(h), h);
  assert.ok(/USB Audio CODEC/.test(h), h);
});
t('#911 a Yaesu with no verified path, or in a DATA mode, gets a plain step and no menu path', () => {
  const cases = [['FT-991A', 'USB'], ['FT-891', 'USB'], ['FTDX101D', 'USB'], [undefined, 'USB'], ['FT-710', 'DATA-U'], ['FTDX10', 'DATA-U']];
  for (const [model, mode] of cases) {
    const h = decideVoiceTxHint({ ...silent, brand: 'Yaesu', model, mode }).hint;
    assert.ok(/transmit audio input is set to the USB jack on the back/.test(h), model + ' ' + mode + ': ' + h);
    assert.ok(!/RADIO SETTING|REAR SELECT|MOD SOURCE/.test(h), model + ' ' + mode + ': ' + h);
  }
});
t('#1458 FTX-1: the menu path for voice and for DATA (CAT manual 2508-C, PDF p.11-12), and the jack on the side', () => {
  for (const model of ['FTX-1 Field', 'FTX-1 Optima']) for (const [mode, item] of [['USB', 'MODE SSB'], ['DATA-U', 'MODE DATA']]) {
    const h = decideVoiceTxHint({ ...silent, brand: 'Yaesu', model, mode }).hint;
    assert.ok(h.includes('hold [FUNC], then RADIO SETTING > ' + item + ' > MOD SOURCE = AUTO or USB, and USB MOD GAIN = 50'), h);
    assert.ok(/jack on the side of the field head/.test(h) && !/on the back|REAR/.test(h), h);
    assert.strictEqual(/MODE FM/.test(h), mode === 'USB', h);
  }
});
t('every Yaesu path in the table is a model POTACAT knows', () => {
  const { YAESU_SSB_MOD_SOURCE_STEPS } = require('../lib/rig-setup-notes');
  const { RIG_MODELS } = require('../lib/rig-models');
  for (const m of Object.keys(YAESU_SSB_MOD_SOURCE_STEPS)) assert.ok(RIG_MODELS[m], m);
});
t('Icom voice in USB names DATA OFF MOD; in USB-D it names DATA MOD (IC-7300 MK II has a MOD Input level)', () => {
  assert.ok(/Connectors > MOD Input > DATA OFF MOD = MIC,USB/.test(decideVoiceTxHint({ ...silent, brand: 'Icom', model: 'IC-7300 MK II' }).hint));
  assert.ok(/Connectors > MOD Input > DATA MOD = USB/.test(decideVoiceTxHint({ ...silent, brand: 'Icom', model: 'IC-7300 MK II', mode: 'USB-D' }).hint));
});
t('original IC-7300: no "MOD Input" step (Full Manual rev 12b p.126: the items sit under Connectors)', () => {
  const v = decideVoiceTxHint({ ...silent, brand: 'Icom', model: 'IC-7300' }).hint;
  const d = decideVoiceTxHint({ ...silent, brand: 'Icom', model: 'IC-7300', mode: 'USB-D' }).hint;
  assert.ok(/MENU > SET > Connectors > DATA OFF MOD = MIC,USB/.test(v), v);
  assert.ok(/MENU > SET > Connectors > DATA MOD = USB/.test(d), d);
  assert.ok(!/MOD Input/.test(v + d));
});
t('IC-7610 names DATA1 MOD for data; IC-7100 goes through SET on the controller', () => {
  assert.ok(/MOD Input > DATA1 MOD = USB/.test(decideVoiceTxHint({ ...silent, brand: 'Icom', model: 'IC-7610', mode: 'USB-D' }).hint));
  assert.ok(/MOD Input > DATA OFF MOD = MIC,USB/.test(decideVoiceTxHint({ ...silent, brand: 'Icom', model: 'IC-7610' }).hint));
  assert.ok(/push SET on the controller, then Connectors > DATA OFF MOD = USB/.test(decideVoiceTxHint({ ...silent, brand: 'Icom', model: 'IC-7100' }).hint));
});
t('#1329: voice in USB/LSB keeps the handset: DATA OFF MOD = MIC,USB where the manual lists it', () => {
  // IC-7300 Full Manual rev 12b p.126; IC-7300 MK II Basic Manual rev 2c (default MIC,USB);
  // IC-7610 CI-V Reference rev 4 (DATA OFF MOD 04 = MIC,USB). "= USB" alone turns the handset off.
  for (const model of ['IC-7300', 'IC-7300 MK II', 'IC-7610']) {
    const h = decideVoiceTxHint({ ...silent, brand: 'Icom', model }).hint;
    assert.ok(/DATA OFF MOD = MIC,USB/.test(h), model + ': ' + h);
  }
  // DATA MOD (USB-D) stays USB; the IC-7100's manual has no MIC,USB, so it stays USB.
  assert.ok(/DATA MOD = USB/.test(decideVoiceTxHint({ ...silent, brand: 'Icom', model: 'IC-7300', mode: 'USB-D' }).hint));
  assert.ok(/DATA OFF MOD = USB/.test(decideVoiceTxHint({ ...silent, brand: 'Icom', model: 'IC-7100' }).hint));
});
t('an Icom with no verified path gets the item name and no menu path', () => {
  for (const model of ['IC-705', 'IC-9700', 'IC-7851', undefined]) {
    const h = decideVoiceTxHint({ ...silent, brand: 'Icom', model }).hint;
    assert.ok(/in the Connectors settings, set DATA OFF MOD to USB/.test(h), h);
    assert.ok(!/MENU >|MOD Input/.test(h), h);
  }
});
t('every Icom path in the table is a model POTACAT knows', () => {
  const { ICOM_MOD_INPUT_PATHS } = require('../lib/rig-setup-notes');
  const { RIG_MODELS } = require('../lib/rig-models');
  for (const m of Object.keys(ICOM_MOD_INPUT_PATHS)) assert.ok(RIG_MODELS[m], m);
});
t('voice-tx-check.js holds no Icom menu path of its own (they live in rig-setup-notes.js)', () => {
  const src = readSrc(path.join(__dirname, '..', 'lib', 'voice-tx-check.js'));
  assert.ok(!/MENU > SET/.test(src.replace(/^\s*\/\/.*$/gm, '')));
  assert.ok(!/MOD SOURCE|REAR SELECT/.test(src.replace(/^\s*\/\/.*$/gm, '')), 'no Yaesu menu text either (#911)');
});
t('Icom over the LAN (RS-BA1) names DATA MOD = LAN, not USB (#221)', () => {
  const d = decideVoiceTxHint({ ...silent, brand: 'Icom', model: 'IC-7300 MK II', mode: 'USB-D', network: true });
  assert.ok(/Set DATA MOD = LAN/.test(d.hint), d.hint);
  assert.ok(!/MENU > SET|MOD Input >/.test(d.hint), 'the verified menu path stays in the radio setup note');
  assert.ok(/Icom Network Audio \(RS-BA1\)/.test(d.hint) && !/USB Audio CODEC/.test(d.hint), d.hint);
});
t('Icom voice over the LAN keeps the USB voice step, not LAN (LAN is confirmed only for DATA MOD)', () => {
  const d = decideVoiceTxHint({ ...silent, brand: 'Icom', model: 'IC-7300 MK II', network: true });
  assert.ok(/MOD Input > DATA OFF MOD = MIC,USB/.test(d.hint), d.hint);
});
t('main.js passes network to both voice hint call sites (#221)', () => {
  const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
  const calls = main.match(/decideVoiceTxHint\(\{[^}]*brand:[^}]*\}\)/g) || [];
  assert.strictEqual(calls.length, 2, 'two call sites');
  const want = [
    /network: !!\(settings\.catTarget && settings\.catTarget\.type === 'icom-network'\)/,
    /network: !!\(rig\.catTarget && rig\.catTarget\.type === 'icom-network'\)/,
  ];
  for (const c of calls) assert.ok(want.some((re) => re.test(c)), c);
});
t('no hint when power or ALC moved, when the over was a blip, or when the radio reports no power at all', () => {
  assert.strictEqual(decideVoiceTxHint({ ...silent, brand: 'Yaesu', peakW: 12 }), null);
  assert.strictEqual(decideVoiceTxHint({ ...silent, brand: 'Yaesu', peakAlc: 40 }), null);
  assert.strictEqual(decideVoiceTxHint({ ...silent, brand: 'Yaesu', keyedMs: 800 }), null);
  assert.strictEqual(decideVoiceTxHint({ ...silent, brand: 'Yaesu', fwdEvents: 0 }), null);
});
t('a radio with a wattmeter and no ALC reading still gets the hint on 0 W', () => {
  assert.ok(decideVoiceTxHint({ ...silent, brand: 'Kenwood', alcEvents: 0 }));
});
t('main.js: voice key-downs on a CAT radio are measured and judged at key-up; data routes are not', () => {
  const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
  assert.ok(/if \(!state\) voiceTxCheckEnd\(\);\n(\s*\/\/[^\n]*\n)*\s*else if \(!isFlexRig && cat && cat\.connected && !opts\.emission/.test(main));
  assert.ok(/if \(_voiceTxCheck\) \{\n    _voiceTxCheck\.fwdEvents\+\+;/.test(main), 'power feeds it');
  assert.ok(/_voiceTxCheck\.alcEvents\+\+;/.test(main), 'ALC feeds it');
  assert.ok(main.includes("remoteServer.sendToClient({ type: 'voice-tx-hint', key: d.key, text: d.hint })"));
  const P = require('../lib/echocat-protocol');
  assert.ok(JSON.stringify(P).includes('voice-tx-hint') || readSrc(path.join(__dirname, '..', 'lib', 'echocat-protocol.js')).includes("'voice-tx-hint'"));
});
console.log('\nvoice TX check: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
