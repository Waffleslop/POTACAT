#!/usr/bin/env node
'use strict';
// Answer Winlink calls when idle (Casey 2026-12-08: "build listener first.
// allow listen. limits ok but let user be able to edit."): the start and stop
// rules, the operator's limits and the transmit guards (lib/winlink-idle-listen.js).
// Run: node test/winlink-idle-listen-test.js

const assert = require('assert');
const L = require('../lib/winlink-idle-listen');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message || e)); }
}
const MIN = 60000;
function machine(limits = {}) {
  const clock = { t: 1e9 };
  const m = L.createListenMachine({ limits, now: () => clock.t });
  m.wait = (ms) => { clock.t += ms; };
  m.clock = clock;
  return m;
}

// ── limits ──────────────────────────────────────────────────────────────────

test('the proposed defaults: off, 3 min to finish, 15 min of TX an hour, a power of its own', () => {
  assert.strictEqual(L.DEFAULTS.on, false);
  assert.strictEqual(L.DEFAULTS.finishCapMin, 3);
  assert.strictEqual(L.DEFAULTS.dutyMinPerHour, 15);
  assert.ok(L.DEFAULTS.powerW > 0);
  assert.deepStrictEqual(L.normalizeSettings(undefined), { on: false, dialKhz: 0, bwHz: 500, finishCapMin: 3, dutyMinPerHour: 15, powerW: L.LIMITS.powerW.def });
});

test('each limit can be edited inside a sane range, with a plain reason outside it', () => {
  assert.deepStrictEqual(L.checkLimit('finishCapMin', 5), { ok: true, value: 5, why: '' });
  assert.deepStrictEqual(L.checkLimit('finishCapMin', 0), { ok: true, value: 0, why: '' });
  assert.strictEqual(L.checkLimit('finishCapMin', 11).ok, false);
  assert.strictEqual(L.checkLimit('finishCapMin', 11).value, 10);
  assert.match(L.checkLimit('finishCapMin', 11).why, /0 to 10/);
  assert.strictEqual(L.checkLimit('dutyMinPerHour', 0).ok, false);
  assert.strictEqual(L.checkLimit('dutyMinPerHour', 31).ok, false);
  assert.strictEqual(L.checkLimit('dutyMinPerHour', '20').value, 20);
  assert.strictEqual(L.checkLimit('powerW', 0).ok, false);
  assert.strictEqual(L.checkLimit('powerW', 'lots').ok, false);
  assert.match(L.checkLimit('powerW', 'lots').why, /type a number/);
  assert.strictEqual(L.checkLimit('powerW', '').value, L.LIMITS.powerW.def, 'blank is the default');
});

test('normalizeSettings holds every field to its range and is off unless exactly true', () => {
  const n = L.normalizeSettings({ on: 'yes', dialKhz: '14105.04', bwHz: 750, finishCapMin: 99, dutyMinPerHour: -4, powerW: 1000 });
  assert.deepStrictEqual(n, { on: false, dialKhz: 14105, bwHz: 500, finishCapMin: 10, dutyMinPerHour: 1, powerW: 200 });
  assert.strictEqual(L.normalizeSettings({ on: true }).on, true);
});

// ── starting ────────────────────────────────────────────────────────────────

test('it starts only when it is on, the channel is legal and nothing else has the radio', () => {
  const ok = { on: true, legalOk: true };
  assert.strictEqual(L.startBlocker(ok), '');
  assert.strictEqual(L.startBlocker({}), 'off');
  assert.strictEqual(L.startBlocker({ on: true }), 'legal');
  assert.strictEqual(L.startBlocker({ ...ok, jtcatDecoding: true }), 'jtcat');
  assert.strictEqual(L.startBlocker({ ...ok, aprsListening: true }), 'aprs');
  assert.strictEqual(L.startBlocker({ ...ok, remoteWatching: true }), 'remote');
  assert.strictEqual(L.startBlocker({ ...ok, winlinkSession: true }), 'winlink');
  assert.strictEqual(L.startBlocker({ ...ok, radioBusy: true }), 'radio');
  assert.strictEqual(L.startBlocker({ ...ok, swrTripped: true }), 'swr');
  assert.strictEqual(L.startBlocker({ ...ok, remoteMode: true }), 'remote-mode');
  assert.strictEqual(L.startBlocker({ ...ok, noticeAccepted: false }), 'notice');
  assert.strictEqual(L.startBlocker({ ...ok, ardopAvailable: false }), 'no-ardop');
  assert.strictEqual(L.startBlocker({ ...ok, powerKnown: false }), 'power');
  assert.strictEqual(L.startBlocker({ ...ok, dutyRoomMs: 30000 }), 'duty');
  for (const w of ['power', 'legal', 'jtcat', 'aprs', 'remote', 'winlink', 'radio', 'swr', 'notice', 'no-ardop', 'duty', 'remote-mode']) {
    assert.match(L.blockerText(w), /^Winlink listening: not started — /, w);
  }
  assert.match(L.blockerText('legal', '60 m is never allowed'), /60 m is never allowed/);
});

test('start: listening, and it asks Pat to listen', () => {
  const m = machine();
  const r = m.start({ dialKhz: 14105, bwHz: 2000 });
  assert.strictEqual(r.state, 'listening');
  assert.deepStrictEqual(r.do, ['start-listening']);
  assert.match(r.log[0], /started on 14105\.0 kHz dial, ARDOP 2000 Hz, up to 25 W/);
  assert.deepStrictEqual(m.start({}).do, [], 'a second start does nothing');
});

// ── a call ──────────────────────────────────────────────────────────────────

test('session log lines: call from, mail in and out, call ended', () => {
  const m = machine();
  m.start({ dialKhz: 14105, bwHz: 500 });
  assert.match(m.callStarted('w1aw').log[0], /call from W1AW/);
  assert.strictEqual(m.state, 'call');
  assert.match(m.mail('receiving', 'Hello').log[0], /mail in — Hello \(W1AW\)/);
  assert.match(m.mail('sending', '', 'MID1').log[0], /mail out/);
  assert.deepStrictEqual(m.mail('sending', '', 'MID1').log, [], 'one line per message');
  const e = m.callEnded();
  assert.strictEqual(e.state, 'listening');
  assert.match(e.log[0], /call from W1AW ended, listening again/);
});

// ── stopping ────────────────────────────────────────────────────────────────

test('coming back with no call: it ends at once and the radio goes back', () => {
  const m = machine();
  m.start({ dialKhz: 14105, bwHz: 500 });
  const r = m.operator('activity');
  assert.strictEqual(r.state, 'off');
  assert.deepStrictEqual(r.do, ['end', 'return-radio']);
  assert.match(r.log[0], /ended — you are back/);
});

test('coming back during a call: it may finish for up to the finish limit, no new calls', () => {
  const m = machine();
  m.start({ dialKhz: 14105, bwHz: 500 });
  m.callStarted('W1AW');
  const r = m.operator('activity');
  assert.strictEqual(r.state, 'finishing');
  assert.deepStrictEqual(r.do, ['stop-listening']);
  assert.match(r.log[0], /may finish, for up to 3 min/);
  m.wait(2 * MIN); m.patAlive();
  assert.deepStrictEqual(m.tick().do, []);
  const done = m.callEnded();
  assert.strictEqual(done.state, 'off');
  assert.deepStrictEqual(done.do, ['cut-call', 'end', 'return-radio']);
  assert.match(done.log[0], /finished after you came back/);
});

test('a call that runs past the finish limit is cut off', () => {
  const m = machine({ finishCapMin: 3 });
  m.start({ dialKhz: 14105, bwHz: 500 });
  m.callStarted('W1AW');
  m.operator('activity');
  for (let i = 0; i < 5; i++) { m.wait(30000); m.patAlive(); m.tick(); }
  assert.strictEqual(m.state, 'finishing');
  m.wait(30000); m.patAlive();
  const r = m.tick();
  assert.strictEqual(r.state, 'off');
  assert.ok(r.do.includes('cut-call'));
  assert.match(r.log[0], /past the 3-minute finish limit/);
});

test('the finish limit is the operator\'s: 0 cuts the call as soon as they come back', () => {
  const m = machine({ finishCapMin: 0 });
  m.start({ dialKhz: 14105, bwHz: 500 });
  m.callStarted('W1AW');
  const r = m.operator('activity');
  assert.strictEqual(r.state, 'off');
  assert.ok(r.do.includes('cut-call'));
});

test('PTT, a spot click, the knob, a Connect, JTCAT, ECHOCAT taking control, the off switch: cut at once', () => {
  for (const kind of ['ptt', 'spot', 'knob', 'winlink-connect', 'jtcat', 'echocat', 'off']) {
    const m = machine();
    m.start({ dialKhz: 14105, bwHz: 500 });
    m.callStarted('W1AW');
    m.ptt(true);
    const r = m.operator(kind);
    assert.strictEqual(r.state, 'off', kind);
    assert.ok(r.do.includes('drop-ptt'), kind + ': PTT dropped');
    assert.ok(r.do.includes('cut-call'), kind + ': call cut');
    assert.ok(r.do.includes('end'), kind);
  }
});

test('an action that takes the radio leaves it where the operator put it; the off switch puts it back', () => {
  for (const kind of ['ptt', 'spot', 'knob', 'winlink-connect', 'jtcat', 'echocat']) {
    const m = machine();
    m.start({ dialKhz: 14105, bwHz: 500 });
    assert.ok(!m.operator(kind).do.includes('return-radio'), kind);
  }
  const m = machine();
  m.start({ dialKhz: 14105, bwHz: 500 });
  assert.ok(m.operator('off').do.includes('return-radio'));
  const t = machine();
  t.start({ dialKhz: 14105, bwHz: 500 });
  assert.ok(!t.operator('activity', { took: true }).do.includes('return-radio'), 'took: no return');
});

test('a PTT during the finish time still cuts at once', () => {
  const m = machine();
  m.start({ dialKhz: 14105, bwHz: 500 });
  m.callStarted('W1AW');
  m.operator('activity');
  const r = m.operator('ptt');
  assert.strictEqual(r.state, 'off');
  assert.ok(r.do.includes('cut-call'));
});

test('a transmit guard (SWR, stuck PTT, a refused key-down) ends it', () => {
  const m = machine();
  m.start({ dialKhz: 14105, bwHz: 500 });
  m.callStarted('W1AW');
  m.ptt(true);
  const r = m.txFault('the SWR guard tripped');
  assert.strictEqual(r.state, 'off');
  assert.deepStrictEqual(r.do, ['drop-ptt', 'cut-call', 'end', 'return-radio']);
  assert.match(r.log[0], /SWR guard/);
  assert.deepStrictEqual(m.txFault('again').do, [], 'off already: nothing');
});

// ── the watchdog ────────────────────────────────────────────────────────────

test('keyed, and Pat and the modem go quiet: PTT is dropped and it ends', () => {
  const m = machine();
  m.start({ dialKhz: 14105, bwHz: 500 });
  m.callStarted('W1AW');
  m.ptt(true);
  m.wait(L.PTT_SILENCE_MS - 1000);
  assert.deepStrictEqual(m.tick().do, []);
  m.wait(2000);
  const r = m.tick();
  assert.strictEqual(r.state, 'off');
  assert.strictEqual(r.do[0], 'drop-ptt');
  assert.match(r.log[0], /stopped answering while the radio was keyed — PTT dropped/);
});

test('keyed, the modem still talking: no drop', () => {
  const m = machine();
  m.start({ dialKhz: 14105, bwHz: 500 });
  m.ptt(true);
  for (let i = 0; i < 5; i++) { m.wait(5000); m.modemAlive(); assert.deepStrictEqual(m.tick().do, []); }
});

test('not keyed, Pat silent for a minute: it ends', () => {
  const m = machine();
  m.start({ dialKhz: 14105, bwHz: 500 });
  m.wait(L.PAT_SILENCE_MS + 1000);
  const r = m.tick();
  assert.strictEqual(r.state, 'off');
  assert.match(r.log[0], /Pat stopped answering/);
});

// ── the hour's transmit ─────────────────────────────────────────────────────

test('the duty meter counts transmit in a rolling hour', () => {
  const d = L.createDutyMeter();
  let t = 0;
  d.keyDown(t); t += 5 * MIN; d.keyUp(t);
  assert.strictEqual(d.usedMs(t), 5 * MIN);
  d.keyDown(t); t += MIN;
  assert.strictEqual(d.usedMs(t), 6 * MIN, 'a carrier still on counts to now');
  d.keyUp(t);
  t += 56 * MIN; // the first 2 min of the first over are out of the hour
  assert.strictEqual(d.usedMs(t), 4 * MIN);
  t += 10 * MIN;
  assert.strictEqual(d.usedMs(t), 0);
  assert.strictEqual(d.roomMs(t, 15 * MIN), 15 * MIN);
});

test('the hour\'s transmit used up: the call is cut, no answering, then listening again when there is room', () => {
  const m = machine({ dutyMinPerHour: 5 });
  m.start({ dialKhz: 14105, bwHz: 500 });
  m.callStarted('W1AW');
  m.ptt(true);
  for (let i = 0; i < 9; i++) { m.wait(30000); m.patAlive(); m.modemAlive(); m.tick(); }
  m.wait(30000); m.patAlive(); m.modemAlive();
  const r = m.tick();
  assert.strictEqual(r.state, 'resting');
  assert.deepStrictEqual(r.do, ['drop-ptt', 'cut-call', 'stop-listening']);
  assert.match(r.log[0], /5 minutes of transmit in the last hour/);
  assert.deepStrictEqual(m.callStarted('K1ABC').do, [], 'no calls while resting');
  // 50 min later only 0 min of the hour is left free... the 5 min over ended 50 min ago: still inside the hour.
  m.wait(50 * MIN); m.patAlive();
  assert.strictEqual(m.tick().state, 'resting');
  m.wait(11 * MIN); m.patAlive();
  const back = m.tick();
  assert.strictEqual(back.state, 'listening');
  assert.deepStrictEqual(back.do, ['start-listening']);
});

test('the duty limit is the operator\'s', () => {
  const m = machine({ dutyMinPerHour: 30 });
  assert.strictEqual(m.limits.dutyMinPerHour, 30);
  assert.strictEqual(m.dutyRoomMs(), 30 * MIN);
});

test('the off state ignores everything', () => {
  const m = machine();
  assert.deepStrictEqual(m.callStarted('W1AW').do, []);
  assert.deepStrictEqual(m.callEnded().do, []);
  assert.deepStrictEqual(m.operator('ptt').do, []);
  assert.deepStrictEqual(m.tick().do, []);
  assert.strictEqual(m.active(), false);
});

test('the caller\'s call sign from Pat\'s status and log', () => {
  assert.strictEqual(L.callerFromRemoteAddr('w1aw'), 'W1AW');
  assert.strictEqual(L.callerFromRemoteAddr('ardop://K3SBP'), 'K3SBP');
  assert.strictEqual(L.callerFromRemoteAddr('N0CALL-10@x'), 'N0CALL-10');
  assert.strictEqual(L.callerFromRemoteAddr(''), '');
  assert.strictEqual(L.callerFromRemoteAddr('127.0.0.1:8515'), '');
  assert.strictEqual(L.callFromPatLine('2026/12/08 12:00:00 Got connect (ardop): W1AW'), 'W1AW');
  assert.strictEqual(L.callFromPatLine('Connected to W1AW'), '');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
