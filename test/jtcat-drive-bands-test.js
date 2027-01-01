#!/usr/bin/env node
'use strict';
// JTCAT Drive kept per radio and band, and the owner's level around a Guest
// Pass (#1203). Runs lib/jtcat-drive-bands.js; main.js's side of it and the
// typing boxes are in jtcat-slider-wheel-test.js and level-box-test.js.
const assert = require('assert');
const D = require('../lib/jtcat-drive-bands');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}

// A shack: the live level, the settings and the clock. apply() is what main.js's applyJtcatTxGain does.
function shack(o) {
  const c = { settings: { activeRigId: 'A', jtcatTxGain: 0.36 }, live: 0.36, tx: false, remote: false, pass: 'idle', sent: [], timers: [] };
  Object.assign(c, o);
  c.set = (value, origin) => { const v = c.drive.set(value, origin); if (v == null) return; c.live = v; c.sent.push(v); };
  c.drive = D.createDrive({
    settings: () => c.settings, level: () => c.live, apply: c.set,
    bandOf: (hz) => { const m = hz / 1e6; return m > 14 && m < 14.4 ? '20m' : m > 7 && m < 7.3 ? '40m' : m > 21 && m < 21.5 ? '15m' : null; },
    remote: () => c.remote, sending: () => c.tx, passState: () => c.pass,
  }, { setTimeout: (f) => { c.timers.push(f); return f; }, clearTimeout: (t) => { c.timers = c.timers.filter((f) => f !== t); } });
  c.dial = (mhz) => c.drive.followBand(mhz * 1e6);
  c.after = () => c.drive.afterGuest();
  c.level = () => c.live;
  // What the next start has: whatever a save writes now, read back as main.js does.
  c.nextStart = () => { const s = JSON.parse(JSON.stringify(c.settings)); return shack({ settings: s, live: Number.isFinite(s.jtcatTxGain) ? s.jtcatTxGain : 1 }); };
  return c;
}

test('each band gets back the level set on it', () => {
  const c = shack();
  c.dial(14.074); c.set(0.25, 'popout');
  c.dial(7.074);
  assert.strictEqual(c.level(), 0.25, 'nothing kept: goes on as it was');
  c.set(0.81, 'popout');
  c.dial(14.074); assert.strictEqual(c.level(), 0.25);
  c.dial(7.074); assert.strictEqual(c.level(), 0.81);
  assert.strictEqual(c.sent.pop(), 0.81, 'put in force through main.js, which tells the windows and the phone');
});

test('a band only passed through keeps nothing: Drive never jumps up to a level nobody set', () => {
  const c = shack({ live: 1 });
  c.settings.jtcatTxGain = 1;
  for (const f of [14.074, 7.074, 21.074, 14.074]) c.dial(f);
  c.set(0.04, 'popout');
  c.dial(7.074);
  assert.strictEqual(c.level(), 0.04);
  assert.strictEqual(JSON.stringify(c.settings.jtcatTxGainByBand), '{"A":{"20m":0.04}}');
});

test('levels are per radio, and one set before the new radio reports a frequency is not the old radio\'s', () => {
  const c = shack();
  c.dial(14.074); c.set(0.04, 'popout');
  c.settings.activeRigId = 'B';
  c.set(1, 'popout'); // B is off, or has no CAT
  c.settings.activeRigId = 'A';
  c.dial(14.074);
  assert.strictEqual(c.level(), 0.04);
  c.settings.activeRigId = 'B';
  c.dial(14.074); c.set(0.5, 'popout'); c.dial(7.074);
  c.settings.activeRigId = 'A';
  c.dial(14.074); assert.strictEqual(c.level(), 0.04);
  c.settings.activeRigId = 'B';
  c.dial(14.074); assert.strictEqual(c.level(), 0.5);
});

test('nothing changes during an over; it follows when the over ends, with no further report', () => {
  const c = shack();
  c.dial(7.074); c.set(0.81, 'popout'); c.dial(14.074); c.set(0.25, 'popout');
  c.tx = true;
  c.dial(7.074);
  assert.strictEqual(c.level(), 0.25);
  c.timers.shift()();
  assert.strictEqual(c.level(), 0.25, 'still sending: waits again');
  c.tx = false;
  c.timers.shift()();
  assert.strictEqual(c.level(), 0.81);
});

test('a guest\'s changes are not kept, and the owner\'s level comes back when the pass ends', () => {
  for (const kept of [true, false]) {
    const c = shack();
    c.dial(14.074);
    if (kept) c.set(0.25, 'popout');
    const mine = c.level(), map = JSON.stringify(c.settings.jtcatTxGainByBand);
    c.pass = 'active';
    c.set(1, 'guest'); c.dial(7.074); c.set(0.9, 'guest'); c.dial(14.074);
    c.pass = 'ended';
    c.after();
    assert.strictEqual(c.level(), mine);
    assert.strictEqual(JSON.stringify(c.settings.jtcatTxGainByBand), map);
    c.set(0.5, 'popout'); c.after();
    assert.strictEqual(c.level(), 0.5, 'once only');
  }
});

test('a level the owner sets during a pass is theirs: the end of the pass does not raise it again', () => {
  // [state it is set in, from where]
  for (const [state, from] of [['active', 'popout'], ['active', 'main'], ['expiring', 'popout'], ['active', 'remote'], ['paused', 'popout'], ['paused', 'remote']]) {
    for (const mhz of [14.074, 0]) { // 0: the band is not known, so nothing is kept for it
      const c = shack();
      if (mhz) c.dial(mhz);
      c.set(0.81, 'popout');
      c.pass = 'active'; c.set(1, 'guest');
      if (state === 'paused') { c.pass = 'paused'; c.after(); assert.strictEqual(c.level(), 0.81); }
      c.pass = state; c.set(0.04, from);
      c.pass = 'ended'; c.after();
      assert.strictEqual(c.level(), 0.04, `${state} ${from} ${mhz}`);
    }
  }
});

test('after the owner\'s change, a guest\'s next one goes back to the owner\'s new level', () => {
  const c = shack();
  c.dial(14.074); c.set(0.81, 'popout');
  c.pass = 'active';
  c.set(1, 'guest'); c.set(0.04, 'popout'); c.set(0.9, 'guest');
  c.pass = 'ended'; c.after();
  assert.strictEqual(c.level(), 0.04);
});

test('the owner takes the radio back: their level at once, and again after each hand-back', () => {
  const c = shack();
  c.dial(14.074); c.set(0.04, 'popout');
  for (let i = 0; i < 2; i++) {
    c.pass = 'active'; c.set(1, 'guest');
    c.pass = 'paused'; c.after();
    assert.strictEqual(c.level(), 0.04);
    c.set(1, 'guest');
    assert.strictEqual(c.level(), 0.04, 'a guest changes nothing while the owner has the radio');
  }
});

test('the owner\'s level never comes back in the middle of an over', () => {
  const run = (between) => {
    const c = shack();
    c.dial(14.074); c.set(0.81, 'popout');
    c.pass = 'active'; c.set(0.04, 'guest');
    c.pass = 'paused'; c.tx = true; c.after();
    assert.strictEqual(c.level(), 0.04, 'sending: waits');
    between(c);
    (c.timers.shift() || (() => {}))(); // still sending
    const during = c.level();
    c.tx = false;
    while (c.timers.length) c.timers.shift()();
    return [during, c.level(), c];
  };
  assert.deepStrictEqual(run(() => {}).slice(0, 2), [0.04, 0.81]);
  // Lowered by the owner meanwhile: it stays there.
  assert.deepStrictEqual(run((c) => c.set(0.01, 'popout')).slice(0, 2), [0.01, 0.01]);
  // Handed back to the guest meanwhile: the guest's stays until the end.
  const [, lvl, c] = run((x) => { x.pass = 'active'; });
  assert.strictEqual(lvl, 0.04);
  c.pass = 'ended'; c.after();
  assert.strictEqual(c.level(), 0.81);
});

test('a remote shack\'s radio is left to the shack', () => {
  const c = shack();
  c.dial(14.074); c.set(0.25, 'popout');
  c.remote = true;
  c.set(0.5, 'popout'); c.dial(7.074);
  assert.strictEqual(JSON.stringify(c.settings.jtcatTxGainByBand), '{"A":{"20m":0.25}}');
});

test('a level is always 0 to 100 %, whatever is typed, sent or stored', () => {
  const c = shack();
  c.dial(14.074);
  c.set(7, 'remote'); assert.strictEqual(c.level(), 1);
  c.set(-3, 'popout'); assert.strictEqual(c.level(), 0);
  c.set('x', 'popout'); assert.strictEqual(c.level(), 0);
  assert.strictEqual(D.stored({ A: { '20m': 50 } }, 'A', '20m'), 1);
  for (const bad of [null, [], 'x', { A: null }, { A: { '20m': '1' } }, { A: { '20m': NaN } }]) assert.strictEqual(D.stored(bad, 'A', '20m'), null);
  assert.strictEqual(D.stored({}, '__proto__', 'constructor'), null);
});

test('no frequency, or one outside a ham band, changes nothing', () => {
  const c = shack();
  c.dial(14.074); c.dial(0); c.dial(10);
  assert.strictEqual(c.level(), 0.36);
  assert.deepStrictEqual(c.sent, []);
});

// Fault: the level from before the pass came back, not the one kept for the band the pass moved to.
test('a kept level loaded by a band change during a pass is the owner\'s from then on', () => {
  const c = shack();
  c.dial(7.074); c.set(0.81, 'popout');
  c.dial(14.074); c.set(0.25, 'popout');
  c.pass = 'active'; c.set(1, 'guest');
  c.dial(7.074);
  assert.strictEqual(c.level(), 0.81, 'the band\'s own level, not the guest\'s');
  c.set(0.9, 'guest');
  c.dial(21.074); // nothing kept here
  assert.strictEqual(c.level(), 0.9);
  c.pass = 'ended'; c.after();
  assert.strictEqual(c.level(), 0.81, 'the last level of the owner\'s, not 0.25 from two bands ago');
  assert.strictEqual(JSON.stringify(c.settings.jtcatTxGainByBand), '{"A":{"40m":0.81,"20m":0.25}}');
});

test('the same when the guest had chosen the very level that is kept there', () => {
  const c = shack();
  c.dial(7.074); c.set(0.81, 'popout');
  c.dial(14.074); c.set(0.25, 'popout');
  c.pass = 'active'; c.set(0.81, 'guest');
  c.dial(7.074); c.dial(21.074);
  c.pass = 'ended'; c.after();
  assert.strictEqual(c.level(), 0.81);
});

// Fault: closing POTACAT during a pass saved the guest's level as the owner's.
test('whatever saves the settings during a pass, the owner\'s level is what is on disk', () => {
  const c = shack();
  c.dial(14.074); c.set(0.04, 'popout');
  c.pass = 'active'; c.set(1, 'guest');
  assert.strictEqual(c.level(), 1, 'the guest\'s is in force');
  assert.strictEqual(c.settings.jtcatTxGain, 0.04);
  const n = c.nextStart();
  assert.strictEqual(n.level(), 0.04);
  n.dial(7.074); assert.strictEqual(n.level(), 0.04, 'and on a band with nothing kept');
  // The pass over but the last over still going out: closing then is the same.
  c.pass = 'ended'; c.tx = true; c.after();
  assert.strictEqual(c.level(), 1);
  assert.strictEqual(c.nextStart().level(), 0.04);
});

test('an owner who never set a level has the one they had written down, not the guest\'s', () => {
  const c = shack({ settings: { activeRigId: 'A' }, live: 0.5 });
  c.pass = 'active'; c.set(1, 'guest');
  assert.strictEqual(c.nextStart().level(), 0.5);
  c.pass = 'ended'; c.after();
  assert.strictEqual(c.level(), 0.5);
});

test('a window opened during a pass shows the level in force; otherwise the settings speak', () => {
  const c = shack();
  assert.deepStrictEqual(c.drive.shown(), {});
  c.pass = 'active'; c.set(1, 'guest');
  assert.deepStrictEqual(c.drive.shown(), { jtcatTxGain: 1 });
  c.pass = 'ended'; c.after();
  assert.deepStrictEqual(c.drive.shown(), {});
});

test('another radio chosen during a pass: the last radio\'s level is not put on it', () => {
  const c = shack();
  c.dial(14.074); c.set(0.81, 'popout'); c.dial(7.074); c.set(0.04, 'popout');
  c.pass = 'active'; c.set(1, 'guest');
  c.settings.activeRigId = 'B'; // off, or no frequency yet
  c.settings.jtcatTxGain = 0.02;
  c.pass = 'ended'; c.after();
  assert.strictEqual(c.level(), 0.02);
});

test('the log line: whose level, the silent warning, and the RF power at the pass\'s cap', () => {
  const c = shack();
  assert.strictEqual(c.drive.line(0.25, 'popout', 0), '[JTCAT] TX power set to 50% by the JTCAT window');
  assert.ok(/by the Guest Pass guest \(the FT8 audio level; the radio's RF power stays capped at the pass's 25 W\)$/.test(c.drive.line(1, 'guest', 25)));
  assert.ok(/set to 5% by the ECHOCAT client \S WARNING: effectively silent/.test(c.drive.line(0.0025, 'remote', 0)));
  c.dial(14.074);
  assert.ok(/by the level kept for 20m$/.test(c.drive.line(0.25, 'band', 0)));
});

console.log(`\nJTCAT Drive per band: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
