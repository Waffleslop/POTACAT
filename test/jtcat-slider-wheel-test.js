#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// K4RVC (first FT8 day, 2026-10-20): "for TX Pwr and Drive trying to drag
// that setting with the mouse is making large changes ... use the scroll
// wheel ... and/or type in a value." The JTCAT pop-out's level sliders are
// 56-80 px wide; jpWheelAndType adds wheel stepping (Shift = 5 steps) over
// the slider or its readout, and click-to-type on the readout, both feeding
// the existing 'input'/'change' handlers so nothing else changes.
// Run: node test/jtcat-slider-wheel-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const LevelBox = require('../lib/level-box');
const R = (f) => readSrc(path.join(__dirname, '..', f)).replace(/\r\n/g, '\n');
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
console.log('JTCAT slider wheel + type');
const pop = R('renderer/jtcat-popout.js');
const fn = pop.slice(pop.indexOf('function jpWheelAndType('), pop.indexOf('function stopPopoutAudio('));

test('applied to RX gain, Drive and TX Pwr (with its choices list)', () => {
  assert.ok(/jpWheelAndType\(jpRxGain, jpRxGainVal\);/.test(fn));
  assert.ok(/jpWheelAndType\(jpTxGain, jpTxGainVal\);/.test(fn));
  assert.ok(/jpWheelAndType\(jpRfRange, jpRfVal, \{ select: jpRfSelect \}\);/.test(fn));
  // Applied after all three controls exist in scope (declared above the helper).
  const decl = (id) => pop.indexOf(`document.getElementById('${id}')`);
  for (const id of ['jp-rx-gain', 'jp-tx-gain', 'jp-rf-power', 'jp-rf-power-select']) assert.ok(decl(id) > 0 && decl(id) < pop.indexOf('function jpWheelAndType('), id + ' declared before use');
});

test('wheel steps by the slider\'s own step, Shift ×5, clamped, and fires the existing handlers', () => {
  assert.ok(/var step = Number\(el\.step\) \|\| 1;/.test(fn));
  assert.ok(/dir \* step \* \(big \? 5 : 1\)/.test(fn));
  assert.ok(/v = Math\.max\(min, Math\.min\(max, v\)\);/.test(fn));
  assert.ok(/el\.dispatchEvent\(new Event\('input', \{ bubbles: true \}\)\);\n\s*el\.dispatchEvent\(new Event\('change', \{ bubbles: true \}\)\);/.test(fn), 'input + change, so the RF send/paint and the gain sync run unchanged');
  assert.ok(/e\.preventDefault\(\);\n\s*stepBy\(e\.deltaY < 0 \? 1 : -1, e\.shiftKey\);/.test(fn), 'wheel up = more; the page does not scroll');
  assert.ok(/addEventListener\('wheel', onWheel, \{ passive: false \}\)/.test(fn), 'non-passive so preventDefault works');
  assert.ok(/if \(el\.disabled\) return;/.test(fn), 'a read-only power control is not stepped');
  assert.ok(/el\.tagName === 'SELECT'[\s\S]*?el\.selectedIndex = i;/.test(fn), 'fixed power steps are walked option by option');
});

test('the readout says it can be typed in; the box itself is lib/level-box.js', () => {
  assert.ok(/Scroll to adjust, click to type a value/.test(fn));
  assert.ok(R('renderer/jtcat-popout.html').includes('<script src="../lib/level-box.js"></script>'));
  assert.ok(R('renderer/remote.html').includes('<!-- level-box-js -->') && R('lib/remote-server.js').includes("['level-box-js', 'level-box.js']"));
});

// --- #1203: the typed number and the level kept per band, in the pages and main.js ---
function cut(src, from, to) {
  const a = src.indexOf(from), b = src.indexOf(to, a + 1);
  assert.ok(a >= 0 && b > a, 'slice ' + from);
  return src.slice(a, b);
}
const web = R('renderer/remote.js'), main = R('main.js');
// An element; setting textContent takes an open box off the page, which fires its blur.
function el(o) {
  const e = Object.assign({ h: {}, style: {}, kids: [], _t: '', title: '', ownerDocument: { createElement: () => el({ value: '' }) }, addEventListener(t, f) { this.h[t] = f; }, querySelector() { return this.kids[0] || null; }, appendChild(k) { this.kids.push(k); }, focus() {}, select() {} }, o);
  Object.defineProperty(e, 'textContent', { set(v) { const k = e.kids[0]; e._t = v; e.kids = []; if (k && k.h.blur) k.h.blur(); }, get() { return e._t; } });
  return e;
}
const open = (val) => { val.h.click(); return val.kids[0]; };

test('JTCAT window: a TX power box left open does not send its old number, and is not taken away mid-type', () => {
  const c = { LevelBox, modeSelect: null, jpRfVal: el(), jpRfCaps: { powerDecimals: 0 }, Event: function E(t) { this.t = t; } };
  const seen = [];
  c.ctrl = el({ min: '5', max: '100', step: '1', value: '50', tagName: 'INPUT', disabled: false });
  c.ctrl.dispatchEvent = (e) => { if (e.t === 'input') { seen.push(Number(c.ctrl.value)); c.paint(Number(c.ctrl.value), true); } };
  vm.createContext(c);
  vm.runInContext('var jpRfKnown, JP_WSPR_CAP_WATTS = 1;' + cut(pop, '  function jpRfFormat(', '  function jpRfSend(') + cut(pop, '  function jpWheelAndType(', '  jpWheelAndType(jpRxGain') + '\nthis.paint = jpRfPaintValue; jpWheelAndType(ctrl, jpRfVal);', c);
  c.paint(50, true);
  const box = open(c.jpRfVal);
  c.ctrl.value = '5'; c.paint(5, true); // the power was turned down elsewhere
  assert.strictEqual(c.jpRfVal.kids[0], box, 'the radio is read all the time: the box stays');
  box.h.blur();
  assert.deepStrictEqual(seen, []);
  assert.strictEqual(c.jpRfVal.textContent, '5 W', 'the readout is the radio\'s power now');
  const b2 = open(c.jpRfVal); b2.value = '20'; b2.h.blur();
  const b3 = open(c.jpRfVal); b3.h.keydown({ key: 'Enter', preventDefault() {} });
  assert.deepStrictEqual(seen, [20, 20], 'typed, or Enter: sent');
  const b4 = open(c.jpRfVal); b4.value = '100'; b4.h.blur({ relatedTarget: c.ctrl });
  assert.deepStrictEqual(seen, [20, 20], 'left for the slider: the slider decides');
});

test('ECHOCAT Web: leaving the box sends what was typed; with the slider moved, the slider\'s level only', () => {
  const sent = [], els = {};
  for (const id of ['ft8-rx-gain', 'ft8-tx-gain']) { els[id] = el({ min: '0', max: '100', value: '50' }); els[id].dispatchEvent = () => els[id].h.input(); els[id + '-val'] = el(); }
  const ctx = { LevelBox, document: { getElementById: (id) => els[id] }, localStorage: { getItem: () => null, setItem() {} }, WebSocket: { OPEN: 1 }, ws: { readyState: 1, send: (m) => { const d = JSON.parse(m); sent.push([d.type, Math.round(d.value * 1e4) / 1e4]); } } };
  vm.createContext(ctx);
  vm.runInContext(cut(web, "  var ft8RxGain = document.getElementById('ft8-rx-gain');", '  // Waterfall toggle'), ctx);
  for (const [id, type, at30, at10] of [['ft8-tx-gain', 'jtcat-tx-gain', 0.09, 0.01], ['ft8-rx-gain', 'jtcat-rx-gain', 0.3, 0.1]]) {
    const ctrl = els[id], val = els[id + '-val'];
    sent.length = 0;
    let box = open(val); box.h.blur();
    assert.deepStrictEqual(sent, [], id + ': nothing typed, nothing sent');
    box = open(val); box.value = '30'; box.h.blur();
    assert.deepStrictEqual(sent, [[type, at30]], id + ': typed, then left');
    for (const typed of [null, '100']) {
      // Touch: the box keeps the focus while the slider moves. Mouse: pressing the slider takes it first.
      for (const mouse of [false, true]) {
        sent.length = 0; ctrl.value = '50'; box = open(val); if (typed) box.value = typed;
        if (mouse) box.h.blur({ relatedTarget: ctrl });
        ctrl.value = '10'; ctrl.h.input();
        if (!mouse) box.h.blur();
        assert.deepStrictEqual(sent, [[type, at10]], `${id} mouse ${mouse} ${typed}`);
        assert.strictEqual(val.textContent, '10%');
      }
    }
  }
});

test('both pages drop an open box when a level comes from elsewhere', () => {
  for (const v of ['jpRxGainVal', 'jpTxGainVal']) assert.ok(pop.includes(`LevelBox.setText(${v}, pct + '%')`), v);
  for (const v of ['rgVal', 'tgVal']) assert.ok(web.includes(`LevelBox.setText(${v}, `), v);
});

test('main.js: a guest\'s Drive is in force but never in what a save writes; the window and the phone follow the owner\'s', () => {
  const saves = [], sent = [], timers = [];
  const c = {
    settings: { activeRigId: 'A', jtcatTxGain: 0.04 }, _jtcatDirectTxGainLevel: 0.04, st: 'active', win: null,
    require: () => require('../lib/jtcat-drive-bands'), freqToBand: () => '20m', isRemoteMode: () => false, jtcatAnyTxActive: () => false,
    passEnforcement: { getState: () => c.st, getSessionStatus: () => ({ maxPowerW: 25 }) },
    jtcatPopoutWin: { isDestroyed: () => false, webContents: { send: (ch, v) => sent.push(['window', v]) } },
    remoteServer: { broadcastJtcatTxGainState: (m) => sent.push(['phone', m.value]) },
    setTimeout: (f) => timers.push(f), clearTimeout() {}, saveSettings: (s) => saves.push(s.jtcatTxGain), sendCatLog: (l) => sent.push(l),
  };
  vm.createContext(c);
  vm.runInContext(cut(main, 'const jtcatDrive = require(', '\n}\n') + '\n}\nthis.set = applyJtcatTxGain; this.drive = jtcatDrive;', c);
  c.set(1, 'guest');
  assert.strictEqual(c._jtcatDirectTxGainLevel, 1);
  timers.pop()();
  assert.deepStrictEqual(saves, [0.04]);
  assert.ok(/100% by the Guest Pass guest .*capped at the pass's 25 W/.test(sent.pop()));
  sent.length = 0;
  c.st = 'ended'; c.drive.afterGuest();
  assert.strictEqual(c._jtcatDirectTxGainLevel, 0.04);
  assert.deepStrictEqual(sent, [['window', 0.04], ['phone', 0.04]]);
});

test('wiring: who sent it, the dial, every pass state, the windows, and a machine setting', () => {
  assert.ok(R('lib/remote-server.js').includes("this.emit('jtcat-tx-gain', { value: msg.value, guest: !!ws._passSession });"));
  assert.ok(main.includes("applyJtcatTxGain(value, guest ? 'guest' : 'remote');"));
  assert.ok(/if \(!\(sdrHoldsDial\(\) && hz === listenSdr\.hz\)\) jtcatDrive\.followBand\(hz\);/.test(main));
  assert.ok(/passEnforcement\.on\('state-change', \(state\) => \{[\s\S]{0,300}\n {6}jtcatDrive\.afterGuest\(\);/.test(main), 'on its own line, for every state');
  assert.ok(/'get-settings', \(\) => \(\{ \.\.\.settingsForWindow\(settings\), \.\.\.jtcatDrive\.shown\(\),/.test(main));
  assert.ok(/'jtcatTxGainByBand',/.test(cut(main, "'jtcatRxGainByBand',", "'winlinkTxGain'")));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
