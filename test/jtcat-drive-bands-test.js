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
  vm.runInContext(body + 'this.dial = (mhz) => jtcatTxGainFollowBand(mhz * 1e6); this.set = applyJtcatTxGain;', c);
  c.level = () => c.settings.jtcatTxGain;
  return c;
}

test('each band gets its own level back, a band never adjusted included', () => {
  const c = shack();
  c.dial(14.074);
  c.dial(7.074);
  assert.strictEqual(c.level(), 0.36, 'nothing kept: goes on as it was');
  c.set(0.81, 'popout');
  c.dial(14.074);
  assert.strictEqual(c.level(), 0.36, '20 m was never adjusted, and is back where it was run');
  c.dial(7.074);
  assert.strictEqual(c.level(), 0.81);
  assert.strictEqual(c._jtcatDirectTxGainLevel, 0.81, 'the direct audio routes too');
  assert.ok(c.sent.includes(0.81) && c.sent.includes('phone 0.81'), 'the window and the phone follow');
});

test('a level is never carried to another radio on the same band', () => {
  const c = shack();
  c.dial(14.074);
  c.set(1, 'popout');
  c.settings.activeRigId = 'B';
  c.dial(14.074);
  c.set(0.04, 'popout');
  c.settings.activeRigId = 'A';
  c.dial(14.074);
  assert.strictEqual(c.level(), 1);
  c.settings.activeRigId = 'B';
  c.dial(14.074);
  assert.strictEqual(c.level(), 0.04);
});

test('nothing changes during a transmission; the next frequency report does it', () => {
  const c = shack();
  c.dial(7.074); c.set(0.81, 'popout'); c.dial(14.074); c.set(0.25, 'popout');
  c.tx = true;
  c.dial(7.074);
  assert.strictEqual(c.level(), 0.25);
  c.tx = false;
  c.dial(7.074);
  assert.strictEqual(c.level(), 0.81);
});

test('a guest\'s changes are not kept as the owner\'s, and a remote shack\'s radio is left to the shack', () => {
  const c = shack();
  c.dial(14.074); c.set(0.25, 'popout');
  c.pass = 'active';
  c.set(1, 'remote'); c.dial(7.074); c.dial(21.074);
  c.pass = 'idle';
  c.dial(14.074);
  assert.strictEqual(c.level(), 0.25);
  for (const b of ['40m', '15m']) assert.strictEqual(D.stored(c.settings.jtcatTxGainByBand, 'A', b), null, b + ': nor after the pass has ended');
  c.remote = true;
  c.set(0.5, 'popout'); c.dial(7.074);
  assert.strictEqual(D.stored(c.settings.jtcatTxGainByBand, 'A', '20m'), 0.25);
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
  assert.ok(/jtcatRxGainFollowBand\(hz\);\s*jtcatTxGainFollowBand\(hz\);/.test(main));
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
  vm.runInContext(slice(web, 'function ft8TypeLevel(', '  ft8TypeLevel(ft8RxGain') + '\nthis.f = ft8TypeLevel;', ctx);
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
  assert.ok(/ft8TypeLevel\(ft8TxGain, ft8TxGainVal\);/.test(web));
});

console.log(`\nJTCAT Drive per band: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
