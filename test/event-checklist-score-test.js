// #1298: the 12 Days of Christmas board. Bonus stations count apart from the
// 12, and award tiers (Certificate, Clean Sweep, Clean Sweep Plus) come from
// the definition. Also checks the BUILTIN definition against the organiser's
// list, the log matcher, the validator's new rules, and that events without
// the new fields score as before.
// Run: node test/event-checklist-score-test.js
const S = require('../lib/event-checklist-score');
const { matchChecklistItem, matchEventQsoForStamp, retroStampMatches } = require('../lib/event-progress');
const { validateEventsCatalog, loadBuiltinEvents } = require('../scripts/validate-events');

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { passed++; console.log(`  ok   ${label}`); }
  else { failed++; console.error(`  FAIL ${label}`); }
}

const builtin = loadBuiltinEvents();
const ev = builtin.events.find((e) => e.id === '12days-2026');
const MAIN = ['W2P', 'W2T', 'W2F', 'W2C', 'W2R', 'W2G', 'W2S', 'W2M', 'W2L', 'K2L', 'K2P', 'W2D'];
const BONUS = ['VA2XMS', 'GB12XMAS'];
const worked = (calls) => Object.fromEntries(calls.map((c) => [c, { call: c, band: '20m', mode: 'SSB', date: '2026-12-14' }]));

console.log('The definition matches the organiser\'s list (K2RYD QRZ page, 2026-12-14):');
check(!!ev, '12days-2026 is in BUILTIN_EVENTS');
check(JSON.stringify(ev.tracking.items.filter((i) => !i.bonus).map((i) => i.id)) === JSON.stringify(MAIN), 'the 12 stations, in verse order');
check(JSON.stringify(ev.tracking.items.filter((i) => i.bonus).map((i) => i.id)) === JSON.stringify(BONUS), 'the 2 bonus stations');
check(ev.callsignPatterns.length === 14 && ev.callsignPatterns.every((p) => !p.includes('*')), '14 exact patterns, no wildcard');
check(ev.schedule.length === 1 && ev.schedule[0].start === '2026-12-14T00:00:00Z' && ev.schedule[0].end === '2026-12-25T23:59:59Z', '0000Z Dec 14 to 2359Z Dec 25');
check(validateEventsCatalog(builtin).length === 0, 'BUILTIN_EVENTS still validates');

console.log('Scoring:');
{
  const s = S.score(ev, {});
  check(s.worked === 0 && s.total === 12 && s.bonusWorked === 0 && s.bonusTotal === 2, 'nothing worked: 0/12, bonus 0/2');
  check(!s.best && s.next && s.next.label === 'Certificate', 'next tier is the certificate');
  check(S.countText(s) === '0/12', 'count text 0/12');
}
{
  const s = S.score(ev, worked(['GB12XMAS']));
  check(s.worked === 0 && s.bonusWorked === 1, 'a bonus station alone is not one of the 12');
  check(S.countText(s) === '0/12 +1 bonus', 'count text shows the bonus');
}
{
  const s = S.score(ev, worked(MAIN.slice(0, 7)));
  check(s.best.label === 'Certificate' && s.next.label === 'Clean Sweep', '7 of 12: certificate earned, Clean Sweep next');
  check(S.toGoText(s.next, 'Stations') === '5 more stations', '"5 more stations" to go');
}
{
  const s = S.score(ev, worked(MAIN.slice(0, 11)));
  check(S.toGoText(s.next, 'Stations') === '1 more station', 'singular for the last one');
}
{
  const s = S.score(ev, worked(MAIN));
  check(s.best.label === 'Clean Sweep' && s.next.label === 'Clean Sweep Plus', 'all 12: Clean Sweep, Plus next');
  check(S.toGoText(s.next, 'Stations') === '1 bonus station', 'Plus needs 1 bonus station');
}
{
  const s = S.score(ev, worked(MAIN.concat(['VA2XMS'])));
  check(s.best.label === 'Clean Sweep Plus' && !s.next, 'all 12 and one bonus: Clean Sweep Plus');
  check(S.countText(s) === '12/12 +1 bonus', 'count text 12/12 +1 bonus');
}
{
  const s = S.score(ev, Object.assign(worked(['W2P']), { K2A: { call: 'K2A' } }));
  check(s.worked === 1, 'progress keys that are not items of the event are ignored');
}

console.log('Events without the new fields score as before:');
{
  const r66 = builtin.events.find((e) => e.id === 'route66-2026');
  const s = S.score(r66, worked(['W6A', 'W6S']));
  check(s.worked === 2 && s.total === 22 && s.bonusTotal === 0 && s.awards.length === 0, 'Route 66: 2/22, no bonus, no tiers');
  check(S.countText(s) === '2/22', 'Route 66 count text unchanged');
}

console.log('The log matcher and stamping:');
{
  check(matchChecklistItem(ev.tracking.items, 'W2P').name === 'Partridge in a Pear Tree', 'W2P = Partridge in a Pear Tree');
  check(matchChecklistItem(ev.tracking.items, 'K2L/4').id === 'K2L', 'K2L/4 (an operator away from home) ticks K2L');
  check(matchChecklistItem(ev.tracking.items, 'W2PA') === null, 'W2PA is not W2P');
  const state = { '12days-2026': { optedIn: true, progress: {} } };
  const st = matchEventQsoForStamp([ev], state, 'GB12XMAS', new Date('2026-12-20T15:00:00Z'));
  check(st && st.item === 'GB12XMAS' && st.itemName === 'England', 'GB12XMAS stamps during the event');
  check(matchEventQsoForStamp([ev], state, 'W2D', new Date('2026-12-26T00:00:00Z')) === null, 'nothing stamps after 2359Z Dec 25');
  const raw = [
    { CALL: 'W2T', QSO_DATE: '20261214' },
    { CALL: 'W2T', QSO_DATE: '20261213' },
    { CALL: 'K2L', QSO_DATE: '20260704' },
    { CALL: 'VA2XMS', QSO_DATE: '20261225' },
  ];
  const m = retroStampMatches(ev, raw);
  check(m.length === 2 && m[0].item === 'W2T' && m[1].item === 'VA2XMS', 'log scan finds in-window QSOs only (13 Colonies K2L in July is not 10 Lords)');
}

console.log('The validator\'s new rules:');
const clone = () => JSON.parse(JSON.stringify(builtin));
const twelve = (c) => c.events.find((e) => e.id === '12days-2026');
{
  const c = clone(); twelve(c).tracking.items[12].bonus = 'yes';
  check(validateEventsCatalog(c).some((p) => /bonus must be boolean/.test(p)), 'a non-boolean bonus is refused');
}
{
  const c = clone(); twelve(c).tracking.awards[1].main = 13;
  check(validateEventsCatalog(c).some((p) => /main must be/.test(p)), 'a tier needing more stations than exist is refused');
}
{
  const c = clone(); twelve(c).tracking.awards[2].bonus = 3;
  check(validateEventsCatalog(c).some((p) => /bonus must be/.test(p)), 'a tier needing more bonus stations than exist is refused');
}
{
  const c = clone(); twelve(c).tracking.awards.reverse();
  check(validateEventsCatalog(c).some((p) => /tiers must climb/.test(p)), 'tiers out of order are refused');
}
{
  const c = clone(); delete twelve(c).tracking.awards[0].label;
  check(validateEventsCatalog(c).some((p) => /label missing/.test(p)), 'a tier without a label is refused');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
