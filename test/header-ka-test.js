'use strict';
const { readSrc } = require('./_src');
// K and A beside the UTC clock (lib/header-ka.js): an option that starts off.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const KA = require('../lib/header-ka');
const rd = (...p) => readSrc(path.join(__dirname, '..', ...p));

function page(getSolar) {
  const els = {};
  const el = (id) => els[id] || (els[id] = {
    on: {}, attrs: {}, classes: new Set(['hidden']),
    addEventListener(n, f) { this.on[n] = f; }, setAttribute(n, v) { this.attrs[n] = v; },
    classList: { toggle(c, on) { if (on) els[id].classes.add(c); else els[id].classes.delete(c); } },
  });
  const p = { els, opened: 0 };
  p.ka = KA.mount({ getElementById: el }, { getSolar, onSolarData: (f) => { p.live = f; }, conditionsPopoutOpen: () => { p.opened++; } });
  return p;
}

test('limits: quiet, unsettled, disturbed; zero is a reading, a missing one is a dash', () => {
  assert.deepStrictEqual([0, 2, 3, 4, 5, 9].map(KA.kTone), ['good', 'good', 'warn', 'warn', 'bad', 'bad']);
  assert.deepStrictEqual([0, 7, 8, 20, 21].map(KA.aTone), ['good', 'good', 'warn', 'warn', 'bad']);
  assert.strictEqual(KA.view({ kIndex: 0, aIndex: 0 }).k.text, '0');
  for (const v of [null, undefined, '', NaN]) assert.deepStrictEqual([KA.view({ kIndex: v }).k.text, KA.kTone(v)], ['\u2013', '']);
  assert.match(KA.view({ kIndex: 5, aIndex: 30, updated: '1200 UTC' }).title, /^K-index 5 \(disturbed\), A-index 30 \(disturbed\)\. Updated 1200 UTC\. Click for Conditions\.$/);
});

test('the reading main holds is shown, live ones follow, a click opens Conditions', async () => {
  const p = page(() => Promise.resolve({ kIndex: 2, aIndex: 9 }));
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual([p.els['header-k'].textContent, p.els['header-a'].className], ['2', 'warn']);
  p.live({ kIndex: 6, aIndex: 40 });
  assert.deepStrictEqual([p.els['header-k'].textContent, p.els['header-k'].className], ['6', 'bad']);
  p.els['header-ka'].on.click();
  assert.strictEqual(p.opened, 1);
});

test('a held reading that arrives late does not replace a live one; a failed read breaks nothing', async () => {
  const p = page(() => Promise.resolve({ kIndex: 1 }));
  p.live({ kIndex: 7 });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(p.els['header-k'].textContent, '7');
  const q = page(() => Promise.reject(new Error('not ready')));
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(q.els['header-k'].textContent, '\u2013');
});

test('off until the operator switches it on, on every start and in Settings', () => {
  const p = page(() => null);
  assert.ok(p.els['header-ka'].classes.has('hidden') || !p.els['header-ka'].classes.size);
  p.ka.show(true); assert.ok(!p.els['header-ka'].classes.has('hidden'));
  p.ka.show(false); assert.ok(p.els['header-ka'].classes.has('hidden'));
  const html = rd('renderer', 'index.html'), app = rd('renderer', 'app.js');
  assert.match(html, /<button type="button" id="header-ka" class="header-ka hidden">/);
  assert.match(html, /<input type="checkbox" id="set-show-header-ka"> K and A indices in the top bar/);
  assert.match(app, /headerKA\.show\(settings\.showHeaderKA === true\)/);
  assert.match(app, /'set-show-header-ka'\)\.checked = s\.showHeaderKA === true/);
  assert.match(app, /showQsosToday: showQsosTodayVal, showHeaderKA,/);
});

test('the Conditions window uses the same limits', () => {
  assert.match(rd('renderer', 'conditions-popout.js'), /HeaderKA\.kTone\(p\.kIndex\)[\s\S]*HeaderKA\.aTone\(p\.aIndex\)/);
  const html = rd('renderer', 'conditions-popout.html');
  assert.ok(html.indexOf('../lib/header-ka.js') < html.indexOf('src="conditions-popout.js"'));
});
