#!/usr/bin/env node
'use strict';
// MSK144 (#685) puts the radio in its data mode exactly as FT8 does: DATA-U /
// PKTUSB / DIGU, upper sideband, counted as CW/digital for privileges, and
// listed under the DIGI spot filter. Every lib/ list that names FT2 as a
// radio data mode names MSK144 beside it.
// Run: node test/msk144-data-mode-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}
const ROOT = path.join(__dirname, '..');
const src = (f) => readSrc(path.join(ROOT, f)).replace(/\r\n/g, '\n');

t('rig-utils maps MSK144 to the data mode on every CAT path', () => {
  const U = require('../lib/rig-utils');
  assert.deepStrictEqual(U.mapMode('MSK144', 50260000, true), U.mapMode('FT8', 50260000, true));
  assert.deepStrictEqual(U.mapMode('MSK144', 50260000, false), U.mapMode('FT8', 50260000, false));
  assert.strictEqual(U.mapModeRigctld('MSK144', 50260000), 'PKTUSB');
  assert.strictEqual(U.mapModeCiv('MSK144', 50260000), 0x01);
});

t('plain-USB setting off: MSK144 goes to USB like FT8', () => {
  const { plainSsbForDigital } = require('../lib/plain-ssb-for-digital');
  assert.strictEqual(plainSsbForDigital('MSK144', { useDataMode: false }), 'USB');
  assert.strictEqual(plainSsbForDigital('MSK144', { useDataMode: true }), 'MSK144');
});

t('spot filter: DIGI covers MSK144 spots', () => {
  const F = require('../lib/spot-mode-filter');
  assert.strictEqual(F.matches('MSK144', new Set(['DIGI'])), true);
});

t('codec mode tables send MSK144 as the data mode', () => {
  assert.strictEqual(require('../lib/codecs/commander-codec').MODE_TOKENS.MSK144, 'PKTUSB');
  assert.strictEqual(require('../lib/codecs/yaesu-legacy-codec').MODES.MSK144, 0x0A);
  assert.strictEqual(require('../lib/ts2000-cat-server').MODE_TO_KENWOOD.MSK144, '2');
  const flrig = src('lib/codecs/flrig-codec.js');
  assert.ok(/FT2: 'PKTUSB', MSK144: 'PKTUSB'/.test(flrig), 'flrig');
  assert.ok(/'FT2': 'PKTUSB', 'MSK144': 'PKTUSB'/.test(src('lib/codecs/rigctld-codec.js')), 'rigctld');
  assert.ok(/'MSK144': \{ civMode: 0x01, dataMode: true \}/.test(src('lib/codecs/civ-codec.js')), 'CI-V: USB + data');
  const kw = src('lib/codecs/kenwood-codec.js');
  assert.ok(/'MSK144': \{ md: 2, da: 1 \}/.test(kw), 'Kenwood: MD2 + DA1');
  assert.ok(/'MSK144': \{ md: 0xC \}/.test(kw), 'Yaesu: MD0C DATA-U');
  assert.ok(/'FT2', 'MSK144', 'DATA'\]\.includes\(m\)/.test(kw), 'Kenwood _isDataMode');
  assert.ok(/m === 'FT2' \|\| m === 'MSK144'\) \{\n\s+mapped = \{ md: 0xC \}/.test(src('lib/cat.js')), 'legacy cat.js Yaesu remap');
});

t('rig models with their own data-mode codes carry MSK144 next to FT2', () => {
  const { RIG_MODELS } = require('../lib/rig-models');
  let ft2 = 0, msk = 0;
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (o.FT2 && typeof o.FT2 === 'object' && 'md' in o.FT2) {
      ft2++;
      if (o.MSK144) { msk++; assert.deepStrictEqual(o.MSK144, o.FT2); }
    }
    for (const k of Object.keys(o)) walk(o[k]);
  };
  walk(RIG_MODELS);
  assert.ok(ft2 > 0, 'found the model mode tables');
  assert.strictEqual(msk, ft2, 'every model table with FT2 has MSK144 with the same code');
});

t('a microphone-jack rig sends MSK144 as USB; MSK144 counts as data elsewhere', () => {
  assert.ok(/var TO_UPPER = \[[^\]]*'MSK144'/.test(src('lib/rig-audio-jack.js')));
  assert.strictEqual(require('../lib/voice-tx-check').isDataMode('MSK144'), true);
  assert.strictEqual(require('../lib/activation-tune-ask').modeFamily('MSK144'), 'DATA');
  assert.deepStrictEqual(require('../lib/scope-overlay').modeShape('MSK144'), { side: 'upper', kind: 'digital' });
  assert.strictEqual(require('../lib/jtcat-rx-source').isJtcatDialMode('MSK144'), true);
});

console.log(`\nmsk144 data mode: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
