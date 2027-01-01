#!/usr/bin/env node
'use strict';
// The daily streak and its two reminders (lib/streak.js), against the cases shared with ECHOCAT
// (test/fixtures/streak/streak-cases.json) and against the rule spelled out the slow way.
// Run: node test/streak-test.js
const assert = require('assert');
const Streak = require('../lib/streak');
const cases = require('./fixtures/streak/streak-cases.json');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}
const utc = (ms) => new Date(ms).toISOString();

for (const c of cases.counts) test(`count: ${c.name}`, () => {
  const { current, best, doneToday, lastDay, forgivenDay } = c;
  assert.deepStrictEqual(Streak.count(c.dates, c.today), { current, best, doneToday, lastDay, forgivenDay });
});
for (const c of cases.reminders) test(`reminders: ${c.name}`, () => {
  const r = Streak.reminders(c.day, () => c.offsetMinutes);
  assert.deepStrictEqual([utc(r.start), utc(r.end)], [utc(Date.parse(c.start)), utc(Date.parse(c.end))]);
});

test('every pattern of 15 days counts as the rule says, tried the slow way', () => {
  const N = 15, today = Streak.dayNumber('20270114');
  /** Contact days in on[from..to], or -1 when seven days in a row there hold two missed ones. */
  const run = (on, from, to) => {
    for (let a = from; a <= to; a++) if (!on[a]) for (let b = a + 1; b <= to && b < a + 7; b++) if (!on[b]) return -1;
    return on.slice(from, to + 1).filter(Boolean).length;
  };
  const longest = (on, to) => { let n = 0; for (let from = 0; from <= to; from++) n = Math.max(n, run(on, from, to)); return n; };
  for (let bits = 0; bits < 2 ** N; bits++) {
    const on = Array.from({ length: N }, (_, i) => !!(bits >> i & 1));
    const got = Streak.count(on.flatMap((x, i) => (x ? [Streak.dateOf(today - (N - 1 - i))] : [])), '20270114');
    const end = on[N - 1] ? N - 1 : N - 2; // today is not missed until it is over
    let best = 0;
    for (let to = 0; to < N; to++) if (on[to]) best = Math.max(best, longest(on, to));
    assert.deepStrictEqual([got.current, got.best], [longest(on, end), best], on.map((x) => (x ? 'x' : '.')).join(''));
  }
});
test('the reminders keep to the clock on the days it changes', () => {
  const clock = (zone) => (ms) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(ms).map((x) => [x.type, +x.value]));
    return (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(ms / 60000) * 60000) / 60000;
  };
  const at = (day, zone) => { const r = Streak.reminders(day, clock(zone)); return [utc(r.start).slice(0, 16), utc(r.end).slice(0, 16)]; };
  assert.deepStrictEqual(at('20270328', 'Europe/London'), ['2027-03-28T07:00', '2027-03-28T20:55'], 'forward');
  assert.deepStrictEqual(at('20271031', 'Europe/London'), ['2027-10-31T08:00', '2027-10-31T21:55'], 'back');
  assert.deepStrictEqual(at('20270327', 'Asia/Tokyo'), ['2027-03-27T00:00', '2027-03-27T12:55']);
});
test('on no clock does a reminder come in the quiet hours, outside its day, or the second before the first', () => {
  for (let offset = -720; offset <= 840; offset += 15) {
    const r = Streak.reminders('20270114', () => offset), day = Date.parse('2027-01-14T00:00Z');
    for (const t of [r.start, r.end]) {
      const clock = ((t / 60000 + offset) % 1440 + 1440) % 1440;
      assert.ok(clock >= 480 && clock < 1320, `${offset}: ${clock}`);
      assert.ok(t >= day && t < day + 86400000, `${offset}: outside`);
    }
    assert.ok(r.start < r.end, `${offset}: order`);
  }
});
test('no date for today: no streak and no reminders', () => {
  assert.strictEqual(Streak.count(['20270114'], ''), null);
  assert.strictEqual(Streak.reminders('soon', () => 0), null);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
