#!/usr/bin/env node
'use strict';
// The sideband SSTV uses on each band: the shared rule, or the operator's
// choice from the SSTV window (until it closes, or remembered for the band).
// Run: node test/sstv-sideband-test.js
const assert = require('assert');
const path = require('path');
const F = require('../lib/sstv-freq');
const SstvSend = require('../lib/sstv-send');
const { readSrc } = require('./_src');
const { mock } = require('node:test');

const R = (p) => readSrc(path.join(__dirname, '..', p)).replace(/\r\n/g, '\n');
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack)); }
}
const mode = (khz, c) => F.resolveSideband(khz, c).mode;

test('no choice: the shared rule on every band', () => {
  assert.deepStrictEqual([3845, 5357, 7171, 14230, 28680, 50680, 145800].map((k) => mode(k)), ['LSB', 'USB', 'LSB', 'USB', 'USB', 'USB', 'FM']);
  assert.deepStrictEqual(F.resolveSideband('7171', {}), { mode: 'LSB', auto: 'LSB', band: '40m', choice: 'auto', remembered: false });
});

test('a choice is for its own band; the one for now wins over the remembered one', () => {
  const saved = { '40m': 'USB' };
  assert.deepStrictEqual([7165, 7171, 3845, 14230].map((k) => mode(k, { saved })), ['USB', 'USB', 'LSB', 'USB']);
  assert.strictEqual(F.resolveSideband(7171, { saved }).remembered, true);
  assert.strictEqual(mode(7171, { saved, forNow: { '40m': 'LSB' } }), 'LSB');
  assert.strictEqual(mode(7171, { saved, forNow: { '40m': 'auto' } }), 'LSB', 'Automatic for now');
  assert.strictEqual(F.resolveSideband(7171, { saved, forNow: { '40m': 'auto' } }).remembered, false);
});

test('FM bands and frequencies outside the bands have no choice; a bad saved value is ignored', () => {
  assert.deepStrictEqual(F.resolveSideband(145800, { saved: { '2m': 'USB' } }), { mode: 'FM', auto: 'FM', band: '', choice: 'auto', remembered: false });
  assert.strictEqual(F.resolveSideband(9000, {}).band, '');
  assert.strictEqual(mode(7171, { saved: { '40m': 'FM' } }), 'LSB');
  assert.strictEqual(mode(7171, { saved: 'junk' }), 'LSB');
  assert.strictEqual(mode(7171, { saved: { '40m': 'auto' } }), 'LSB');
});

test('Remember saves the choice, Automatic with it forgets, unticking keeps it for now only', () => {
  let c = F.chooseSideband({}, { band: '40m', choice: 'USB', remember: false });
  assert.deepStrictEqual(c, { forNow: { '40m': 'USB' }, saved: {} });
  c = F.chooseSideband(c, { band: '40m', choice: 'USB', remember: true });
  assert.deepStrictEqual(c, { forNow: {}, saved: { '40m': 'USB' } });
  assert.deepStrictEqual(F.chooseSideband(c, { band: '40m', choice: 'USB', remember: false }), { forNow: { '40m': 'USB' }, saved: {} });
  assert.deepStrictEqual(F.chooseSideband(c, { band: '40m', choice: 'auto', remember: true }), { forNow: {}, saved: {} });
  assert.strictEqual(F.chooseSideband(c, { band: '2m0', choice: 'USB' }), null);
  assert.strictEqual(F.chooseSideband(c, { band: '40m', choice: 'CW' }), null);
});

test('a radio in a data mode stays in one; a radio already right is left alone', () => {
  const m = (md, side, dataOn) => F.radioModeFor({ mode: md, dataOn }, side);
  assert.deepStrictEqual([m('USB', 'LSB'), m('USB', 'USB'), m('USB', 'LSB', true), m('USB-D', 'LSB'), m('PKTLSB', 'USB'), m('DATA-U', 'LSB'), m('DIGL', 'LSB'), m('DATA-L', 'LSB'), m('CW', 'USB'), m('FM', 'LSB')],
    ['LSB', '', 'DIGL', 'DIGL', 'DIGU', 'DIGL', '', '', 'USB', 'LSB']);
});

test('a picture sent from ECHOCAT goes out on the chosen sideband', () => {
  const modeFor = (k) => mode(k, { saved: { '40m': 'USB' } });
  assert.strictEqual(SstvSend.sendChannel({ radioHz: 3500000, requestedKhz: 7171, modeFor }).mode, 'USB');
  assert.strictEqual(SstvSend.sendChannel({ radioHz: 3500000, requestedKhz: 7171 }).mode, 'LSB');
  assert.strictEqual(SstvSend.sendChannel({ radioHz: 18068000, bands: ['40m'], modeFor }).mode, 'USB', 'the start channel too');
});

// main/sstv-sideband.js with a pretend radio.
function rig(o = {}) {
  const st = { radio: { freqHz: 7171000, mode: 'LSB' }, tx: false, sent: [], saves: 0, pushed: [], settings: {}, ...o };
  const mod = require('../main/sstv-sideband')({
    SstvFreq: F, FreqDots: require('../lib/freq-dots'), sendCatLog: () => {}, saveSettings: () => { st.saves++; },
    isSstvChannel: SstvSend.isSstvChannel, isTransmitting: () => st.tx, isPictureDue: () => !!st.due,
    isIdleSession: () => !!st.idle, isMultiRunning: () => !!st.multi,
    getWindow: () => ({ isDestroyed: () => false, webContents: { send: (ch, d) => st.pushed.push(d) } }),
    getRadio: () => st.radio, setRadioMode: (m, khz, origin) => { st.sent.push([m, khz]); st.origin = origin; st.radio = { ...st.radio, mode: m }; },
  });
  const h = {};
  mod.register({ handle: (ch, fn) => { h[ch] = fn; } });
  mod.share({ settings: st.settings });
  return { st, mod, set: (d) => h['sstv-sideband-set'](null, d), get: () => h['sstv-sideband-get']() };
}

test('choosing moves the radio at once, and closing the window ends it', () => {
  const { st, mod, set, get } = rig();
  const r = set({ band: '40m', choice: 'USB', remember: false });
  assert.deepStrictEqual(st.sent, [['USB', 7171]]);
  assert.match(r.note, /USB now/);
  assert.strictEqual(st.saves, 0, 'nothing saved');
  assert.strictEqual(mod.modeFor(7165), 'USB');
  mod.windowClosed();
  assert.strictEqual(mod.modeFor(7165), 'LSB');
  assert.deepStrictEqual(get().forNow, {});
});

test('remembered: saved once, and still there after the window closes', () => {
  const { st, mod, set } = rig();
  set({ band: '40m', choice: 'USB', remember: true });
  assert.deepStrictEqual(st.settings.sstvSidebandByBand, { '40m': 'USB' });
  assert.strictEqual(st.saves, 1);
  mod.windowClosed();
  assert.strictEqual(mod.modeFor(7171), 'USB');
});

test('a radio on another band, or not on an SSTV frequency, is not touched', () => {
  const { st, set } = rig({ radio: { freqHz: 14230000, mode: 'USB' } });
  set({ band: '40m', choice: 'USB' });
  st.radio = { freqHz: 7040000, mode: 'CW' };
  set({ band: '40m', choice: 'LSB' });
  assert.deepStrictEqual(st.sent, []);
});

test('never during a transmission: the change waits until it has been over for a moment', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { st, set, mod } = rig({ tx: true });
    assert.match(set({ band: '40m', choice: 'USB' }).note, /when this transmission ends/);
    mock.timers.tick(500); mock.timers.tick(500); mock.timers.tick(500); mock.timers.tick(500);
    assert.deepStrictEqual(st.sent, []);
    st.tx = false;
    mock.timers.tick(500); mock.timers.tick(500);
    assert.deepStrictEqual(st.sent, [], 'the transmit path gives its own mode back first');
    mock.timers.tick(500);
    assert.deepStrictEqual(st.sent, [['USB', 7171]]);
    assert.match(st.pushed.at(-1).note, /USB now/);
    st.tx = true;
    set({ band: '40m', choice: 'LSB' });
    mod.windowClosed();
    st.tx = false;
    for (let i = 0; i < 10; i++) mock.timers.tick(500);
    assert.strictEqual(st.sent.length, 1, 'the window closed: the waiting change is dropped');
  } finally { mock.timers.reset(); }
});

test('an ECHOCAT tune that leaves the sideband to the shack gets the choice; a reply keeps the sideband it names', () => {
  const { st, mod, set } = rig();
  set({ band: '40m', choice: 'USB', remember: true });
  assert.strictEqual(mod.modeFromDevice('7171', 'SSB'), 'USB');
  assert.strictEqual(mod.modeFromDevice('7171', 'LSB'), 'LSB');
  assert.strictEqual(mod.modeFromDevice('7200', 'SSB'), 'SSB', 'a voice spot is not SSTV');
  assert.strictEqual(mod.modeFromDevice('7171', undefined), undefined);
  mod.windowClosed();
  assert.strictEqual(mod.modeFromDevice('7171', 'SSB'), 'USB', 'a remembered choice counts with the SSTV window closed and SSTV stopped');
});

test('60 m is USB: no choice, with the reason, and a saved one is ignored', () => {
  assert.deepStrictEqual(F.resolveSideband(5357, { saved: { '60m': 'LSB' }, forNow: { '60m': 'LSB' } }), { mode: 'USB', auto: 'USB', band: '', choice: 'auto', remembered: false });
  assert.strictEqual(F.chooseSideband({}, { band: '60m', choice: 'LSB', remember: true }), null);
  assert.match(F.noChoiceText(5357), /always USB on 60 m/);
  assert.match(F.noChoiceText(145800), /FM from 2 m up/);
  assert.match(F.noChoiceText(9000), /outside the amateur bands/);
  assert.strictEqual(F.noChoiceText(7171), '');
});

test('Idle SSTV: a choice in its window is its own tune, so idle goes on; otherwise it is named', () => {
  const Idle = require('../lib/idle-radio-return');
  const { st, set } = rig({ idle: true });
  set({ band: '40m', choice: 'USB' });
  assert.deepStrictEqual(st.sent, [['USB', 7171]]);
  assert.strictEqual(Idle.tuneDuringIdle({ origin: st.origin }), 'own', 'tuneRadio ends idle, and closes the window, for any other answer');
  st.idle = false;
  set({ band: '40m', choice: 'LSB' });
  assert.strictEqual(Idle.tuneDuringIdle({ origin: st.origin }), 'outside');
  const main = R('main.js');
  assert.ok(/setRadioMode: \(mode, khz, origin\) => \{[\s\S]{0,260}tuneRadio\(khz, mode, undefined, \{ origin \}\);/.test(main) && /isIdleSession: \(\) => isIdleRxSelfAction\(/.test(main));
});

test('running multi-slice receivers are left alone, and the window says when the choice is used', () => {
  const { st, set, mod } = rig({ multi: true });
  assert.match(set({ band: '40m', choice: 'USB' }).note, /next time you start them/);
  assert.deepStrictEqual(st.sent, []);
  assert.strictEqual(mod.modeFor(7171), 'USB');
});

// A picture from the phone, as main.js handles it: plan, tune, wait, send.
// The radio reports a tune `lag` ms late.
function picture(o, lag = 900) {
  const { st, mod } = rig(o);
  const log = [];
  const plan = SstvSend.sendChannel({ radioHz: st.radio.freqHz, requestedKhz: o.want, modeFor: mod.pictureMode, settle: mod.modeToSettle });
  if (plan.act === 'tune') {
    log.push('tune ' + plan.freqKhz + ' ' + plan.mode);
    setTimeout(() => { st.radio = { freqHz: plan.freqKhz * 1000, mode: plan.mode }; }, lag);
  }
  mod.whenSettled(plan, () => { log.push('key ' + st.radio.mode); st.tx = true; });
  return { st, mod, log, plan };
}
const run = (ms) => { for (let t = 0; t < ms; t += 100) mock.timers.tick(100); };
function withClock(fn) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try { fn(); } finally { mock.timers.reset(); }
}

test('a picture from the phone, window closed, 7.171 LSB, USB remembered: the radio is on USB before it keys', () => withClock(() => {
  const o = { settings: { sstvSidebandByBand: { '40m': 'USB' } } };
  for (const want of [undefined, 7171]) {
    const { log, mod } = picture({ ...o, want });
    assert.deepStrictEqual(log, ['tune 7171 USB']);
    assert.strictEqual(mod.busy(), true);
    run(800);
    assert.strictEqual(log.length, 1, 'not keyed while the radio still reports LSB');
    run(300);
    assert.deepStrictEqual(log, ['tune 7171 USB', 'key USB']);
  }
}));

test('a picture: already right goes at once; a radio that reports nothing is waited for 4 s; HALT and closing drop it', () => withClock(() => {
  const saved = { settings: { sstvSidebandByBand: { '40m': 'USB' } } };
  assert.deepStrictEqual(picture({ ...saved, radio: { freqHz: 7171000, mode: 'USB' } }).log, ['key USB']);
  assert.deepStrictEqual(picture({ ...saved, radio: { freqHz: 7171000, mode: 'USB-D' } }).log, ['key USB-D']);
  const silent = picture(saved, 1e9);
  run(3900); assert.strictEqual(silent.log.length, 1);
  run(200); assert.strictEqual(silent.log.length, 2);
  for (const stop of ['cancelSettle', 'windowClosed']) {
    const p = picture(saved);
    p.mod[stop]();
    run(6000);
    assert.strictEqual(p.log.length, 1, stop);
  }
  const m = R('main.js'), q = m.indexOf('function sstvQuietCancel(');
  assert.ok(m.slice(q, q + 200).includes('sstvSideband.cancelSettle();'), 'Cancel, HALT, stop and close all come through here');
}));

test('a picture after a reply stays on the sideband the device named for it', () => withClock(() => {
  const { st, mod } = rig({ radio: { freqHz: 7171000, mode: 'USB' } });
  assert.strictEqual(mod.modeFromDevice('7171', 'USB'), 'USB');
  const plan = () => SstvSend.sendChannel({ radioHz: st.radio.freqHz, modeFor: mod.pictureMode, settle: mod.modeToSettle });
  assert.deepStrictEqual(plan(), { act: 'stay' });
  run(60000);
  assert.deepStrictEqual(plan(), { act: 'stay' });
  st.radio = { freqHz: 14230000, mode: 'USB' };
  mod.modeFromDevice('14230', 'SSB');
  st.radio = { freqHz: 7171000, mode: 'USB' };
  assert.strictEqual(plan().mode, 'LSB', 'another tune since: the band\'s own answer again');
}));

test('the choice waits for a picture that is about to go out, too', () => withClock(() => {
  const { st, set } = rig({ due: true });
  assert.match(set({ band: '40m', choice: 'USB' }).note, /when the picture has been sent/);
  run(3000);
  assert.deepStrictEqual(st.sent, []);
  st.due = false;
  run(2000);
  assert.deepStrictEqual(st.sent, [['USB', 7171]]);
}));

// The SSTV window's own tune on opening, cut from the page and run.
async function windowOpens(target, busy) {
  const js = R('renderer/sstv-popout.js'), tuned = [], shown = [];
  const cut = (n) => { const i = js.indexOf(n); return js.slice(i, js.indexOf('\n}\n', i) + 3); };
  const options = [{ value: '7171' }, { value: '14230' }];
  const freqSelect = { value: '14230', options, querySelectorAll: () => [{ label: '20m', querySelectorAll: () => options }] };
  const go = new Function('window', 'freqSelect', 'freqInput', 'statusBar', 'FreqDots', 'showFreq', 'sstvRigBands', 'sstvSidebands',
    cut('function getFreqMode(') + cut('async function sstvAutoQsy(') + cut('function selectFreq(') + cut('function selectAndTune(') + cut('function tuneToFreq(') + 'return sstvAutoQsy;')(
    { SstvFreq: F, SstvStartBand: require('../lib/sstv-start-band'), api: { tune: (k, m) => tuned.push([k, m]), sstvSidebandGet: async () => ({ busy }) } },
    freqSelect, { value: '' }, {}, { khzMhz: () => '' }, (k) => shown.push(k), null, { saved: { '40m': 'USB' } });
  await go(target);
  return { tuned, shown };
}
const waits = [];
const later = (name, fn) => waits.push([name, fn]);
later('the SSTV window opening never tunes while a picture is going out or about to', async () => {
  assert.deepStrictEqual(await windowOpens({ freqKhz: 7171, mode: '', noTune: true }, false), { tuned: [], shown: ['7171'] });
  assert.deepStrictEqual(await windowOpens({ freqKhz: 7171, mode: '' }, true), { tuned: [], shown: ['7171'] });
  assert.deepStrictEqual((await windowOpens(null, true)).tuned, []);
  assert.deepStrictEqual((await windowOpens(null, false)).tuned, [['14230', 'USB']]);
  assert.deepStrictEqual((await windowOpens({ freqKhz: 7171, mode: '' }, false)).tuned, [['7171', 'USB']]);
  const main = R('main.js');
  assert.ok(/openSstvPopout\(\{ openedBy: 'app', noTune: true,/.test(main) && /openSstvPopout\(\{ noTune: true \}\);/.test(main), 'both opens that go with a picture');
});

test('every SSTV tune asks the one answer', () => {
  const main = R('main.js'), pop = R('renderer/sstv-popout.js'), web = R('renderer/remote.js');
  assert.ok(/s\.rigMode = sstvSideband\.modeFor\(s\.freqKhz\)/.test(main) && !/tuneSlice\(sliceIndex, s\.freqKhz \/ 1000, 'USB'\)/.test(main), 'multi-slice');
  assert.ok(/mode: sstvSideband\.modeFor\(ch\.freqKhz\)/.test(main), 'start band and schedule');
  assert.ok(/modeFor: sstvSideband\.pictureMode, settle: sstvSideband\.modeToSettle/.test(main) && /sstvSideband\.whenSettled\(plan, /.test(main), 'a picture from ECHOCAT');
  assert.ok(!/must be USB on all bands/.test(main), 'the log line told operators the wrong sideband');
  assert.ok(!/dataset\.mode/.test(pop), 'the window does not read a second list of sidebands');
  const i = web.indexOf("sstvFreqPhone.addEventListener('change'");
  assert.ok(i > 0 && /freqKhz: sstvFreqPhone\.value, mode: 'SSB'/.test(web.slice(i, i + 700)), 'ECHOCAT Web');
  const html = R('renderer/remote.html'), s = html.indexOf('id="sstv-freq-phone"');
  assert.ok(s > 0 && !/data-mode/.test(html.slice(s, html.indexOf('</select>', s))), 'ECHOCAT Web marks no sidebands of its own');
});

(async () => {
  for (const [name, fn] of waits) {
    try { await fn(); passed++; console.log('  ok  ' + name); }
    catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack)); }
  }
  console.log(`\nSSTV sideband: ${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
