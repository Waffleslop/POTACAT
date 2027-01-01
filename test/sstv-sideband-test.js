#!/usr/bin/env node
'use strict';
// The sideband SSTV uses on each band: the shared rule, or the operator's
// choice from the SSTV window (until it closes, or remembered for the band).
// Run: node test/sstv-sideband-test.js
const assert = require('assert');
const path = require('path');
const F = require('../lib/sstv-freq');
const SstvSend = require('../lib/sstv-send');
const QuietWait = require('../lib/sstv-quiet-wait');
const { readSrc } = require('./_src');
const { ownedValue } = require('../lib/owned-value');
const { mock } = require('node:test');

const R = (p) => readSrc(path.join(__dirname, '..', p)).replace(/\r\n/g, '\n');
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack)); }
}
const waits = [];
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
  const settingsOwner = ownedValue();
  const mod = require('../main/sstv-sideband')({
    settingsOwner, sendCatLog: () => {}, saveSettings: () => { st.saves++; },
    isTransmitting: () => st.tx, isPictureDue: () => !!st.due,
    isIdleSession: () => !!st.idle, isMultiRunning: () => !!st.multi,
    getWindow: () => ({ isDestroyed: () => false, webContents: { send: (ch, d) => st.pushed.push(d) } }),
    getRadio: () => st.radio, setRadioMode: (m, khz, origin) => { st.sent.push([m, khz]); st.origin = origin; st.radio = { ...st.radio, mode: m }; },
  });
  const h = {};
  mod.register({ handle: (ch, fn) => { h[ch] = fn; } });
  settingsOwner.set(st.settings);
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

test('only the SSTV view\'s own pick gets the choice: a voice tap, a reply and any other tune keep their mode', () => {
  const { mod, set } = rig();
  set({ band: '40m', choice: 'USB', remember: true });
  mod.windowClosed(); // and SSTV stopped: a remembered choice still counts
  assert.strictEqual(mod.modeFromDevice(7171, 'SSB', true), 'USB', 'ECHOCAT Web');
  assert.strictEqual(mod.modeFromDevice(7171, 'LSB', true), 'USB', 'a phone that also names the sideband for older desktops');
  assert.strictEqual(mod.modeFromDevice(14230, 'LSB', true), 'USB', 'no choice on 20 m: the shared rule');
  assert.strictEqual(mod.modeFromDevice(7171, 'SSB', false), 'SSB', 'a voice spot on 7.171');
  assert.strictEqual(mod.modeFromDevice(7171, 'LSB', false), 'LSB', 'a reply');
  assert.strictEqual(mod.modeFromDevice(7171, undefined, undefined), undefined);
  const { RemoteServer } = require('../lib/remote-server');
  const got = [];
  const srv = { _vfoLocked: false, emit: (_ev, d) => got.push(d.sstv), broadcastRadioStatus() {} };
  for (const extra of [{ sstv: true }, {}, { sstv: 'yes' }]) RemoteServer.prototype._handleTune.call(srv, {}, { type: 'tune', freqKhz: '7171', mode: 'SSB', ...extra }, 1);
  assert.deepStrictEqual(got, [true, false, false], 'through the server');
  assert.ok(/modeFromDevice\(freqKhz, mode, sstv\)/.test(R('main.js')));
  assert.strictEqual((R('renderer/remote.js').match(/mode: 'SSB', sstv: true/g) || []).length, 2, 'the view opening and its list');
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

const run = (ms) => { for (let t = 0; t < ms; t += 100) mock.timers.tick(100); };
function withClock(fn) {
  mock.timers.enable({ apis: ['setTimeout'] });
  try { fn(); } finally { mock.timers.reset(); }
}

// main.js's own buttons, gate and encode-complete, with a pretend encoder: finish() gives a picture back.
function shack({ wait = false, clock = () => 1000 } = {}) {
  const main = R('main.js'), sent = [], dropped = [], refused = [], press = {};
  const cut = (from, to) => { const i = main.indexOf(from); assert.ok(i >= 0, from); return main.slice(i, main.indexOf(to, i) + to.length); };
  const shown = [], told = [];
  let tick = null;
  const fake = {
    remoteServer: { on: (ev, fn) => { press[ev] = fn; }, broadcastSstvTxStatus: (m) => told.push(m) },
    Date: { now: () => clock() }, settings: { sstvWaitQuiet: wait }, SstvQuietWait: QuietWait, SstvSend, console: { log() {} },
    sstvPopoutWin: { isDestroyed: () => false, webContents: { send: (_ev, m) => shown.push(m) } },
    setInterval: (fn) => { tick = fn; return 1; }, clearInterval: () => { tick = null; }, sstvSendFailed: () => {},
    sendCatLog() {}, sstvHaltTxNow() {}, autoSstvActive: false, _remoteTxState: false, cat: null, _currentFreqHz: 0,
  };
  const { hold, gate } = new Function(...Object.keys(fake), `let _sstvQuietGate = null, _sstvQuietListener = null, _sstvQuietTimer = null;
     ${cut("  remoteServer.on('estop', ({ guest", '\n')}${cut("  remoteServer.on('sstv-halt-tx'", '\n  });\n')}
     ${['sstvQuietShow', 'sstvQuietStopTimer', 'sstvQuietGateGet', 'sstvHoldPicture'].map((n) => cut(`function ${n}(`, '\n}\n')).join('')}
     return { hold: sstvHoldPicture, gate: sstvQuietGateGet() };`)(...Object.values(fake));
  const { onCancel } = gate._cb;
  gate._cb.onCancel = (p, why) => { dropped.push([p.data.name, why]); onCancel(p, why); };
  const who = (code) => (code ? { code } : null);
  return {
    gate, sent, dropped, refused, shown, told,
    tick: () => tick && tick(),
    ask: (name, code) => ({ name, ask: gate.ask({ queuedBy: who(code) }) }),
    finish: (data) => hold(data, (d) => sent.push(d.name)),
    press: (button, code) => press[button]({ guest: who(code), refuse: (t) => refused.push(t) }),
  };
}

test('an emergency stop drops a waiting picture; a guest\'s only their own (#974)', () => {
  const after = (queued, by) => {
    const s = shack({ wait: true });
    s.finish(s.ask('p', queued));
    assert.ok(s.gate.waiting());
    s.press('estop', by);
    return s.dropped.length;
  };
  assert.deepStrictEqual([after(null, null), after('A', null), after('A', 'A')], [1, 1, 1]);
  assert.deepStrictEqual([after(null, 'A'), after('B', 'A')], [0, 0], 'someone else\'s picture stays');
  assert.ok(/this\.emit\('estop', \{ guest: this\._sstvGuestOf\(ws\) \}\);/.test(R('lib/remote-server.js')), 'the server says who');
});

test('a stop while a picture is being encoded: same rule, the next picture goes, and the clock does not matter', () => {
  for (const button of ['estop', 'sstv-halt-tx']) for (const clocks of [[9000, 1000], [1000, 9000]]) {
    let now = clocks[0];
    for (const [queued, by, goes] of [[null, null, 0], ['A', null, 0], ['A', 'A', 0], [null, 'A', 1], ['B', 'A', 1]]) {
      now = clocks[0];
      const s = shack({ clock: () => now }), p = s.ask('p', queued);
      s.press(button, by);
      now = clocks[1]; // the clock is set, back or forward
      s.finish(p);
      assert.strictEqual(s.sent.length, goes, `${button} ${queued} ${by}`);
      s.finish(s.ask('next', queued));
      assert.strictEqual(s.sent.pop(), 'next', 'asked for after the stop');
      s.finish(((q) => { now = clocks[0]; s.press(button, by); now = clocks[1]; return q; })(s.ask('again', queued)));
      assert.strictEqual(s.sent.includes('again'), !!goes, 'stopped with the clock set back or forward');
    }
  }
});

test('a guest\'s HALT while the owner\'s picture waits: the guest\'s own, still being encoded, does not go', () => {
  const s = shack({ wait: true });
  s.finish(s.ask('owner', null));
  const theirs = s.ask('guest', 'A');
  s.press('sstv-halt-tx', 'A');
  assert.ok(s.gate.waiting() && s.refused.length === 1, 'the owner\'s stays, and the guest is told');
  s.finish(theirs);
  assert.deepStrictEqual([s.sent, s.dropped, s.gate.held.picture.data.name], [[], [['guest', 'stopped']], 'owner']);
});

test('a guest\'s stopped picture leaves the owner\'s waiting one running: still counted, sent or given up', () => {
  for (const button of ['estop', 'sstv-halt-tx']) {
    let now = 1000;
    const s = shack({ wait: true, clock: () => now });
    s.finish(s.ask('owner', null));
    const theirs = s.ask('guest', 'A');
    s.press(button, 'A');
    s.finish(theirs);
    assert.ok(!s.shown.some((m) => m.error), 'the owner\'s window does not say it was not sent');
    assert.strictEqual(s.told.filter((m) => m.error === QuietWait.STOPPED_TEXT).length, 1, 'the devices are told');
    now += 2000; s.tick();
    assert.strictEqual(s.shown.pop().state, 'waiting', button);
    now += QuietWait.MAX_WAIT_S * 1000; s.tick();
    assert.deepStrictEqual([s.gate.waiting(), /^Picture not sent/.test(s.shown.pop().error)], [false, true], 'given up in the end');
    s.shown.length = 0; s.tick();
    assert.strictEqual(s.shown.length, 0, 'and the timer stopped');
  }
  const s = shack({ wait: true });
  s.finish(s.ask('owner', null));
  s.press('estop', null);
  s.tick();
  assert.strictEqual(s.shown.pop().error, QuietWait.STOPPED_TEXT, 'the owner\'s own stop ends the wait and its timer');
});

test('two pictures being encoded keep their own owners', () => {
  const s = shack();
  const guest = s.ask('guest', 'A'), owner = s.ask('owner', null);
  s.press('estop', 'A');
  s.finish(guest); s.finish(owner);
  assert.deepStrictEqual([s.sent, s.dropped], [['owner'], [['guest', 'stopped']]]);
  const main = R('main.js');
  assert.ok(!/_sstvNextPicture/.test(main) && /size\.height, mode, ask\);/.test(main) && /data\.mode, sstvQuietGateGet\(\)\.ask\(\)\);/.test(main), 'both senders give the encoder the record');
});

waits.push(['the engine gives each picture its own record back, also those asked for before the worker was ready', async () => {
  const { SstvEngine } = require('../lib/sstv-engine');
  const e = new SstvEngine(), got = [];
  const done = new Promise((res, rej) => { e.on('encode-complete', (d) => { got.push(d.ask); if (got.length === 3) res(); }); e.on('error', (m) => rej(new Error(m.message))); });
  const send = (ask) => e.encode(new Uint8ClampedArray(320 * 256 * 4), 320, 256, 'robot36', ask);
  e.start();
  send({ n: 1, queuedBy: null }); // the worker is not ready yet
  e.once('encode-complete', () => { send({ n: 2, queuedBy: { code: 'A' } }); send({ n: 3, queuedBy: null }); });
  try { await done; } finally { e.stop(); }
  assert.deepStrictEqual(got, [{ n: 1, queuedBy: null }, { n: 2, queuedBy: { code: 'A' } }, { n: 3, queuedBy: null }]);
}]);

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
  assert.ok(/modeFor: sstvSideband\.modeFor/.test(main), 'a picture from ECHOCAT');
  assert.ok(!/must be USB on all bands/.test(main), 'the log line told operators the wrong sideband');
  assert.ok(!/dataset\.mode/.test(pop), 'the window does not read a second list of sidebands');
  const i = web.indexOf("sstvFreqPhone.addEventListener('change'");
  assert.ok(i > 0 && /freqKhz: sstvFreqPhone\.value, mode: 'SSB', sstv: true/.test(web.slice(i, i + 700)), 'ECHOCAT Web');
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
