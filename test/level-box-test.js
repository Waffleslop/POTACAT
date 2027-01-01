#!/usr/bin/env node
'use strict';
// The box to type a level in (lib/level-box.js, #1203): ECHOCAT Web's FT8
// sliders and the JTCAT window's. What is sent when the box is left is the
// point: a number nobody typed must never go out as the new Drive.
const assert = require('assert');
const LevelBox = require('../lib/level-box');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}
global.Event = global.Event || function Event(type) { this.type = type; };

// An element as far as the box needs one. Setting textContent takes its child
// off the page, and, as in a browser, that fires the child's blur.
function el(o) {
  const e = { h: {}, style: {}, kids: [], _t: '', ownerDocument: { createElement: () => el({ value: '' }) },
    addEventListener(t, f) { (this.h[t] = this.h[t] || []).push(f); },
    on(t, ev) { for (const f of this.h[t] || []) f(ev || {}); },
    querySelector() { return this.kids[0] || null; }, appendChild(k) { this.kids.push(k); }, focus() {}, select() {} };
  Object.defineProperty(e, 'textContent', { get() { return e._t; }, set(v) { const k = e.kids[0]; e._t = v; e.kids = []; if (k) k.on('blur'); } });
  return Object.assign(e, o);
}
// A slider and its readout as ECHOCAT Web wires them: moving the slider sends and paints.
function page(value) {
  const sent = [], val = el();
  const slider = el({ min: '0', max: '100', step: '', value: String(value), tagName: 'INPUT' });
  slider.dispatchEvent = (e) => { assert.strictEqual(e.type, 'input'); sent.push(Number(slider.value)); LevelBox.setText(val, slider.value + '%'); };
  val._t = value + '%';
  LevelBox.tapToType(slider, val);
  const key = (box, k) => box.on('keydown', { key: k, preventDefault() {}, stopPropagation() { box.kept = true; } });
  return { sent, val, slider, key, open: () => { val.on('click'); return val.kids[0]; } };
}

test('leaving the box sends the number that was typed, once', () => {
  const p = page(50), box = p.open();
  box.value = '37';
  box.on('blur');
  assert.deepStrictEqual(p.sent, [37]);
  assert.strictEqual(p.val.textContent, '37%');
  box.on('blur'); p.key(box, 'Enter');
  assert.deepStrictEqual(p.sent, [37], 'the box is done');
});

test('leaving the box with nothing typed sends nothing and puts the readout back', () => {
  const p = page(50);
  p.open().on('blur');
  const b = p.open(); b.value = ''; b.on('blur');
  const c = p.open(); c.value = 'abc'; c.on('blur');
  assert.deepStrictEqual(p.sent, []);
  assert.strictEqual(p.val.textContent, '50%');
});

test('left untouched after the level was turned down elsewhere: the old number is not sent', () => {
  const p = page(100), box = p.open();
  p.slider.value = '5'; // the level arrived, the readout not yet
  box.on('blur');
  assert.deepStrictEqual(p.sent, []);
  assert.strictEqual(p.slider.value, '5');
});

test('left for the slider: the slider decides, not the half-typed number', () => {
  const p = page(50), box = p.open();
  box.value = '100';
  box.on('blur', { relatedTarget: p.slider });
  assert.deepStrictEqual(p.sent, []);
  p.slider.value = '10'; p.slider.dispatchEvent(new Event('input'));
  assert.deepStrictEqual(p.sent, [10]);
});

test('touch: the box keeps the focus while the slider moves, and then sends nothing', () => {
  for (const typed of [null, '100']) {
    const p = page(50), box = p.open();
    if (typed) box.value = typed;
    p.slider.value = '10'; p.slider.dispatchEvent(new Event('input'));
    box.on('blur');
    assert.deepStrictEqual(p.sent, [10], String(typed));
    assert.strictEqual(p.val.textContent, '10%');
  }
});

test('a level from elsewhere drops the open box: its blur sends nothing back', () => {
  const p = page(100), box = p.open();
  box.value = '9';
  LevelBox.setText(p.val, '20%');
  box.on('blur'); p.key(box, 'Enter');
  assert.deepStrictEqual(p.sent, []);
  assert.strictEqual(p.val.textContent, '20%');
});

test('Enter sends, Escape does not, and a number stays inside the slider\'s limits', () => {
  const p = page(50);
  for (const [v, k] of [['37', 'Enter'], ['250', 'Enter'], ['-5', 'Enter'], ['80', 'Escape']]) { const b = p.open(); b.value = v; p.key(b, k); assert.ok(b.kept, 'not a shortcut of the page'); }
  assert.deepStrictEqual(p.sent, [37, 100, 0]);
  assert.strictEqual(p.val.textContent, '0%');
});

test('a click in the open box opens no second one; a disabled slider opens none', () => {
  const p = page(50), box = p.open();
  assert.strictEqual(p.open(), box);
  const q = page(50); q.slider.disabled = true;
  assert.strictEqual(q.open(), undefined);
});

console.log(`\nLevel box: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
