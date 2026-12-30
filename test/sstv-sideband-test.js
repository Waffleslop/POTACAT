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
  const st = { radio: { freqHz: 7171000, mode: 'LSB' }, tx: false, open: true, sent: [], saves: 0, pushed: [], settings: {}, ...o };
  const mod = require('../main/sstv-sideband')({
    SstvFreq: F, FreqDots: require('../lib/freq-dots'), sendCatLog: () => {}, saveSettings: () => { st.saves++; },
    isSstvChannel: SstvSend.isSstvChannel, isSstvOpen: () => st.open, isTransmitting: () => st.tx,
    getWindow: () => ({ isDestroyed: () => false, webContents: { send: (ch, d) => st.pushed.push(d) } }),
    getRadio: () => st.radio, setRadioMode: (m, khz) => { st.sent.push([m, khz]); st.radio = { ...st.radio, mode: m }; },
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
  st.open = false;
  assert.strictEqual(mod.modeFromDevice('7171', 'SSB'), 'SSB', 'SSTV not in use');
});

test('every SSTV tune asks the one answer', () => {
  const main = R('main.js'), pop = R('renderer/sstv-popout.js'), web = R('renderer/remote.js');
  assert.ok(/s\.rigMode = sstvSideband\.modeFor\(s\.freqKhz\)/.test(main) && !/tuneSlice\(sliceIndex, s\.freqKhz \/ 1000, 'USB'\)/.test(main), 'multi-slice');
  assert.ok(/mode: sstvSideband\.modeFor\(ch\.freqKhz\)/.test(main), 'start band and schedule');
  assert.ok(/modeFor: sstvSideband\.modeFor/.test(main), 'a picture from ECHOCAT');
  assert.ok(!/must be USB on all bands/.test(main), 'the log line told operators the wrong sideband');
  assert.ok(!/dataset\.mode/.test(pop), 'the window does not read a second list of sidebands');
  const i = web.indexOf("sstvFreqPhone.addEventListener('change'");
  assert.ok(i > 0 && /freqKhz: sstvFreqPhone\.value, mode: 'SSB'/.test(web.slice(i, i + 700)), 'ECHOCAT Web');
  const html = R('renderer/remote.html'), s = html.indexOf('id="sstv-freq-phone"');
  assert.ok(s > 0 && !/data-mode/.test(html.slice(s, html.indexOf('</select>', s))), 'ECHOCAT Web marks no sidebands of its own');
});

console.log(`\nSSTV sideband: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
