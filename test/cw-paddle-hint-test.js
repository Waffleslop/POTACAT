'use strict';
const { readSrc } = require('./_src');
// The "paddle cannot make CW" log hint names the right radio's menus.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { txrxPttOnlyHint } = require('../lib/cw-paddle-hint');
const { RIG_MODELS } = require('../lib/rig-models');

let passed = 0;
function t(name, fn) { fn(); passed++; console.log('  ok', name); }

const kx = RIG_MODELS['KX2/KX3'];
const ftdx10 = Object.values(RIG_MODELS).find(m => m.brand === 'Yaesu' && m.protocol === 'kenwood');

t('KX2/KX3: no Yaesu menus or ports, names CW KEY1 = HAND and the text box', () => {
  const s = txrxPttOnlyHint(kx);
  assert.ok(!/PC KEYING|FTDX10|FT-710|Standard|Enhanced|BK-IN/.test(s), s);
  assert.ok(/CW KEY1 to HAND/.test(s));
  assert.ok(/CW text box/.test(s));
  assert.ok(/CW Key Port/.test(s));
});

t('Yaesu/Kenwood wording is unchanged', () => {
  const s = txrxPttOnlyHint(ftdx10);
  assert.ok(/PC KEYING \(or USB Keying \(CW\)\) = DTR or RTS/.test(s));
  assert.strictEqual(txrxPttOnlyHint(null), s);
});

t('Kenwood (TS-2000): no second USB port or Yaesu menus, names the CW Key Port and the text box (#1170)', () => {
  const s = txrxPttOnlyHint(RIG_MODELS['TS-2000']);
  assert.ok(!/OTHER USB|USB COM port|Standard COM Port|Enhanced|PC KEYING|FTDX10|FT-710|Yaesu/.test(s), s);
  assert.ok(/Kenwood/.test(s));
  assert.ok(/CW text box/.test(s));
  assert.ok(s.includes('"CW Key Port — optional (DTR/RTS keying)" in Settings > ECHOCAT'), s);
  assert.ok(s.includes('"Enable Remote CW Keyer"'), s);
  assert.ok(s.includes('"CW keying line" in the rig editor (Settings > Radio)'), s);
});

t('the Kenwood hint quotes labels that exist in the settings page', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.ok(html.includes('CW Key Port &mdash; optional (DTR/RTS keying)'));
  assert.ok(html.includes('Enable Remote CW Keyer'));
  assert.ok(html.includes('CW keying line'));
});

t('main.js takes the hint from lib/cw-paddle-hint.js, not inline text', () => {
  const src = readSrc(path.join(__dirname, '..', 'main.js'));
  assert.ok(/txrxPttOnlyHint\(rigModel\)/.test(src));
  assert.ok(!/Paddle keying on this Yaesu\/Kenwood rig would only key PTT/.test(src));
});

console.log(`cw-paddle-hint: ${passed} passed`);
