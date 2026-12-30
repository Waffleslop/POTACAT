#!/usr/bin/env node
'use strict';
// JTCAT Drive kept per radio and band, and typed as a number (#1203).
const assert = require('assert');
const path = require('path');
const vm = require('vm');
const { readSrc } = require('./_src');
const D = require('../lib/jtcat-drive-bands');
const main = readSrc(path.join(__dirname, '..', 'main.js'));
const web = readSrc(path.join(__dirname, '..', 'renderer', 'remote.js'));

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}
function slice(src, from, to) {
  const a = src.indexOf(from), b = src.indexOf(to, a + 1);
  assert.ok(a >= 0 && b > a, 'slice ' + from);
  return src.slice(a, b);
}

// main.js's own functions, with the windows and the engine stubbed.
function shack(o) {
  const sent = [];
  const c = {
    settings: { activeRigId: 'A', jtcatTxGain: 0.36 }, _jtcatDirectTxGainLevel: 0.36, _currentFreqHz: 0, tx: false, remote: false, pass: 'idle',
    JTCAT_TX_SILENT_PCT: 5, _jtcatTxGainSaveTimer: null, clearTimeout() {}, setTimeout: () => 1, saveSettings() {}, sendCatLog() {},
    freqToBand: (m) => (m > 14 && m < 14.4 ? '20m' : m > 7 && m < 7.3 ? '40m' : m > 21 && m < 21.5 ? '15m' : null),
    isRemoteMode: () => c.remote, jtcatAnyTxActive: () => c.tx,
    win: null, jtcatPopoutWin: { isDestroyed: () => false, webContents: { send: (ch, v) => sent.push(v) } },
    remoteServer: { broadcastJtcatTxGainState: (m) => sent.push('phone ' + m.value) },
    require: () => D, sent,
  };
  c.passEnforcement = { getState: () => c.pass };
  Object.assign(c, o);
  vm.createContext(c);
  const body = slice(main, "const JtcatDriveBands = require(", 'function applyJtcatTxGain(') + slice(main, 'function applyJtcatTxGain(', '\n}\n') + '\n}\n';
  vm.runInContext(body + 'this.dial = (mhz) => jtcatTxGainFollowBand(mhz * 1e6); this.set = applyJtcatTxGain; this.after = jtcatDriveAfterGuest;', c);
  c.level = () => c.settings.jtcatTxGain;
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
  assert.strictEqual(c._jtcatDirectTxGainLevel, 0.81, 'the direct audio routes too');
  assert.ok(c.sent.includes(0.81) && c.sent.includes('phone 0.81'), 'the window and the phone follow');
});

test('a band only passed through keeps nothing: Drive never jumps up to a level nobody set', () => {
  const c = shack({ _jtcatDirectTxGainLevel: 1 });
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
  const timers = [];
  const c = shack({ setTimeout: (f) => timers.push(f) });
  c.dial(7.074); c.set(0.81, 'popout'); c.dial(14.074); c.set(0.25, 'popout');
  timers.length = 0;
  c.tx = true;
  c.dial(7.074);
  assert.strictEqual(c.level(), 0.25);
  timers.shift()();
  assert.strictEqual(c.level(), 0.25, 'still sending: waits again');
  c.tx = false;
  timers.shift()();
  assert.strictEqual(c.level(), 0.81);
});

test('a guest\'s changes are not kept, and the owner\'s level comes back when the pass ends', () => {
  for (const kept of [true, false]) {
    const c = shack();
    c.dial(14.074);
    if (kept) c.set(0.25, 'popout');
    const mine = c.level(), map = JSON.stringify(c.settings.jtcatTxGainByBand);
    c.pass = 'active';
    c.set(1, 'remote'); c.dial(7.074); c.set(0.9, 'remote'); c.dial(14.074);
    c.pass = 'ended';
    c.after();
    assert.strictEqual(c.level(), mine);
    assert.strictEqual(JSON.stringify(c.settings.jtcatTxGainByBand), map);
    c.set(0.5, 'popout'); c.after();
    assert.strictEqual(c.level(), 0.5, 'once only');
  }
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

test('wiring: it follows the dial, it is a machine setting, and Drive never sets watts', () => {
  assert.ok(/if \(!\(sdrHoldsDial\(\) && hz === listenSdr\.hz\)\) jtcatTxGainFollowBand\(hz\);/.test(main));
  assert.ok(/passEnforcement\.on\('ended'[\s\S]{0,900}jtcatDriveAfterGuest\(\);/.test(main));
  assert.ok(/'jtcatTxGainByBand',/.test(slice(main, "'jtcatRxGainByBand',", "'winlinkTxGain'")));
  assert.ok(!/TxPower|set-tx-power/.test(slice(main, 'function jtcatTxGainFollowBand(', '\n}\n')));
});

test('ECHOCAT Web: a typed value goes in through the slider, inside its limits', () => {
  const seen = [];
  const el = (o) => Object.assign({ h: {}, style: {}, textContent: '', kids: [], addEventListener(t, f) { this.h[t] = f; }, querySelector() { return this.kids[0] || null; }, appendChild(k) { this.kids.push(k); }, focus() {}, select() {} }, o);
  const ctrl = el({ min: '0', max: '100', value: '100', dispatchEvent() { seen.push(Number(this.value)); } });
  let box;
  const ctx = { document: { createElement: () => (box = el({ value: '' })) }, Event: function E() {}, ctrl };
  vm.createContext(ctx);
  vm.runInContext(slice(web, 'function ft8LevelText(', '  ft8TypeLevel(ft8RxGain') + '\nthis.f = ft8TypeLevel; this.t = ft8LevelText;', ctx);
  const type = (v, key) => {
    const val = el({ textContent: '100%' });
    ctx.f(ctrl, val); val.h.click(); box.value = v;
    if (key) box.h.keydown({ key, preventDefault() {}, stopPropagation() {} });
    box.h.blur();
    return val.textContent;
  };
  type('37', 'Enter'); type('250', 'Enter'); type('-5', '');
  assert.deepStrictEqual(seen, [37, 100, 0]);
  assert.strictEqual(type('40', 'Escape'), '100%');
  assert.strictEqual(type('', ''), '100%');
  assert.strictEqual(seen.length, 3);
  // A level that arrives while the box is open drops it; removal fires blur.
  const val = el({ textContent: '100%' });
  ctx.f(ctrl, val); val.h.click(); box.value = '9';
  ctx.t(val, '20%'); box.h.blur();
  assert.strictEqual(val.textContent, '20%');
  assert.strictEqual(seen.length, 3, 'nothing sent back');
  assert.ok(/ft8TypeLevel\(ft8TxGain, ft8TxGainVal\);/.test(web));
});

test('both pages drop an open box when a level comes from elsewhere', () => {
  const pop = readSrc(path.join(__dirname, '..', 'renderer', 'jtcat-popout.js'));
  for (const v of ['jpRxGainVal', 'jpTxGainVal']) assert.ok(pop.includes(`jpLevelText(${v}, pct + '%')`), v);
  for (const v of ['rgVal', 'tgVal']) assert.ok(web.includes(`ft8LevelText(${v}, `), v);
  assert.ok(/if \(done \|\| box\.dropped\) return;/.test(pop) && /if \(done \|\| box\.dropped\) return;/.test(web));
  assert.ok(/if \(openBox && !openBox\.finished\) return;/.test(pop), 'the RF power box is not taken away mid-type');
});

console.log(`\nJTCAT Drive per band: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
