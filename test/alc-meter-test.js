'use strict';

const assert = require('node:assert/strict');
const { draw } = require('../lib/alc-meter');

const bar = { style: {} };
const readout = { textContent: '—' };
draw(bar, readout, undefined);
assert.equal(readout.textContent, '—');
assert.equal(bar.style.width, undefined);

for (const [value, width, text, color] of [
  [51, '20%', '20%', '#4ecca3'],
  [153, '60%', '60%', '#ffd740'],
  [204, '80%', '80%', '#f0a500'],
  [300, '100%', '100%', '#e94560'],
  [0, '0%', '0%', '#666'],
]) {
  assert.equal(draw(bar, readout, value), color);
  assert.equal(bar.style.width, width);
  assert.equal(bar.style.background, color);
  assert.equal(readout.textContent, text);
}

console.log('ALC meter renders CAT samples, including a return to zero');
