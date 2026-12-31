'use strict';
const assert = require('node:assert/strict');
const { planRetention } = require('../lib/logbook-retention');
const now = Date.UTC(2026, 11, 31, 23, 59, 59);
const at = (hours, kind = 'automatic') => ({ created: now - hours * 3600000, kind, compressedBytes: 10 });
const hours = Array.from({ length: 200 }, (_, i) => at(i));
const plan = (items, opts) => planRetention(items, opts, now);

assert.deepEqual(plan([...hours].reverse()).keep, [
  ...hours.slice(0, 24), ...[24, 48, 72, 96, 120, 144].map(i => at(i)),
]);
assert.equal(plan(hours, { days: 1 }).keep.length, 24);
assert.equal(plan(hours, { days: 30, thin: false }).keep.length, 200);
assert.equal(plan(hours, { days: 1, intervalMinutes: 360 }).keep.length, 4);
assert.deepEqual(plan([at(0), at(0.24), at(0.25)], { intervalMinutes: 15 }).keep, [at(0), at(0.25)]);
assert.deepEqual(plan([at(200), at(300)]).keep, [at(200)]);
assert.deepEqual(plan(hours, { maxBytes: 20 }).keep, hours.slice(0, 2));
assert.deepEqual(plan(hours, { maxBytes: 1 }).keep, hours.slice(0, 1));
const special = [at(1, 'recovery'), at(1.1, 'recovery'), at(168, 'recovery'), at(300, 'manual')];
assert.deepEqual(plan(special, { maxBytes: 1 }).remove, [special[2]]);
for (const opts of [{ days: 0 }, { days: NaN }, { intervalMinutes: -1 }, { thin: 1 }, { maxBytes: 0 }]) {
  assert.throws(() => plan(hours, opts), RangeError);
}
let history = [];
for (let hour = 1; hour <= 21 * 24; hour++) {
  const created = now + hour * 3600000;
  history = planRetention([...history, { ...at(0), created }], {}, created).keep;
}
assert.deepEqual(history.map(v => (history[0].created - v.created) / 3600000),
  [...Array(24).keys(), 24, 48, 72, 96, 120, 144]);
console.log('Logbook retention passed');
