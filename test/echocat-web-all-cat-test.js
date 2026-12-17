// ECHOCAT Web's VFO shows every CAT control the shack's radio takes (Casey
// 2026-12-17, "show everything", the same rule as the desktop VFO window,
// PR #1322). The operator hides single controls on this device; what is
// stored is the hidden list, so a control the radio gains later shows.
// Run: node test/echocat-web-all-cat-test.js
'use strict';
const { readSrc } = require('./_src');

const assert = require('assert');
const path = require('path');
const L = require('../lib/vfo-layout');
const { RIG_MODELS } = require('../lib/rig-models');

const root = path.join(__dirname, '..');
const html = readSrc(path.join(root, 'renderer', 'remote.html'));
const js = readSrc(path.join(root, 'renderer', 'remote.js'));
const css = readSrc(path.join(root, 'renderer', 'remote.css'));
const server = readSrc(path.join(root, 'lib', 'remote-server.js'));

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
}
console.log('ECHOCAT Web: every CAT control on the VFO');

test('the page gets the desktop VFO window\'s CAT list and the gain ladder, inlined by the server', () => {
  assert.ok(html.includes('<!-- vfo-layout-js -->') && html.includes('<!-- rig-gain-steps-js -->'));
  assert.ok(/\['vfo-layout-js',\s*'vfo-layout\.js'\]/.test(server));
  assert.ok(/\['rig-gain-steps-js',\s*'rig-gain-steps\.js'\]/.test(server));
});

test('the Full VFO draws its CAT row from the radio\'s caps, not two fixed buttons', () => {
  assert.ok(/<div class="vf-rig-row vf-cat-row" id="vf-cat-row"><\/div>/.test(html));
  assert.ok(!/id="vf-atu-btn"/.test(html) && !/id="vf-nb-btn"/.test(html), 'the fixed ATU / NB pair is gone');
  assert.ok(/VfoLayout\.catButtons\(VfoLayout\.catShown\(vfCatHide, \[\]\), vfCatCaps, null\)/.test(js));
  assert.ok(/if \(!vfCatCaps\) return;/.test(js), 'nothing before the shack says what its radio takes');
  assert.ok(/\.vf-cat-row \{ flex-wrap: wrap; \}/.test(css), 'a long row wraps on a phone');
});

test('a FLEX-8600 gets NR+ (NRL NRS RNN NRF) and WNB; an IC-7300 never does', () => {
  const flex = RIG_MODELS['FLEX-8400/8600'].caps;
  const shown = L.catButtons(L.catShown([], []), flex, null).map(b => b.action);
  for (const k of ['set-nrl', 'set-nrs', 'set-rnn', 'set-nrf', 'set-wnb', 'set-nb', 'set-nr']) assert.ok(shown.includes(k), k);
  const icom = L.catButtons(L.catShown([], []), RIG_MODELS['IC-7300'].caps, null).map(b => b.action);
  assert.ok(!icom.some(k => ['set-nrl', 'set-nrs', 'set-rnn', 'set-nrf', 'set-wnb'].includes(k)));
});

test('hiding is per device and stored as what is hidden', () => {
  assert.ok(/const VF_CAT_HIDE_KEY = 'echocat-vf-cat-hide';/.test(js));
  assert.ok(/vfCatHide = VfoLayout\.setCatHidden\(vfCatHide, o\.key, !cb\.checked\);/.test(js));
  assert.ok(/localStorage\.setItem\(VF_CAT_HIDE_KEY, JSON\.stringify\(vfCatHide\)\)/.test(js));
  assert.ok(/id="so-vf-cat-pick"/.test(html) && /VfoLayout\.catOffer\(vfCatCaps, null\)/.test(js), 'the picker offers only what the radio takes');
});

test('clicks: NB and ATU keep their own paths; the rest go through the one rig-control dispatcher', () => {
  assert.ok(/if \(b\.momentary\) \{ if \(rcAtuBtn\) rcAtuBtn\.click\(\); return; \}/.test(js), 'ATU stays on/off here, never a tune');
  assert.ok(/if \(b\.action === 'set-nb'\) \{ if \(rcNbBtn\) rcNbBtn\.click\(\); return; \}/.test(js));
  assert.ok(/sendToServer\(\{ type: 'rig-control', data: \{ action: b\.action, value \} \}\);/.test(js));
  assert.ok(/RigGainSteps\.clickValue\(vfCatStep\[g\], steps\)/.test(js), 'Preamp / Att step the radio\'s ladder, as on the desktop');
});

test('state: the shack\'s status lights the buttons (every CAT state is already on the wire)', () => {
  assert.ok(/if \(window\.VfoLayout\) vfCatTakeStatus\(s\);/.test(js));
  const main = readSrc(path.join(root, 'main.js'));
  const i = main.indexOf('function broadcastRemoteRadioStatus()');
  const body = main.slice(i, i + 9000);
  for (const c of L.CAT_CHOICES) assert.ok(new RegExp('\\b' + c.state + ': ').test(body), 'status carries ' + c.state);
});

test('Rig Controls are on unless this device switched them off', () => {
  assert.ok(/if \(typeof widgetState\.rigctl !== 'boolean'\) widgetState\.rigctl = true;/.test(js));
});

test('this test is in the list CI runs', () => {
  assert.ok(readSrc(path.join(root, 'scripts', 'run-tests.js')).includes("'test/echocat-web-all-cat-test.js'"));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
