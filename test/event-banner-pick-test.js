// Tests for the event banner's event selection (pickBannerEvent) and the
// Contests view's "ended" status, both in renderer/app.js.
//
// Why these exist (Casey 2026-09-12, "there is no way to track Route 66"):
// the banner used to take the FIRST event in feed order with a live schedule
// entry. The feed lists America250 first and it runs all year, so the
// banner's Track It — the opt-in most operators actually see — never once
// offered 13 Colonies or Route 66, which start and finish inside one of
// America250's weeks. And a one-shot contest pushed from the events feed
// (WRTC 2026) sat under "This week" as "starting soon" two months after it
// ended, because _contestsStatus had no ended branch.
//
// app.js is a renderer file (DOM at top level), so we can't require() it. We
// extract the pure functions' source and eval them — same approach as
// test/voice-macros-test.js — so we test the REAL shipped code.

const { readSrc } = require('./_src');
const fs = require('fs');
const path = require('path');

const src = readSrc(path.join(__dirname, '..', 'renderer', 'app.js'));

function grab(re, name) {
  const m = src.match(re);
  if (!m) {
    console.error(`FAIL: could not locate ${name} in renderer/app.js`);
    process.exit(1);
  }
  return m[0];
}

const fnEntries = grab(/function getActiveScheduleEntries\(event\) \{[\s\S]*?\n\}/, 'getActiveScheduleEntries');
const fnSpan = grab(/function eventScheduleSpanMs\(ev\) \{[\s\S]*?\n\}/, 'eventScheduleSpanMs');
const fnPick = grab(/function pickBannerEvent\(\) \{[\s\S]*?\n\}/, 'pickBannerEvent');
const fnParse = grab(/function _contestsParseDate\(s\) \{.*\}/, '_contestsParseDate');
const fnStatus = grab(/function _contestsStatus\(c, now\) \{[\s\S]*?\n\}/, '_contestsStatus');

// pickBannerEvent closes over the renderer's module-level `activeEvents`;
// the factory supplies it. Date is stubbed so "now" is fixed.
// eslint-disable-next-line no-new-func
const makePick = new Function('activeEvents', 'Date',
  'const eventBannerClosedIds = new Set();\n' + fnEntries + '\n' + fnSpan + '\n' + fnPick + '\nreturn pickBannerEvent;');
// eslint-disable-next-line no-new-func
const contestsStatus = new Function(fnParse + '\n' + fnStatus + '\nreturn _contestsStatus;')();

const RealDate = Date;
function fixedDate(iso) {
  const fixed = new RealDate(iso).getTime();
  class FixedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fixed); else super(...args);
    }
    static now() { return fixed; }
  }
  return FixedDate;
}

function pickAt(iso, events) {
  return makePick(events, fixedDate(iso))();
}

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.log('  ✗ FAIL: ' + label); }
}

// Fixtures shaped like the live feed: a year-long event with weekly cohorts
// listed FIRST, a nine-day event inside one of its weeks, a finished one-shot.
function yearLong(extra) {
  const schedule = [];
  for (let w = 0; w < 52; w++) {
    const start = new RealDate(RealDate.UTC(2026, 0, 6 + 7 * w, 0, 0, 0));
    const end = new RealDate(start.getTime() + 7 * 24 * 3600000);
    schedule.push({ region: 'R' + w, regionName: 'State ' + w, start: start.toISOString(), end: end.toISOString() });
  }
  return { id: 'yearlong', name: 'Year-long', schedule, ...extra };
}
function nineDay(extra) {
  return {
    id: 'nineday', name: 'Nine days',
    schedule: [{ region: 'ALL', regionName: 'Nine days', start: '2026-09-12T00:01:00Z', end: '2026-09-20T23:59:59Z' }],
    ...extra,
  };
}
function finished(extra) {
  return {
    id: 'finished', name: 'Finished',
    schedule: [{ region: 'ALL', regionName: 'Finished', start: '2026-07-11T12:00:00Z', end: '2026-07-12T12:00:00Z' }],
    ...extra,
  };
}

const MID = '2026-09-15T12:00:00Z'; // both the year-long and the nine-day event are live

console.log('pickBannerEvent — which event owns the banner:');
{
  let p = pickAt(MID, [yearLong(), finished(), nineDay()]);
  check(p && p.ev.id === 'nineday' && !p.isUpcoming, 'the shortest LIVE event wins, not the first in feed order');
  check(p && p.entries.length === 1 && p.entries[0].region === 'ALL', 'its live entries ride along');

  p = pickAt(MID, [yearLong({ optedIn: true }), nineDay()]);
  check(p && p.ev.id === 'nineday', 'a short untracked event still outranks a tracked year-long one (that is the discovery the banner is for)');

  p = pickAt(MID, [yearLong(), nineDay({ dismissed: true })]);
  check(p && p.ev.id === 'yearlong', 'a dismissed, untracked event is skipped — the next candidate takes the banner instead of it going dark');

  p = pickAt(MID, [yearLong(), nineDay({ dismissed: true, optedIn: true })]);
  check(p && p.ev.id === 'nineday', 'dismissed but tracked keeps the banner (progress is still shown)');

  p = pickAt(MID, [yearLong(), nineDay({ snoozeUntil: new RealDate('2026-09-16T00:00:00Z').getTime() })]);
  check(p && p.ev.id === 'yearlong', 'a snoozed event is skipped until the snooze expires');

  p = pickAt(MID, [yearLong(), nineDay({ snoozeUntil: new RealDate('2026-09-14T00:00:00Z').getTime() })]);
  check(p && p.ev.id === 'nineday', 'an expired snooze no longer hides it');

  p = pickAt(MID, [yearLong({ dismissed: true }), nineDay({ dismissed: true })]);
  check(p === null, 'every candidate dismissed → no banner');

  // "Show this banner" off from the badge (Casey 2026-11-10: the WAS 250
  // banner showed all year): gone for good, tracked or not.
  p = pickAt(MID, [yearLong({ bannerHidden: true, optedIn: true })]);
  check(p === null, 'banner switched off: a tracked year-long event no longer shows, every week');
  p = pickAt(MID, [yearLong(), nineDay({ bannerHidden: true })]);
  check(p && p.ev.id === 'yearlong', 'banner switched off for one event: the next event takes the banner');
  p = pickAt('2026-09-10T12:00:00Z', [nineDay({ bannerHidden: true })]);
  check(p === null, 'and it is not previewed as upcoming either');

  // Two nine-day events at once: same span → feed order breaks the tie.
  const other = { ...nineDay(), id: 'nineday-b', name: 'Other nine days' };
  p = pickAt(MID, [other, nineDay()]);
  check(p && p.ev.id === 'nineday-b', 'equal spans keep feed order');

  // A year-long event's cohort entries are returned as the ARRAY of concurrent states.
  const twoStates = yearLong();
  twoStates.schedule.push({ ...twoStates.schedule[36], region: 'X', regionName: 'Second state' });
  p = pickAt(MID, [twoStates]);
  check(p && p.ev.id === 'yearlong' && p.entries.length === 2, 'concurrent cohort entries are all returned for the banner subject');
}

console.log('\npickBannerEvent — upcoming fallback:');
{
  // Nothing live: 2026-09-08 is before the nine-day event and between year-long cohorts? No —
  // the year-long event is live every week, so drop it for these cases.
  let p = pickAt('2026-09-08T12:00:00Z', [finished(), nineDay()]);
  check(p && p.ev.id === 'nineday' && p.isUpcoming, 'with nothing live, an event starting within 7 days is previewed');

  p = pickAt('2026-09-01T12:00:00Z', [finished(), nineDay()]);
  check(p === null, 'more than 7 days out is not previewed');

  const sooner = { id: 'sooner', name: 'Sooner', schedule: [{ region: 'ALL', regionName: 'Sooner', start: '2026-09-10T00:00:00Z', end: '2026-09-11T00:00:00Z' }] };
  p = pickAt('2026-09-08T12:00:00Z', [nineDay(), sooner]);
  check(p && p.ev.id === 'sooner', 'among upcoming events the earliest start wins regardless of feed order');

  p = pickAt('2026-09-13T12:00:00Z', [sooner, nineDay(), { id: 'next', name: 'Next', schedule: [{ region: 'ALL', regionName: 'Next', start: '2026-09-14T00:00:00Z', end: '2026-09-15T00:00:00Z' }] }]);
  check(p && p.ev.id === 'nineday' && !p.isUpcoming, 'a live event beats an upcoming one even when the upcoming one is listed later');

  p = pickAt('2026-09-08T12:00:00Z', [nineDay({ snoozeUntil: new RealDate('2026-09-12T00:01:00Z').getTime() })]);
  check(p === null, 'dismissing a countdown snoozes it until its start — no preview');
}

console.log('\n_contestsStatus — a one-shot whose window has passed:');
{
  const now = new RealDate('2026-09-12T15:00:00Z');
  const wrtc = { start: '2026-07-11T12:00:00Z', end: '2026-07-12T12:00:00Z' };
  let s = contestsStatus(wrtc, now);
  check(s.kind === 'ended' && s.label === 'ended', 'WRTC 2026 in September is "ended", not "starting soon"');
  s = contestsStatus({ start: '2026-09-12T00:01:00Z', end: '2026-09-21T00:00:00Z' }, now);
  check(s.kind === 'live', 'a contest inside its window is live');
  s = contestsStatus({ start: '2026-09-13T00:00:00Z', end: '2026-09-14T00:00:00Z' }, now);
  check(s.kind === 'imminent' && s.label === 'in 9h', 'hours away is imminent');
  s = contestsStatus({ start: '2026-09-20T00:00:00Z', end: '2026-09-21T00:00:00Z' }, now);
  check(s.kind === 'soon' && s.label === 'in 7d', 'days away is soon');
  s = contestsStatus({ whenRule: 'See sponsor' }, now);
  check(s.kind === 'unscheduled', 'no start date is unscheduled');
}

console.log('\nthe badge opens the event\'s settings; "Show this banner" is saved per event:');
{
  const html = readSrc(path.join(__dirname, '..', 'renderer', 'index.html'));
  const main = readSrc(path.join(__dirname, '..', 'main.js'));
  const preload = readSrc(path.join(__dirname, '..', 'preload.js'));
  check(/<button type="button" id="event-badge" class="event-badge-inline"/.test(html), 'the 250 badge is a button');
  check(/id="ebm-show"> Show this banner/.test(html) && /id="ebm-track"> Track my progress/.test(html), 'its menu: Show this banner, Track my progress');
  check(/eventBadgeEl\.addEventListener\('click'/.test(src) && /window\.api\.setEventBanner\(\{ eventId: id, shown \}\)/.test(src), 'the menu switches the banner off and on');
  check(/function eventBannerToggle\(ev, style\)/.test(src) && (src.match(/eventBannerToggle\(ev, /g) || []).length >= 3, 'a Banner switch in Settings > Events and Spots > Events & Awards is the way back');
  check(/setEventBanner: \(data\) => ipcRenderer\.invoke\('set-event-banner', data\)/.test(preload), 'preload');
  check(/ipcMain\.handle\('set-event-banner'/.test(main) && /settings\.events\[eventId\]\.bannerHidden = true;/.test(main), 'main saves it with the event');
  check((main.match(/bannerHidden: !!\(eventStates\[ev\.id\] && eventStates\[ev\.id\]\.bannerHidden\),/g) || []).length === 2, 'both event payloads carry it (push and get-active-events)');
}

// #1367: the x hid every banner until a restart, whatever the Banner box said,
// and America250's last week named all 50 states (975 characters, old calls).
// Runs the shipped functions and the x's own handler against a stub page.
async function closeAndReturn() {
  console.log('\n#1367 — the x, the Banner box, and a 50-state week:');
  const between = (a, b) => { const i = src.indexOf(a); const j = src.indexOf(b, i); if (i < 0 || j < 0) { check(false, 'found in app.js: ' + a); return ''; } return src.slice(i, j); };
  const code = [
    grab(/const W1AW_STATE_DISTRICT = \{[\s\S]*?\n\};/, 'W1AW_STATE_DISTRICT'),
    grab(/function joinWithAmpersand\(parts\) \{[\s\S]*?\n\}/, 'joinWithAmpersand'),
    fnEntries, fnSpan, fnPick,
    between('// The banner\'s x, for this session', '// Total span of an event\'s schedule'),
    grab(/function updateEventBanner\(\) \{[\s\S]*?\n\}/, 'updateEventBanner'),
    grab(/function findBannerEvent\(\) \{[\s\S]*?\n\}/, 'findBannerEvent'),
    grab(/document\.getElementById\('event-dismiss'\)\.addEventListener\([\s\S]*?\n\}\);/, 'the x handler'),
  ].join('\n');
  function page(iso, events) {
    const clock = { now: new RealDate(iso).getTime() };
    class PageDate extends RealDate {
      constructor(...a) { if (a.length) super(...a); else super(clock.now); }
      static now() { return clock.now; }
    }
    const els = {};
    const el = (id) => (els[id] = els[id] || {
      style: {}, on: {}, hidden: false, textContent: '',
      classList: { add(c) { if (c === 'hidden') els[id].hidden = true; }, remove(c) { if (c === 'hidden') els[id].hidden = false; }, toggle() {} },
      addEventListener(k, fn) { els[id].on[k] = fn; },
    });
    const find = (id) => events.find((e) => e.id === id);
    let ui;
    const api = {
      setEventSnooze: async (d) => { find(d.eventId).snoozeUntil = d.snoozeUntil; ui.updateEventBanner(); },
      setEventOptIn: async (d) => { for (const k of ['optedIn', 'dismissed']) if (d[k] !== undefined) find(d.eventId)[k] = d[k]; ui.updateEventBanner(); },
      setEventBanner: async (d) => { find(d.eventId).bannerHidden = !d.shown; ui.updateEventBanner(); },
    };
    // eslint-disable-next-line no-new-func
    ui = new Function('activeEvents', 'Date', 'document', 'window', 'populateSettingsEvents', 'updateSpotsEventsSection',
      code + '\nreturn { updateEventBanner, eventBannerIsOn, setEventBannerOn, eventBannerSubject };')(
      events, PageDate, { getElementById: el }, { api }, () => {}, () => {});
    ui.updateEventBanner();
    return {
      ui, clock, find,
      x: () => el('event-dismiss').on.click(),
      shown: () => (el('event-banner').hidden ? null : el('event-message').textContent),
    };
  }
  const state = (region, regionName, pattern, start = '2026-12-23T00:00:00Z', end = '2026-12-31T23:59:59Z') => ({ region, regionName, start, end, patterns: [pattern] });
  const lastWeek = (extra) => ({
    id: 'was', name: 'WAS', board: 'regions', callsignPatterns: ['W1AW/*'], tracking: { total: 50, label: 'States' },
    schedule: [state('CT', 'Connecticut', 'W1AW/1', '2026-01-07T00:00:00Z', '2026-01-13T23:59:59Z'), state('AL', 'Alabama', 'W1AW/4AL'), ...Array.from({ length: 49 }, (_, i) => state('S' + i, 'State ' + i, 'W1AW/7S' + i))], ...extra,
  });
  const twelve = (extra) => ({ id: 'twelve', name: 'Twelve Days', board: 'counter', schedule: [{ region: 'ALL', regionName: 'Twelve Days', start: '2026-12-14T00:00:00Z', end: '2026-12-25T23:59:59Z' }], ...extra });
  const NOW = '2026-12-23T23:30:00Z';

  let p = page(NOW, [lastWeek({ optedIn: true })]);
  check(/^50 states \(calls like W1AW\/4AL\) through /.test(p.shown()), '50 states read as a count with a current call: ' + p.shown());
  await p.x();
  check(p.shown() === null && !p.ui.eventBannerIsOn(p.find('was')), 'x on a tracked event in its last week: hidden, and its Banner box reads off');
  await p.ui.setEventBannerOn(p.find('was'), true);
  check(p.shown() !== null && p.ui.eventBannerIsOn(p.find('was')), 'one tick of Banner brings it back without a restart');

  p = page(NOW, [lastWeek()]);
  await p.x();
  check(p.shown() === null && p.find('was').dismissed === true, 'x on an untracked event dismisses it');
  await p.ui.setEventBannerOn(p.find('was'), true);
  check(p.shown() !== null, 'and Banner undoes the dismissal');

  p = page(NOW, [lastWeek({ optedIn: true }), twelve({ optedIn: true })]);
  check(/^Twelve Days/.test(p.shown()), 'the shorter event has the banner');
  await p.x();
  check(p.shown() === null && !p.ui.eventBannerIsOn(p.find('was')), 'its x still hides them all, and every Banner box says so');
  await p.ui.setEventBannerOn(p.find('was'), true);
  check(/^50 states/.test(p.shown()), 'ticking the other event shows that event, not the closed one');

  const weekly = lastWeek({ optedIn: true, schedule: [state('ME', 'Maine', 'W1AW/1', '2026-12-16T00:00:00Z', '2026-12-22T23:59:59Z'), state('AZ', 'Arizona', 'W1AW/7AZ')] });
  p = page('2026-12-20T12:00:00Z', [weekly]);
  check(p.shown().startsWith('Maine (W1AW/1) through '), 'a one-state week names it with its call');
  await p.x();
  check(p.shown() === null && p.find('was').snoozeUntil > 0 && !p.ui.eventBannerIsOn(p.find('was')), 'x with a later start snoozes, box off');
  p.clock.now = new RealDate('2026-12-22T12:00:00Z').getTime(); p.ui.updateEventBanner();
  check(p.shown() === null, 'still hidden later that week');
  p.clock.now = new RealDate('2026-12-23T00:01:00Z').getTime(); p.ui.updateEventBanner();
  check(p.shown() !== null && p.shown().startsWith('Arizona (W1AW/7AZ)'), 'the next start goes live in the same session: back, with its own call');
  p = page('2026-12-20T12:00:00Z', [weekly]);
  p.find('was').snoozeUntil = new RealDate('2026-12-23T00:00:00Z').getTime(); p.ui.updateEventBanner();
  await p.ui.setEventBannerOn(p.find('was'), true);
  check(p.shown() !== null, 'Banner also ends a snooze');

  const subj = p.ui.eventBannerSubject;
  const bare = (region, regionName) => ({ region, regionName });
  check(subj({ callsignPatterns: ['W1AW/*'] }, [bare('IN', 'Indiana'), bare('UT', 'Utah')]) === 'Indiana (W1AW/9) & Utah (W1AW/7)', 'no patterns in the schedule: the call district, as before');
  check(subj({ callsignPatterns: ['W2S/*'] }, [bare('X', 'Somewhere')]) === 'Somewhere \u2014 W2S/*', 'another event keeps its call after the names');
  check(!/shown: cb\.checked/.test(src) && /cb\.addEventListener\('change', \(\) => setEventBannerOn\(ev, cb\.checked\)\)/.test(src) && /cb\.checked = on;/.test(src), 'the Banner boxes use it');
}

closeAndReturn().catch((e) => check(false, '#1367 threw: ' + (e && e.stack))).then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
});
