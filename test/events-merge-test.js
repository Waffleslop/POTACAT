// The event list = the potacat.com feed + built-in events the feed does not
// carry (lib/events-merge.js). Casey 2026-12-14: "12 days doesn't show in
// More > Contests" -- the feed replaced the built-in list and held no 12 Days
// entry, so the board shipped in the build and showed nowhere.
// Run: node test/events-merge-test.js
const path = require('path');
const { mergeEvents } = require('../lib/events-merge');
const { loadBuiltinEvents } = require('../scripts/validate-events');
const EventRegistry = require('../lib/event-registry');
const { readSrc } = require('./_src');

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { passed++; console.log(`  ok   ${label}`); }
  else { failed++; console.error(`  FAIL ${label}`); }
}

const builtin = loadBuiltinEvents().events;
const twelve = builtin.find((e) => e.id === '12days-2026');
// The live feed as it was on 2026-12-14: four events, no 12 Days.
const feedIds = ['route66-2026', 'america250-2026', '13colonies-2026', 'wrtc-2026'];
const feed = feedIds.map((id) => Object.assign({}, builtin.find((e) => e.id === id) || { id }, { fromFeed: true }));
const DEC20 = Date.parse('2026-12-20T12:00:00Z');

console.log('The feed of 2026-12-14 plus the built-in list:');
{
  const list = mergeEvents(feed, builtin, { now: DEC20 });
  const ev = list.find((e) => e.id === '12days-2026');
  check(!!ev, '12 Days, missing from the feed, is in the list');
  check(feedIds.every((id) => list.some((e) => e.id === id && e.fromFeed)), 'every feed event is kept, as the feed has it');
  check(list.filter((e) => e.id === '12days-2026').length === 1, 'no duplicates');
  const row = EventRegistry.synthesizeContestEntry(ev, []);
  check(row && row.name === '12 Days of Christmas' && row.start === '2026-12-14T00:00:00.000Z', 'it makes a More > Contests row from 0000Z Dec 14');
}

console.log('The feed stays in charge:');
{
  const corrected = Object.assign({}, twelve, { name: 'Corrected name' });
  const list = mergeEvents([corrected], builtin, { now: DEC20 });
  check(list.filter((e) => e.id === '12days-2026').length === 1 && list.find((e) => e.id === '12days-2026').name === 'Corrected name', 'a feed copy of a built-in wins');
  const gone = mergeEvents(feed, builtin, { now: DEC20, withdrawn: ['12days-2026'] });
  check(!gone.some((e) => e.id === '12days-2026'), 'a built-in the feed lists under withdrawn stays out');
}

console.log('Ended built-ins do not come back:');
{
  const list = mergeEvents([], builtin, { now: Date.parse('2026-12-27T00:00:00Z') });
  check(!list.some((e) => e.id === '12days-2026'), '12 Days is not added after 2359Z Dec 25');
  const ended = builtin.filter((e) => Array.isArray(e.schedule) && e.schedule.length && e.schedule.every((s) => Date.parse(s.end) < DEC20));
  check(ended.length > 0 && ended.every((e) => !mergeEvents([], builtin, { now: DEC20 }).some((x) => x.id === e.id)), 'past built-ins (summer events) stay out when the feed drops them');
}

console.log('No feed at all:');
{
  const list = mergeEvents(null, builtin, { now: DEC20 });
  check(list.length === builtin.length, 'the built-in list as it is');
}

console.log('main.js runs on the merged list:');
{
  const src = readSrc(path.join(__dirname, '..', 'main.js'));
  check(/activeEvents = mergeEvents\(_eventsFeedRaw, BUILTIN_EVENTS\.events/.test(src), 'the cache load and the fetch both merge');
  check(!/activeEvents = data\.events;/.test(src) && !/activeEvents = cachedEvents\.events;/.test(src), 'nothing assigns the bare feed any more');
  check(!/saveEventsCache\(\{ events: activeEvents/.test(src), 'the cache keeps the feed\'s own list, not the merged one');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
