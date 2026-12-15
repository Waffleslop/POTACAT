'use strict';
// #685 MSK144 pings on screen: live pings and the period's batch fold into one
// list per period, never doubled; late pings join their own period; the words
// around the list.
const assert = require('assert');
const P = require('../lib/msk144-pings');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failures.push(name); console.log('  FAIL ' + name + '\n       ' + e.message); }
}

const T0 = 1800000000000; // a period start
const ping = (text, tPing, extra) => Object.assign({ text, tPing, db: 3, dt: 0, df: 1512, frames: 2, averaged: false, sh: false, late: false }, extra || {});

test('a live ping makes its period and is new once', () => {
  const s = P.create();
  const a = P.addPing(s, { periodStartMs: T0, slot: 'even', trSec: 15, ping: ping('CQ K1ABC FN42', 3.2) }, T0 + 3300);
  assert.strictEqual(a.added.length, 1);
  assert.strictEqual(a.period.periodStartMs, T0);
  assert.strictEqual(a.ping.mode, 'MSK144');
  assert.strictEqual(a.ping.slot, 'even', 'the slot rides on the ping, so a click answers in the right half');
  assert.strictEqual(a.ping._arrivedAt, T0 + 3300);
  const b = P.addPing(s, { periodStartMs: T0, slot: 'even', trSec: 15, ping: ping('CQ K1ABC FN42', 3.2) }, T0 + 3400);
  assert.strictEqual(b.added.length, 0, 'the same ping twice is one row');
  assert.strictEqual(P.countIn(s, T0), 1);
});

test('the same text at another ping time is another ping', () => {
  const s = P.create();
  P.addPing(s, { periodStartMs: T0, ping: ping('CQ K1ABC FN42', 3.2) });
  P.addPing(s, { periodStartMs: T0, ping: ping('CQ K1ABC FN42', 9.75) });
  assert.strictEqual(P.countIn(s, T0), 2);
  assert.strictEqual(P.pingKey(T0, { text: 'X', tPing: 9.75 }), T0 + '|X|9.8', 'one decimal in the key');
});

test('the batch updates live pings in place and adds only the missed ones', () => {
  const s = P.create();
  const live = P.addPing(s, { periodStartMs: T0, slot: 'odd', ping: ping('W9XYZ K1ABC R-03', 1.1) }, T0 + 1200).ping;
  const r = P.applyBatch(s, { periodStartMs: T0, slot: 'odd', trSec: 15, results: [
    ping('W9XYZ K1ABC R-03', 1.1, { entity: 'United States', newCall: true }),
    ping('CQ W9XYZ EN52', 7.4, { frames: 5, averaged: true }),
  ] }, T0 + 14200);
  assert.strictEqual(r.added.length, 1, 'only the ping the live channel missed is new');
  assert.strictEqual(r.added[0].text, 'CQ W9XYZ EN52');
  assert.strictEqual(P.countIn(s, T0), 2);
  assert.strictEqual(live.entity, 'United States', 'the live row object took the enrichment');
  assert.strictEqual(live.newCall, true);
  assert.strictEqual(live._arrivedAt, T0 + 1200, 'when it first arrived is kept (for the highlight)');
  assert.ok(r.period.batched);
});

test('a ping shown live but missing from the batch stays', () => {
  const s = P.create();
  P.addPing(s, { periodStartMs: T0, ping: ping('CQ K1ABC FN42', 2.0) });
  P.applyBatch(s, { periodStartMs: T0, results: [] });
  assert.strictEqual(P.countIn(s, T0), 1);
});

test('pings are in ping-time order whatever order they arrive in', () => {
  const s = P.create();
  P.applyBatch(s, { periodStartMs: T0, results: [ping('B', 8.0), ping('A', 1.0)] });
  P.addPing(s, { periodStartMs: T0, ping: ping('C', 4.5, { late: true }) });
  assert.deepStrictEqual(P.periodOf(s, T0).pings.map(p => p.text), ['A', 'C', 'B']);
});

test('a late ping joins its own period, not the newest one', () => {
  const s = P.create();
  P.applyBatch(s, { periodStartMs: T0, results: [ping('A', 1.0)] });
  P.addPing(s, { periodStartMs: T0 + 15000, ping: ping('B', 2.0) });
  const late = P.addPing(s, { periodStartMs: T0, ping: ping('C', 14.6, { late: true }) });
  assert.strictEqual(late.period.periodStartMs, T0);
  assert.ok(!P.isNewest(s, T0) && P.isNewest(s, T0 + 15000));
  assert.strictEqual(P.countIn(s, T0), 2);
});

test('no periodStartMs: the clock floored to the T/R period', () => {
  const s = P.create();
  const r = P.addPing(s, { trSec: 30, ping: ping('A', 1.0) }, T0 + 31000);
  assert.strictEqual(r.period.periodStartMs, Math.floor((T0 + 31000) / 30000) * 30000);
});

test('old periods are dropped past the cap; clear empties', () => {
  const s = P.create({ maxPeriods: 3 });
  for (let i = 0; i < 5; i++) P.addPing(s, { periodStartMs: T0 + i * 15000, ping: ping('A', 1.0) });
  assert.strictEqual(s.periods.length, 3);
  assert.strictEqual(P.periodOf(s, T0), null);
  assert.strictEqual(P.newest(s).periodStartMs, T0 + 4 * 15000);
  P.clear(s);
  assert.strictEqual(s.periods.length, 0);
  assert.strictEqual(P.newest(s), null);
});

test('nothing to fold is nothing', () => {
  const s = P.create();
  assert.deepStrictEqual(P.addPing(s, null).added, []);
  assert.deepStrictEqual(P.addPing(s, { periodStartMs: T0 }).added, []);
  assert.deepStrictEqual(P.applyBatch(s, null).added, []);
});

test('the words: status, count, band, UTC', () => {
  assert.strictEqual(P.statusText({ band: '6m', trSec: 15 }), 'Listening for pings, 6 m, 15 s');
  assert.strictEqual(P.statusText({ band: '70cm', trSec: 30, transmitting: true }), 'Transmitting, 70 cm, 30 s');
  assert.strictEqual(P.statusText({ band: '2m', trSec: 30, stopped: true }), 'Stopped, 2 m, 30 s');
  assert.strictEqual(P.statusText({}), 'Listening for pings');
  assert.strictEqual(P.countText(0), 'No pings yet this cycle');
  assert.strictEqual(P.countText(1), '1 ping this cycle');
  assert.strictEqual(P.countText(3), '3 pings this cycle');
  assert.strictEqual(P.bandLabel('4m'), '4 m');
  assert.strictEqual(P.bandLabel(''), '');
  assert.strictEqual(P.utcLabel(Date.UTC(2026, 11, 15, 12, 30, 45)), '12:30:45');
});

test('no emoji in anything the module says', () => {
  const src = require('fs').readFileSync(require.resolve('../lib/msk144-pings'), 'utf8');
  assert.ok(!/[\u{1F300}-\u{1FAFF}☀-➿]/u.test(src));
});

console.log(`\nmsk144-pings: ${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
