'use strict';
const { readSrc } = require('./_src');
const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const vm = require('node:vm');
const indices = require('../lib/geomagnetic-indices');

test('K and A thresholds match Conditions, including zero and missing data', () => {
  for (const [kIndex, aIndex, tone] of [[0, 0, 'good'], [2, 7, 'good'], [3, 8, 'warn'], [4, 20, 'warn'], [5, 21, 'bad']]) {
    const { k, a } = indices.describe({ kIndex, aIndex });
    assert.deepEqual([k.value, a.value, k.tone, a.tone], [kIndex, aIndex, tone, tone]);
  }
  assert.equal(indices.describe({ kIndex: 5 }).k.label, 'minor storm');
  assert.equal(indices.describe({ aIndex: 51 }).a.label, 'major storm');
  assert.deepEqual(indices.describe({ kIndex: null }).k, { value: '—', tone: '', label: 'unavailable' });
});

function header(cache) {
  const button = {
    addEventListener(name, fn) { this[name] = fn; },
    setAttribute(name, value) { this[name] = value; },
  };
  const k = {}, a = {};
  const elements = { 'header-conditions': button, 'header-k': k, 'header-a': a };
  let update, opened = 0;
  const api = {
    getSolar: () => cache,
    onSolarData: fn => { update = fn; },
    conditionsPopoutOpen: () => { opened++; },
  };
  vm.runInNewContext(readSrc(path.join(__dirname, '../renderer/header-conditions.js')), {
    window: { api, GeomagneticIndices: indices },
    document: { getElementById: id => elements[id] },
  });
  return { k, a, button, update, opened: () => opened };
}

test('the cached reading updates live and the button opens Conditions', async () => {
  const h = header(Promise.resolve({ kIndex: 0, aIndex: 5 }));
  await Promise.resolve();
  assert.equal(h.k.textContent, 0);
  assert.equal(h.a.textContent, 5);
  h.update({ kIndex: 4, aIndex: 25, updated: '12:00 UTC' });
  assert.equal(h.k.className, 'warn');
  assert.equal(h.a.className, 'bad');
  assert.match(h.button.title, /12:00 UTC/);
  assert.match(h.button['aria-label'], /K-index 4.*A-index 25/);
  h.button.click();
  assert.equal(h.opened(), 1);
});

test('a late cache response cannot replace a newer broadcast', async () => {
  const h = header(Promise.resolve({ kIndex: 2, aIndex: 8 }));
  h.update({ kIndex: 6 });
  await Promise.resolve();
  assert.equal(h.k.textContent, 6);
  assert.equal(h.a.textContent, '—');
});

test('no cached data leaves a usable button and the next update works', async () => {
  const h = header(Promise.reject(new Error('not ready')));
  await Promise.resolve();
  assert.equal(h.k.textContent, '—');
  h.update({ aIndex: 0 });
  assert.equal(h.a.textContent, 0);
});
