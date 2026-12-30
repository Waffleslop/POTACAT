'use strict';
const { readSrc } = require('./_src');
// #1263: on a remote-shack client the sidetone plays only the local keyer's
// edges; the shack's late cw-state echo drives the keying indicator only.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { edgeAction } = require('../lib/cw-sidetone-source');

let passed = 0;
function t(name, fn) { fn(); passed++; console.log('  ok', name); }

t('local radio: a keyer edge plays the sidetone and drives the indicator, as before', () => {
  assert.deepStrictEqual(edgeAction({ sidetoneOn: true }), { sidetone: true, indicator: true });
  assert.deepStrictEqual(edgeAction({ source: 'keyer', sidetoneOn: true }), { sidetone: true, indicator: true });
});

t('remote-shack client: the local keyer edge plays', () => {
  assert.strictEqual(edgeAction({ source: 'keyer', sidetoneOn: true }).sidetone, true);
});

t('remote-shack client: the shack echo does not play, but the indicator follows it', () => {
  const a = edgeAction({ source: 'shack', sidetoneOn: true });
  assert.strictEqual(a.sidetone, false);
  assert.strictEqual(a.indicator, true);
});

t('Local sidetone off: nothing plays, from either source', () => {
  assert.strictEqual(edgeAction({ source: 'keyer', sidetoneOn: false }).sidetone, false);
  assert.strictEqual(edgeAction({ source: 'shack', sidetoneOn: false }).sidetone, false);
  assert.strictEqual(edgeAction({ sidetoneOn: false }).indicator, true);
  assert.strictEqual(edgeAction().sidetone, false);
});

t('held dah sequence: only the local edges reach the sidetone', () => {
  // Local keyer: dah down, dah up. Shack echo of the same element, late.
  const edges = [
    { source: 'keyer', down: true },
    { source: 'shack', down: true },
    { source: 'keyer', down: false },
    { source: 'keyer', down: true },
    { source: 'shack', down: false },   // late echo key-up: must not cut the next element
    { source: 'keyer', down: false },
  ];
  const played = edges.filter(e => edgeAction({ source: e.source, sidetoneOn: true }).sidetone).map(e => e.down);
  assert.deepStrictEqual(played, [true, false, true, false]);
});

t('wiring: main.js tags the cw-state echo as shack, the keyer edges stay untagged; app.js asks the module', () => {
  const root = path.join(__dirname, '..');
  const main = readSrc(path.join(root, 'main.js'));
  const app = fs.readFileSync(path.join(root, 'renderer', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
  assert.ok(/case 'cw-state':[\s\S]{0,300}send\('cw-key', \{ down: !!msg\.keying, source: 'shack' \}\)/.test(main),
    'cw-state echo must reach the main window tagged source: shack');
  assert.ok(!/send\('cw-key', \{ down, source/.test(main), 'local keyer edges stay untagged');
  assert.ok(/CwSidetoneSource\.edgeAction\(/.test(app), 'app.js onCwKey uses CwSidetoneSource.edgeAction');
  assert.ok(/<script src="\.\.\/lib\/cw-sidetone-source\.js"><\/script>/.test(html), 'index.html loads the module');
});

console.log(`cw-sidetone-source: ${passed} passed`);
