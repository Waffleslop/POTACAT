'use strict';
const { readSrc } = require('./_src');
// #1273: a spot picked on ECHOCAT moves the desktop table's outline to it,
// only when exactly one live spot matches its frequency and mode.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const P = require('../lib/remote-tune-pick');

const read = (f) => readSrc(path.join(__dirname, '..', f));

const K1GTX = { callsign: 'K1GTX', frequency: '14285.0', mode: 'SSB' };
const KC0FSH = { callsign: 'KC0FSH', frequency: '7032.0', mode: 'CW' };
const ft8 = (c) => ({ callsign: c, frequency: '14074.0', mode: 'FT8' });

test('the one spot at that frequency and mode is picked', () => {
  assert.strictEqual(P.pickSpot([K1GTX, KC0FSH], '7032.0', 'CW'), KC0FSH);
  assert.strictEqual(P.pickSpot([K1GTX, KC0FSH], '7032.3', 'cw'), KC0FSH, 'within 0.5 kHz, any case');
});

test('nothing is pinned when the pick is not certain', () => {
  assert.strictEqual(P.pickSpot([ft8('A1A'), ft8('B2B')], '14074', 'FT8'), null, 'two spots share the dial');
  assert.strictEqual(P.pickSpot([KC0FSH], '7032.0', 'SSB'), null, 'another mode');
  assert.strictEqual(P.pickSpot([KC0FSH], '7033.0', 'CW'), null, 'another frequency');
  assert.strictEqual(P.pickSpot([KC0FSH], '7032.0', ''), null, 'a typed frequency has no mode');
  assert.strictEqual(P.pickSpot([KC0FSH], 'x', 'CW'), null);
  assert.strictEqual(P.pickSpot(null, '7032.0', 'CW'), null);
});

test('spots past Max Spot Age do not count', () => {
  const old = { callsign: 'OLD1', frequency: '7032.0', mode: 'CW', old: true };
  assert.strictEqual(P.pickSpot([old, KC0FSH], '7032.0', 'CW', (s) => !s.old), KC0FSH);
  assert.strictEqual(P.pickSpot([old], '7032.0', 'CW', (s) => !s.old), null);
});

test('main sends a spot pick to the main window, not a refused tune or a typed frequency', () => {
  const main = read('main.js');
  assert.ok(/if \(_tuned && _tuned\.refused\) \{[\s\S]{0,200}\} else if \(mode && win && !win\.isDestroyed\(\)\) \{[\s\S]{0,300}win\.webContents\.send\('remote-tuned-spot', \{ frequency: freqKhz, mode \}\);/.test(main));
});

test('the main window pins the picked spot through the shared rule', () => {
  assert.ok(/onRemoteTunedSpot: \(cb\) => ipcRenderer\.on\('remote-tuned-spot'/.test(read('preload.js')));
  assert.ok(read('renderer/index.html').includes('<script src="../lib/remote-tune-pick.js"></script>'));
  const app = read('renderer/app.js');
  assert.ok(/window\.api\.onRemoteTunedSpot\(\(payload\) => \{[\s\S]{0,400}RemoteTunePick\.pickSpot\(allSpots, payload\.frequency, payload\.mode,[\s\S]{0,120}SpotAge\.spotWithinAge[\s\S]{0,200}lastTunedSpot = match;/.test(app));
});
