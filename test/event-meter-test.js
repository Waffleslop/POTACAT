// The counter-with-a-target event (Solstice 2026-12-21): the unique-contact
// count (lib/event-meter.js), the wolf meter's picture (lib/wolf-meter.js) and
// the wiring in main.js, renderer/app.js and the JTCAT window.
// Run: node test/event-meter-test.js
'use strict';
const path = require('path');
const M = require('../lib/event-meter');
const WolfMeter = require('../lib/wolf-meter');
const { validateEventsCatalog } = require('../scripts/validate-events');
const { readSrc } = require('./_src');

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { passed++; console.log(`  ok   ${label}`); }
  else { failed++; console.error(`  FAIL ${label}`); }
}

const ev = {
  id: 'solstice-2026',
  name: 'Save the Sun from the Wolf',
  board: 'counter',
  autoJoin: true,
  schedule: [{ region: 'ALL', regionName: 'Worldwide', start: '2026-12-21T00:00:00Z', end: '2026-12-21T23:59:59Z' }],
  tracking: { type: 'counter', total: 0, label: 'Contacts', target: 10, unique: 'station-band-mode-day' },
  meter: { label: 'Save the sun', progress: 'Sun saved: {count} of {target}', done: 'The sun is safe: {count} contacts', celebration: 'You saved the sun!' },
  profileBadge: { name: 'Sun Keeper' },
};
const q = (call, band, mode, date, time, extra) => Object.assign({ CALL: call, BAND: band, MODE: mode, QSO_DATE: date, TIME_ON: time }, extra || {});
const T = (iso) => Date.parse(iso);

console.log('The station:');
{
  const same = ['K1ABC', 'k1abc', 'K1ABC/P', 'K1ABC/M', 'K1ABC/MM', 'K1ABC/AM', 'K1ABC/QRP', 'K1ABC/7', 'VE3/K1ABC', 'K1ABC/VE3', ' K1ABC '];
  check(same.every((c) => M.normalizeStation(c) === 'K1ABC'), 'K1ABC, /P, /M, /MM, /AM, /QRP, /7, VE3/ and /VE3 are one station');
  check(M.normalizeStation('KH6/K1A') === 'K1A', 'a short home call after a longer prefix is still the station (KH6/K1A)');
  check(M.normalizeStation('W1AW/9') === 'W1AW', 'a district digit is dropped');
  check(M.normalizeStation('3D2AG/P') === '3D2AG', 'a call that starts with a digit');
  check(M.normalizeStation('K1ABC') !== M.normalizeStation('K1ABD'), 'two different calls stay two stations');
  check(M.normalizeStation('') === '' && M.normalizeStation(null) === '', 'no call: empty');
}

console.log('Band and mode:');
{
  check(M.normalizeMode('SSB', 'USB') === 'SSB' && M.normalizeMode('USB') === 'SSB' && M.normalizeMode('LSB') === 'SSB' && M.normalizeMode('SSB') === 'SSB', 'USB, LSB and SSB are one mode');
  check(M.normalizeMode('MFSK', 'FT4') === 'FT4' && M.normalizeMode('FT8') === 'FT8', 'FT4 (MFSK submode) and FT8 are their own modes');
  check(M.normalizeMode('CW') === 'CW' && M.normalizeMode('FM') === 'FM', 'CW and FM');
  check(M.normalizeBand('20M') === '20m', 'BAND is read case-blind');
  check(M.normalizeBand('', '14.074') === '20m', 'no BAND: the band of FREQ');
  check(M.normalizeBand('', '') === '', 'neither: empty');
}

console.log('Counting (station-band-mode-day):');
{
  const C = (recs, e) => M.countContacts(recs, e || ev).count;
  check(C([q('K1ABC', '20m', 'SSB', '20261221', '1200')]) === 1, 'one contact in the window counts');
  check(C([q('K1ABC', '20m', 'SSB', '20261220', '2359')]) === 0, 'the day before: not counted');
  check(C([q('K1ABC', '20m', 'SSB', '20261222', '0000')]) === 0, 'the day after: not counted');
  check(C([q('K1ABC', '20m', 'SSB', '20261221', '0000'), q('K2ABC', '20m', 'SSB', '20261221', '235959')]) === 2, 'the first and the last second of the window count');
  check(C([q('K1ABC', '20m', 'SSB', '20261221', '')]) === 1, 'no TIME_ON: counted by its UTC day');
  const nfer = [
    q('K1ABC', '20m', 'SSB', '20261221', '1200', { SIG_INFO: 'US-0001', MY_SIG_INFO: 'US-1111' }),
    q('K1ABC', '20m', 'SSB', '20261221', '1200', { SIG_INFO: 'US-0002', MY_SIG_INFO: 'US-1111' }),
    q('K1ABC', '20m', 'SSB', '20261221', '1200', { SIG_INFO: 'US-0001', MY_SIG_INFO: 'US-2222' }),
  ];
  check(C(nfer) === 1, 'an n-fer (one record per park, both sides) counts once');
  check(C([q('K1ABC', '20m', 'SSB', '20261221', '1200'), q('K1ABC', '20m', 'SSB', '20261221', '1530')]) === 1, 'a dupe (same station, band, mode, day) counts once');
  check(C([q('K1ABC', '20m', 'SSB', '20261221', '1200'), q('K1ABC', '40m', 'SSB', '20261221', '1210')]) === 2, 'the same station on another band counts again');
  check(C([q('K1ABC', '20m', 'SSB', '20261221', '1200'), q('K1ABC', '20m', 'CW', '20261221', '1210')]) === 2, 'the same station in another mode counts again');
  check(C([q('K1ABC', '20m', 'USB', '20261221', '1200'), q('K1ABC', '20m', 'LSB', '20261221', '1210')]) === 1, 'USB then LSB on one band is one mode');
  check(C([q('K1ABC', '20m', 'SSB', '20261221', '1200'), q('K1ABC/P', '20m', 'SSB', '20261221', '1210')]) === 1, 'K1ABC then K1ABC/P on one band and mode: one station');
  check(C([q('K1ABC', '', 'FT8', '20261221', '1200', { FREQ: '14.074' }), q('K1ABC', '20m', 'FT8', '20261221', '1300')]) === 1, 'a record with only FREQ matches one with BAND');
  check(C([q('', '20m', 'SSB', '20261221', '1200')]) === 0, 'a record with no call is not a contact');
  const twoDay = { ...ev, schedule: [{ region: 'ALL', regionName: 'x', start: '2026-12-21T00:00:00Z', end: '2026-12-22T23:59:59Z' }] };
  check(C([q('K1ABC', '20m', 'SSB', '20261221', '2359'), q('K1ABC', '20m', 'SSB', '20261222', '0001')], twoDay) === 2, 'one station on two UTC days counts on each day');
  const ten = [];
  for (let i = 0; i < 10; i++) ten.push(q(`K${i}AB`, '20m', 'FT8', '20261221', String(1000 + i)));
  const r = M.countContacts(ten.concat(ten), ev);
  check(r.count === 10, 'ten stations logged twice each: 10');
  check(r.contacts[0].time === '1009' && r.contacts[9].time === '1000', 'contacts newest first');
  check(M.countContacts(ten, ev).count === M.countContacts(ten, ev).count, 'the same log gives the same count (a restart never double counts)');
  check(C(ten.slice(1)) === 9, 'a deleted record is gone from the count');
  const edited = ten.map((x, i) => (i === 0 ? { ...x, CALL: 'K1AB' } : x));
  check(C(edited) === 9, 'an edit that makes a record a dupe of another drops it');
  const plain = { ...ev, tracking: { ...ev.tracking, unique: undefined } };
  check(C(nfer, plain) === 3, 'without tracking.unique every record counts (the old counter)');
}

console.log('Meter settings and words:');
{
  const cfg = M.meterConfig(ev);
  check(cfg && cfg.target === 10 && cfg.unique === M.UNIQUE_RULE && cfg.autoJoin === true, 'target, unique rule and autoJoin read from the feed');
  check(cfg.badgeName === 'Sun Keeper', 'the badge name');
  check(M.meterConfig({ ...ev, tracking: { ...ev.tracking, target: undefined } }) === null, 'no target: no meter (a plain counter as before)');
  check(M.meterConfig({ ...ev, tracking: { ...ev.tracking, target: 2.5 } }) === null, 'a fractional target: no meter');
  check(M.meterConfig({ ...ev, board: 'checklist', tracking: { ...ev.tracking, type: 'checklist' } }) === null, 'a checklist board: no meter');
  check(M.meterConfig({ ...ev, autoJoin: 'yes' }).autoJoin === false, 'autoJoin must be true itself');
  const bare = M.meterConfig({ ...ev, meter: undefined, profileBadge: undefined });
  check(bare.words.label === 'Save the Sun from the Wolf' && bare.words.progress === '{count} of {target}' && bare.words.badgeLine === '', 'no meter words: the event name and "N of 10", no badge line');
  check(M.fillWords('Sun saved: {count} of {target}, {left} to go. {badge} {name} {other}', { count: 6, target: 10, left: 4, badge: 'B', name: 'N' }) === 'Sun saved: 6 of 10, 4 to go. B N {other}', 'the placeholders are filled, nothing else');
  check(M.meterConfig({ ...ev, meter: { label: 'a\u0000b' } }).words.label === 'a b', 'control characters in words become spaces');
}

console.log('Meter state:');
{
  const now = T('2026-12-21T12:00:00Z');
  const six = { count: 6 };
  const s = M.meterState(ev, six, {}, now);
  check(s.count === 6 && s.target === 10 && !s.done && s.live && s.counting, 'autoJoin: counting with no opt-in, live in the window');
  check(s.text === 'Sun saved: 6 of 10' && s.label === 'Save the sun', 'the words are the feed\'s');
  check(s.badgeLine === '10 contacts earn the Sun Keeper badge in your POTACAT Cloud logbook once your log is synced or uploaded', 'the badge line names the feed\'s badge and where it shows (#1335)');
  check(!/potacat\.com profile/i.test(M.meterConfig(ev).words.badgeLine), 'the default never names a potacat.com profile: there is none (#1335)');
  check(M.meterConfig({ ...ev, meter: { ...ev.meter, badgeLine: 'Feed words {badge}' } }).words.badgeLine === 'Feed words {badge}', 'a feed badgeLine still replaces the default');
  const optin = { ...ev, autoJoin: false };
  check(M.meterState(optin, six, {}, now).count === 0 && !M.meterState(optin, six, {}, now).counting, 'an opt-in event counts nothing until tracked (as today)');
  check(M.meterState(optin, six, { optedIn: true }, now).count === 6, '...and counts once tracked');
  check(M.meterState(ev, six, { meterHidden: true }, now).hidden === true, '"Not now": hidden, still counting');
  const done = M.meterState(ev, { count: 12 }, {}, now);
  check(done.done && done.text === 'The sun is safe: 12 contacts', 'at the target: the done words');
  check(!M.meterState(ev, six, {}, T('2026-12-22T00:00:01Z')).live, 'after the window: not live');
}

console.log('The celebration:');
{
  const now = T('2026-12-21T12:00:00Z');
  const done = M.meterState(ev, { count: 10 }, {}, now);
  check(M.shouldCelebrate(ev, done, {}, now), 'the tenth contact: celebrate');
  check(!M.shouldCelebrate(ev, done, { celebratedAt: 1 }, now), 'once per event per install');
  check(!M.shouldCelebrate(ev, M.meterState(ev, { count: 9 }, {}, now), {}, now), 'nine: not yet');
  check(M.shouldCelebrate(ev, done, {}, T('2026-12-22T03:00:00Z')), 'a late edit just after the end still celebrates');
  check(!M.shouldCelebrate(ev, done, {}, T('2026-12-23T00:00:00Z')), 'a day later: no');
  const optin = { ...ev, autoJoin: false };
  check(!M.shouldCelebrate(optin, M.meterState(optin, { count: 10 }, {}, now), {}, now), 'not counting: no celebration');
  check(M.isNear(ev, T('2026-12-20T06:00:00Z')) && M.isNear(ev, T('2026-12-27T00:00:00Z')) && !M.isNear(ev, T('2026-12-01T00:00:00Z')), 'recounts on a log change only near the event');
}

console.log('The feed fields validate:');
{
  check(M.validateMeterFields(ev).length === 0, 'the solstice fields are sound');
  check(M.validateMeterFields({ ...ev, tracking: { ...ev.tracking, target: 0 } }).length > 0, 'target 0: reported');
  check(M.validateMeterFields({ ...ev, tracking: { ...ev.tracking, unique: 'call-only' } }).length > 0, 'an unknown unique rule: reported');
  check(M.validateMeterFields({ ...ev, meter: { lable: 'x' } }).length > 0, 'a misspelled meter field: reported');
  check(M.validateMeterFields({ ...ev, profileBadge: { name: '' } }).length > 0, 'a badge with no name: reported');
  for (const f of ['solstice-2026-active.json', 'solstice-2026-preview.json']) {
    const data = JSON.parse(readSrc(path.join(__dirname, '..', 'docs', 'samples', f)));
    const problems = validateEventsCatalog(data, { feed: true });
    check(problems.length === 0, `${f}: ${problems.join('; ') || 'no problems'}`);
    const e = data.events[0];
    const cfg = M.meterConfig(e);
    check(cfg && cfg.target === 10 && cfg.unique === M.UNIQUE_RULE && cfg.autoJoin && cfg.badgeName, `${f}: target 10, unique, autoJoin, badge name`);
  }
}

console.log('The wolf meter picture:');
{
  check(WolfMeter.pushedBack(0, 10) === 0 && WolfMeter.pushedBack(5, 10) === 0.5 && WolfMeter.pushedBack(15, 10) === 1, 'pushed back: 0, half, all (capped)');
  check(WolfMeter.pushedBack(3, 0) === 0, 'no target: not pushed back');
  const xs = [0, 1, 5, 9, 10].map((c) => WolfMeter.wolfNoseX(c, 10));
  check(xs.every((x, i) => i === 0 || x < xs[i - 1]), 'every contact pushes the wolf further from the sun');
  check(xs[0] === WolfMeter.NEAR_X && xs[4] === WolfMeter.FAR_X, 'from beside the sun to the far left');
  const s0 = WolfMeter.svg(0, 10), s10 = WolfMeter.svg(10, 10);
  check(/^<svg[\s\S]*<\/svg>$/.test(s0) && !/wolf-meter-done/.test(s0) && /wolf-meter-done/.test(s10), 'an svg, marked done at the target');
  check(/#f0a500/.test(s0) && /#4ecca3/.test(s0) && /currentColor/.test(s0) && !/yellow/i.test(s0), 'POTACAT colours: orange sun, green ground won, theme-coloured wolf');
  check(!/[\u{1F300}-\u{1FAFF}☀-➿]/u.test(s0), 'no emoji');
  check(WolfMeter.svg('<script>', '"x"').indexOf('<script>') < 0, 'nothing but numbers reaches the markup');
}

console.log('Wiring (source):');
{
  const main = readSrc(path.join(__dirname, '..', 'main.js'));
  const check1 = main.slice(main.indexOf('function checkEventQso('), main.indexOf('function checkEventQso(') + 2500);
  check(/EventMeter\.meterConfig\(ev\)/.test(check1), 'checkEventQso leaves a target event to the log count (no qso-<time> keys)');
  const sink = main.slice(main.indexOf('function qsoLogSink('), main.indexOf('function qsoLogSink(') + 700);
  check(/scheduleEventMeterRecount\(\)/.test(sink), 'every change to the log (add, edit, delete) recounts');
  check(/recountEventMeters\(/.test(main.slice(main.indexOf('function applyEventsFeed('), main.indexOf('function fetchActiveEvents('))), 'a new feed recounts');
  check(/meter: eventMeterState\(ev\)/.test(main), 'the meter rides the active-events payload and the ECHOCAT catalog');
  check(/'event-meter-celebrate'/.test(main) && /celebratedAt = /.test(main), 'the celebration is sent once and remembered');
  check(/jtcatPopoutWin\.webContents\.send\('jtcat-event-meter'/.test(main), 'the JTCAT window gets its one line');
  const app = readSrc(path.join(__dirname, '..', 'renderer', 'app.js'));
  const meter = app.slice(app.indexOf('function updateEventMeter('), app.indexOf('function updateEventMeter(') + 2500);
  check(meter.length > 100 && /textContent = m\.text/.test(meter) && /WolfMeter\.svg\(/.test(meter), 'the meter sets feed words as text and draws the wolf');
  const cel = app.slice(app.indexOf('function showSunSavedCelebration('), app.indexOf('function showSunSavedCelebration(') + 1800);
  check(/milestoneBanners === false\) return/.test(cel) && /soundMilestones !== false/.test(cel) && /soundsOn !== false/.test(cel), 'the celebration follows Settings > Sounds (banners, milestone sounds, master switch)');
  check(!/innerHTML = [^;]*(text|message)/.test(cel), 'the celebration sets the feed words as text');
  const board = app.slice(app.indexOf('function renderEventBoard('), app.indexOf('function renderEventBoard(') + 1200);
  check(/getElementById\('event-export-btn'\)\.classList\.toggle\('hidden', !!event\.meter\)/.test(board), 'a target counter board hides its Export ADIF: those events stamp no records, so it exported nothing (#1336)');
  const jt = readSrc(path.join(__dirname, '..', 'renderer', 'jtcat-popout.js'));
  check(/jp-event-meter/.test(jt) && /onJtcatEventMeter/.test(jt), 'the JTCAT window shows the line');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
