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
    const mine = c.level(), map = JSON.stringify({ A: { '20m': mine } }); // the owner's own, filed by the pass if it was not kept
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
  c.settings.jtcatTxGainByBand.A['40m'] = 1;
  c.set(0.5, 'popout'); c.dial(7.074);
  assert.strictEqual(c.level(), 0.5, 'nothing of this shack is loaded onto the other');
  delete c.settings.jtcatTxGainByBand.A['40m'];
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

// The end of a pass: the level kept for the band the radio is on, else the one from before the pass.
test('a pass that visited a band with a kept level leaves the owner the level from before it', () => {
  for (const how of ['nothing', 'guest sets on the way', 'guest sets on the way back']) {
    for (const end of ['ended', 'paused']) {
      const c = shack();
      c.dial(7.074); c.set(0.81, 'popout');
      c.dial(21.074); c.live = c.settings.jtcatTxGain = 0.04; // in force, nothing kept here
      const kept = '{"A":{"40m":0.81,"15m":0.04}}'; // 15m: the owner's level, where the owner was
      c.pass = 'active'; c.after();
      c.dial(7.074);
      assert.strictEqual(c.level(), 0.81, 'the band\'s own level');
      if (how === 'guest sets on the way') c.set(0.9, 'guest');
      c.dial(21.074);
      if (how === 'nothing') assert.strictEqual(c.level(), 0.04, 'nobody chose 0.81 for this band');
      if (how === 'guest sets on the way back') c.set(1, 'guest');
      assert.strictEqual(c.nextStart().level(), 0.04, 'closing during the pass: ' + how);
      c.pass = end; c.after();
      assert.strictEqual(c.level(), 0.04, how + ', ' + end);
      assert.strictEqual(c.nextStart().level(), 0.04);
      assert.strictEqual(JSON.stringify(c.settings.jtcatTxGainByBand), kept);
    }
  }
});

test('a pass that ends on a band with a kept level leaves that one, on disk too', () => {
  const c = shack();
  c.dial(7.074); c.set(0.81, 'popout');
  c.dial(14.074); c.set(0.25, 'popout');
  c.pass = 'active'; c.dial(7.074); c.set(1, 'guest');
  assert.strictEqual(c.settings.jtcatTxGain, 0.25, 'not written while the pass runs');
  c.pass = 'ended'; c.after();
  assert.strictEqual(c.level(), 0.81);
  assert.strictEqual(c.nextStart().level(), 0.81);
});

test('taken back, moved by the owner, and ended: no jump when the pass runs out', () => {
  const c = shack();
  c.dial(7.074); c.set(0.04, 'popout');
  c.dial(21.074); c.live = c.settings.jtcatTxGain = 0.5;
  c.pass = 'active'; c.dial(7.074); c.set(1, 'guest');
  c.pass = 'paused'; c.after();
  assert.strictEqual(c.level(), 0.04);
  c.dial(21.074);
  const before = c.level();
  assert.strictEqual(before, 0.5, 'the owner\'s own on a band with none kept');
  c.pass = 'ended'; c.after();
  assert.strictEqual(c.level(), before);
});

// Fault: 20m came back at 40m's level once the pass had ended on 40m.
test('the band the owner was on when a pass first changed Drive gets its level back later; no other band is filed', () => {
  const start = () => {
    const c = shack();
    c.dial(7.074); c.set(0.81, 'popout');
    c.dial(14.074); c.live = c.settings.jtcatTxGain = 0.04; // in force, not kept
    c.pass = 'active';
    return c;
  };
  const ways = {
    'band load': (c) => c.dial(7.074),
    'through a band with none kept': (c) => { c.dial(21.074); c.dial(7.074); },
    'guest sets on the way': (c) => { c.dial(21.074); c.set(1, 'guest'); c.dial(7.074); },
    'guest sets while the move waits for an over': (c) => { c.tx = true; c.dial(7.074); c.set(1, 'guest'); c.tx = false; },
    'guest sets first': (c) => { c.set(1, 'guest'); c.dial(7.074); },
    'owner moves while they have it back': (c) => { c.pass = 'paused'; c.after(); c.dial(7.074); },
  };
  for (const how of Object.keys(ways)) {
    const c = start();
    ways[how](c);
    c.pass = 'ended'; c.after();
    assert.strictEqual(c.level(), 0.81, how);
    assert.strictEqual(JSON.stringify(c.settings.jtcatTxGainByBand), '{"A":{"40m":0.81,"20m":0.04}}', how);
    c.dial(14.074);
    assert.strictEqual(c.level(), 0.04, how);
  }
  // A pass that changes nothing files nothing; nor does one with no band known, or another shack's level.
  const c = start();
  c.dial(21.074); c.dial(14.074); c.pass = 'ended'; c.after();
  assert.strictEqual(JSON.stringify(c.settings.jtcatTxGainByBand), '{"A":{"40m":0.81}}');
  const n = shack({ pass: 'active' });
  n.dial(14.074); n.set(1, 'guest');
  assert.strictEqual(n.settings.jtcatTxGainByBand, undefined);
  for (const back of [true, false]) {
    const r = shack();
    r.dial(14.074); r.remote = true; r.set(0.9, 'popout');
    r.remote = !back; r.pass = 'active'; r.set(1, 'guest');
    assert.strictEqual(r.settings.jtcatTxGainByBand, undefined);
  }
  const away = shack();
  away.dial(14.074); away.remote = true; away.pass = 'active'; away.set(1, 'guest');
  assert.strictEqual(away.settings.jtcatTxGainByBand, undefined);
  // Only the first change: a band the owner went to later in the pass is not filed.
  const l = start();
  l.dial(7.074); l.pass = 'paused'; l.after(); l.dial(21.074);
  l.pass = 'active'; l.set(1, 'guest');
  assert.strictEqual(JSON.stringify(l.settings.jtcatTxGainByBand), '{"A":{"40m":0.81,"20m":0.04}}');
  // One already kept is not written over by the level in force.
  const k = start();
  k.settings.jtcatTxGainByBand.A['20m'] = 0.3;
  k.set(1, 'guest');
  assert.strictEqual(k.settings.jtcatTxGainByBand.A['20m'], 0.3);
});

// Fault: it went up to the level from before the pass.
test('a band with nothing kept is never louder than the level in force, for a guest or an owner who took the radio back', () => {
  const on40 = () => {
    const c = shack();
    c.dial(7.074); c.set(0.04, 'popout');
    c.dial(21.074); c.live = c.settings.jtcatTxGain = 0.81;
    c.pass = 'active'; c.dial(7.074);
    assert.strictEqual(c.level(), 0.04);
    return c;
  };
  const g = on40();
  g.dial(14.074);
  assert.strictEqual(g.level(), 0.04, 'guest');
  const o = on40();
  o.pass = 'paused'; o.after(); o.dial(14.074);
  assert.strictEqual(o.level(), 0.04, 'owner');
  o.pass = 'ended'; o.after();
  assert.strictEqual(o.level(), 0.04, 'and the pass running out does not raise it');
  assert.strictEqual(o.nextStart().level(), 0.04);
  // The radio was never the guest's to change: moved by the owner during the pause only.
  const p = shack();
  p.dial(7.074); p.set(0.04, 'popout');
  p.dial(21.074); p.live = p.settings.jtcatTxGain = 0.81;
  p.pass = 'paused'; p.dial(7.074); p.dial(14.074);
  p.pass = 'ended'; p.after();
  assert.strictEqual(p.level(), 0.04);
  // Handed back after that, and raised by the guest: the end is the owner's again.
  const h = on40();
  h.pass = 'paused'; h.after(); h.pass = 'active'; h.dial(14.074); h.set(1, 'guest');
  h.pass = 'ended'; h.after();
  assert.strictEqual(h.level(), 0.81, 'the one from before the pass');
});

test('a level the guest chose stays when the guest moves to a band with none kept', () => {
  for (const v of [1, 0.01]) {
    const c = shack();
    c.dial(14.074); c.set(0.25, 'popout');
    c.pass = 'active'; c.set(v, 'guest');
    c.dial(21.074);
    assert.strictEqual(c.level(), v);
  }
  // Not once the owner has the radio, also if the over they took it back in has just ended.
  const c = shack();
  c.dial(14.074); c.set(0.25, 'popout');
  c.pass = 'active'; c.set(1, 'guest');
  c.pass = 'paused'; c.dial(21.074);
  assert.strictEqual(c.level(), 0.25);
});

test('the pass ends during an over, with a band change waiting: the new band counts', () => {
  const c = shack();
  c.dial(7.074); c.set(0.81, 'popout');
  c.dial(14.074); c.set(0.25, 'popout');
  c.pass = 'active'; c.set(1, 'guest');
  c.tx = true; c.dial(7.074);
  c.pass = 'ended'; c.after();
  assert.strictEqual(c.level(), 1, 'sending: waits');
  c.tx = false;
  c.timers.pop()(); // the owner's wait comes first
  assert.strictEqual(c.level(), 0.81);
  while (c.timers.length) c.timers.shift()();
  assert.strictEqual(c.level(), 0.81);
});

// Fault: the waiting load undid it, and filed it under the band that was left.
test('a level set while a band change waits for an over is for the new band, and stays', () => {
  for (const from of ['popout', 'remote', 'guest']) {
    const c = shack();
    c.dial(7.074); c.set(0.81, 'popout');
    c.dial(14.074); c.set(0.25, 'popout');
    if (from === 'guest') c.pass = 'active';
    c.tx = true; c.dial(7.074);
    c.set(0.01, from);
    c.tx = false;
    while (c.timers.length) c.timers.shift()();
    c.dial(7.074);
    assert.strictEqual(c.level(), 0.01, from);
    assert.strictEqual(JSON.stringify(c.settings.jtcatTxGainByBand), from === 'guest' ? '{"A":{"40m":0.81,"20m":0.25}}' : '{"A":{"40m":0.01,"20m":0.25}}');
  }
});

test('a dial that came back before the over ended: the level is for the band it is on', () => {
  const c = shack();
  c.dial(14.074); c.tx = true; c.dial(7.074); c.dial(14.075);
  c.set(0.01, 'popout');
  assert.strictEqual(JSON.stringify(c.settings.jtcatTxGainByBand), '{"A":{"20m":0.01}}');
});

test('another radio chosen while a band change waits: the old radio\'s wait does nothing to it', () => {
  for (const sets of [false, true]) {
    const c = shack({ settings: { activeRigId: 'A', jtcatTxGain: 0.36, jtcatTxGainByBand: { B: { '40m': 1 } } } });
    c.dial(14.074); c.tx = true; c.dial(7.074);
    c.settings.activeRigId = 'B'; // no frequency from it yet
    if (sets) c.set(0.02, 'popout');
    c.tx = false;
    while (c.timers.length) c.timers.shift()();
    assert.strictEqual(c.level(), sets ? 0.02 : 0.36);
    assert.strictEqual(JSON.stringify(c.settings.jtcatTxGainByBand), '{"B":{"40m":1}}');
  }
});

test('pass states without a pass\'s change touch nothing, and say nothing', () => {
  const c = shack();
  c.dial(14.074); c.set(0.25, 'popout');
  c.settings.jtcatTxGainByBand.A['20m'] = 0.9; // would show if it were loaded
  c.sent.length = 0;
  for (const p of ['pending', 'active', 'paused', 'active', 'ended', 'idle']) { c.pass = p; c.after(); }
  assert.deepStrictEqual(c.sent, []);
  assert.strictEqual(c.level(), 0.25);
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

test('a level the owner never chose is not kept for a band by a pass', () => {
  const c = shack({ settings: { activeRigId: 'A' }, live: 1 });
  c.dial(14.074);
  c.pass = 'active'; c.set(0.5, 'guest');
  c.pass = 'ended'; c.after();
  c.dial(7.074); c.set(0.04, 'popout');
  c.dial(14.074);
  assert.strictEqual(c.level(), 0.04, 'not back to full');
});

test('two passes in a row: the band the first one ended on is the owner\'s', () => {
  const c = shack();
  c.dial(7.074); c.set(0.81, 'popout');
  c.dial(14.074); c.set(0.04, 'popout');
  delete c.settings.jtcatTxGainByBand.A['20m'];
  c.pass = 'active'; c.dial(21.074);
  c.pass = 'ended'; c.after();
  c.pass = 'active'; c.dial(7.074); assert.strictEqual(c.level(), 0.81);
  c.pass = 'ended'; c.after();
  c.dial(21.074);
  assert.strictEqual(c.level(), 0.04);
});

test('a level set while driving another shack is no band\'s here, also after a pass that changed nothing', () => {
  const c = shack();
  c.dial(7.074); c.set(0.04, 'popout'); c.dial(14.074);
  c.remote = true; c.set(1, 'popout'); c.remote = false;
  c.pass = 'active'; c.after(); c.pass = 'ended'; c.after();
  c.pass = 'active'; c.set(0.5, 'guest');
  assert.strictEqual(JSON.stringify(c.settings.jtcatTxGainByBand), '{"A":{"40m":0.04}}');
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
