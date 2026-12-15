'use strict';
// Casey 2026-12-10, "hide ptt in cw": the VFO window's PTT button hides while
// the radio is in CW (Large and Small VFO), a held PTT is let go when the mode
// becomes CW, and a press arriving in CW (a Logger CAT key-down, Space or a
// Bluetooth button on ECHOCAT Web) keys nothing. The rule is
// lib/vfo-ptt-row.js isCwMode; these are source checks on the glue.
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');

let passed = 0;
function t(name, fn) { fn(); passed++; console.log('  ok', name); }
const read = (p) => readSrc(path.join(__dirname, '..', p));
const html = read('renderer/vfo-popout.html');
const remote = read('renderer/remote.js');

function fnBody(src, header) {
  const i = src.indexOf(header);
  assert.ok(i >= 0, 'missing: ' + header);
  const j = src.indexOf('\n}\n', i);
  return src.slice(i, j);
}

t('the VFO window loads the shared rule', () => {
  assert.ok(html.includes('<script src="../lib/vfo-ptt-row.js"></script>'));
});

t('every mode change reaches the CW rule (updateDisplay calls applyPttCwRule)', () => {
  assert.ok(fnBody(html, 'function updateDisplay() {').includes('applyPttCwRule();'));
});

t('a held PTT is released before the button hides', () => {
  const body = fnBody(html, 'function applyPttCwRule() {');
  assert.ok(body.includes('VfoPttRow.isCwMode(currentMode)'));
  const stop = body.indexOf('if (hide && pttDown) pttStop();');
  const relayout = body.indexOf('applyWidgets();');
  assert.ok(stop > 0 && relayout > stop, 'pttStop runs before the button is hidden');
  assert.ok(body.includes('fitMini()'), 'the Small VFO line refits');
});

t('the button hides in Large and Small VFO alike', () => {
  // By id, so it outranks .mini-strip .ptt-btn { display: flex !important }.
  assert.ok(html.includes('#ptt-btn.cw-hidden { display: none !important; }'));
  const body = fnBody(html, 'function applyWidgets() {');
  assert.ok(body.includes("pttBtnEl.classList.toggle('cw-hidden', _pttCwHidden);"));
  assert.ok(body.includes('const pttShown = !!vfoWidgets.ptt && !_pttCwHidden;'));
  assert.ok(body.includes("document.getElementById('eq-btn').style.display = pttShown ? '' : 'none';"));
});

t('the CW rule waits until the PTT state exists (no temporal-dead-zone error)', () => {
  assert.ok(html.includes('var _pttCwHidden = false;'));
  assert.ok(html.includes('if (!_pttUiReady) return;'));
  const ready = html.indexOf('_pttUiReady = true;');
  assert.ok(ready > html.indexOf('let pttDown = false;'));
});

t('a press in CW keys nothing (pttStart returns before pttDown)', () => {
  const body = fnBody(html, 'async function pttStart() {');
  const cw = body.indexOf('VfoPttRow.isCwMode(currentMode)');
  const down = body.indexOf('pttDown = true;');
  assert.ok(cw > 0 && down > cw);
});

t('a Logger CAT key-down in CW is refused back to main', () => {
  const i = html.indexOf('window.api.onExternalPtt((d) => {');
  const block = html.slice(i, html.indexOf('pttStart();', i));
  assert.ok(block.includes('if (externalPttRefusedInCw()) return;'));
  const fn = fnBody(html, 'function externalPttRefusedInCw() {');
  assert.ok(fn.includes('VfoPttRow.isCwMode(currentMode)'));
  assert.ok(fn.includes("window.api.externalPttRefused('the radio is in '"));
});

t('ECHOCAT Web: a press in CW keys nothing and a held PTT is let go on CW', () => {
  const start = remote.slice(remote.indexOf('function pttStart() {'), remote.indexOf('function pttStop() {'));
  const cw = start.indexOf('VfoPttRow.isCwMode(currentMode)');
  assert.ok(cw > 0 && start.indexOf('pttDown = true;') > cw);
  assert.ok(remote.includes('if (pttDown && VfoPttRow.isCwMode(s.mode)) {'));
});

t('CW keying paths are not routed through PTT', () => {
  // The paddle, CW macros and KEY/TUNE never call pttStart in the VFO window.
  const calls = html.split('pttStart()').length - 1;
  assert.strictEqual(calls, 3, 'pttStart() is called only by its definition, the button and Logger CAT');
});

console.log(`vfo-ptt-cw: ${passed} passed`);
