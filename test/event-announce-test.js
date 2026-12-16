// The events feed's `announce` block (lib/event-announce.js): validated,
// shown once per install per id inside its from/until window, every word plain
// text from the feed. Plus the POTACAT_EVENTS_URL preview source
// (lib/events-feed-source.js) and the wiring in main.js / renderer/app.js.
// Run: node test/event-announce-test.js
'use strict';
const path = require('path');
const A = require('../lib/event-announce');
const Src = require('../lib/events-feed-source');
const { validateEventsCatalog } = require('../scripts/validate-events');
const { readSrc } = require('./_src');

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { passed++; console.log(`  ok   ${label}`); }
  else { failed++; console.error(`  FAIL ${label}`); }
}

const ev = {
  id: 'solstice-2026',
  schedule: [{ region: 'ALL', regionName: 'Worldwide', start: '2026-12-21T00:00:00Z', end: '2026-12-21T23:59:59Z' }],
};
const good = { id: 'solstice-2026', from: '2026-12-16T00:00:00Z', title: 'Save the sun', body: 'Line one\nLine two', cta: "I'm in" };
const T = (iso) => Date.parse(iso);

console.log('validateAnnounce:');
{
  const a = A.validateAnnounce(good, ev);
  check(a && a.id === 'solstice-2026' && a.eventId === 'solstice-2026', 'a good block on an event validates, with its event id');
  check(a && a.until === '2026-12-21T23:59:59.000Z', 'until defaults to the event\'s last schedule end');
  check(a && a.body === 'Line one\nLine two', 'the body keeps its new lines');
  check(a && a.cta === "I'm in", 'the call to action is the feed\'s word');
  check(A.validateAnnounce({ ...good, cta: undefined }, ev).cta === A.DEFAULT_CTA_EVENT, 'no cta on an event: "Track this event"');
  check(A.validateAnnounce({ ...good, cta: undefined, until: '2026-12-22T00:00:00Z' }, null).cta === A.DEFAULT_CTA_PLAIN, 'no cta at the top level: "OK"');
  check(A.validateAnnounce({ ...good, id: undefined }, ev) === null, 'no id: dropped');
  check(A.validateAnnounce({ ...good, id: 'has space' }, ev) === null, 'an id with a space: dropped');
  check(A.validateAnnounce({ ...good, from: 'soon' }, ev) === null, 'an unreadable from: dropped');
  check(A.validateAnnounce({ ...good, title: '   ' }, ev) === null, 'an empty title: dropped');
  check(A.validateAnnounce({ ...good, until: 'later' }, ev) === null, 'an unreadable until: dropped (not defaulted)');
  check(A.validateAnnounce({ ...good, until: '2026-12-01T00:00:00Z' }, ev) === null, 'until before from: dropped');
  check(A.validateAnnounce(good, null) === null, 'a top-level block with no until: dropped (nothing to end it)');
  check(A.validateAnnounce({ ...good, until: '2026-12-22T00:00:00Z' }, null).eventId === null, 'a top-level block has no event id');
  check(A.validateAnnounce('text', ev) === null && A.validateAnnounce([good], ev) === null, 'not an object: dropped');
}

console.log('Feed words are plain text:');
{
  const a = A.validateAnnounce({ ...good, title: '<img src=x onerror=alert(1)>Sun', body: 'a\u0000b\u0007c\r\nd' }, ev);
  check(a.title === '<img src=x onerror=alert(1)>Sun', 'markup in the title stays literal text (the renderer sets textContent)');
  check(a.body === 'abc\nd', 'control characters are removed, CRLF becomes a new line');
  const long = A.validateAnnounce({ ...good, title: 'x'.repeat(500), body: 'y'.repeat(5000), cta: 'z'.repeat(100) }, ev);
  check(long.title.length === A.LIMITS.title && long.body.length === A.LIMITS.body && long.cta.length === A.LIMITS.cta, 'title, body and cta are capped');
  check(A.validateAnnounce({ ...good, link: { label: 'Rules', url: 'javascript:alert(1)' } }, ev).link === null, 'a javascript: link is dropped');
  check(A.validateAnnounce({ ...good, link: { label: 'Rules', url: 'http://potacat.com/x' } }, ev).link === null, 'an http link is dropped (https only)');
  const l = A.validateAnnounce({ ...good, link: { label: 'Rules', url: 'https://potacat.com/x' } }, ev).link;
  check(l && l.url === 'https://potacat.com/x' && l.label === 'Rules', 'an https link is kept with its label');
  check(A.validateAnnounce({ ...good, link: { url: 'https://potacat.com/x' } }, ev).link.label === 'https://potacat.com/x', 'a link with no label shows its address');
}

console.log('collect, window, pick:');
{
  const top = { id: 'top-1', from: '2026-12-10T00:00:00Z', until: '2026-12-12T00:00:00Z', title: 'Top' };
  const list = A.collectAnnouncements([top, { id: 'bad' }], [{ ...ev, announce: good }, { id: 'x', announce: { ...good } }]);
  check(list.map((a) => a.id).join(',') === 'top-1,solstice-2026', 'top level first, then events; invalid dropped; a repeated id keeps its first copy');
  check(A.collectAnnouncements({ ...top }, []).length === 1, 'a single top-level object works as well as a list');
  check(A.collectAnnouncements(null, null).length === 0, 'no feed: nothing');
  const sol = list[1];
  check(!A.inWindow(sol, T('2026-12-15T23:59:59Z')), 'before from: not shown');
  check(A.inWindow(sol, T('2026-12-16T00:00:00Z')), 'at from: shown');
  check(A.inWindow(sol, T('2026-12-21T23:59:58Z')), 'during the event: shown');
  check(!A.inWindow(sol, T('2026-12-22T00:00:00Z')), 'after until: not shown');
  check(A.pickAnnouncement(list, {}, T('2026-12-11T00:00:00Z')).id === 'top-1', 'pick: the one in its window');
  check(A.pickAnnouncement(list, {}, T('2026-12-17T00:00:00Z')).id === 'solstice-2026', 'pick: the next one once the first has ended');
  check(A.pickAnnouncement(list, { 'solstice-2026': 1 }, T('2026-12-17T00:00:00Z')) === null, 'pick: a seen id never shows again');
  const both = A.collectAnnouncements([{ ...top, until: '2026-12-30T00:00:00Z' }], [{ ...ev, announce: good }]);
  check(A.pickAnnouncement(both, {}, T('2026-12-17T00:00:00Z')).id === 'top-1', 'two open at once: earliest from first');
  check(A.pickAnnouncement(both, { 'top-1': 1 }, T('2026-12-17T00:00:00Z')).id === 'solstice-2026', '...then the other, one at a time');
  check(A.currentAnnouncements(both, T('2026-12-17T00:00:00Z')).length === 2, 'current: every one in its window (the ECHOCAT relay)');
  check(A.announceUrls(A.collectAnnouncements(null, [{ ...ev, announce: { ...good, link: { url: 'https://a.example/' } } }])).join() === 'https://a.example/', 'announceUrls: the links, for the open-external gate');
}

console.log('POTACAT_EVENTS_URL:');
{
  const d = Src.resolveEventsFeedSource(undefined);
  check(d.kind === 'default' && d.url === 'https://potacat.com/events/active.json' && !d.preview, 'unset: the real feed');
  check(Src.resolveEventsFeedSource('   ').kind === 'default', 'blank: the real feed');
  const h = Src.resolveEventsFeedSource('https://example.com/feed.json');
  check(h.kind === 'https' && h.url === 'https://example.com/feed.json' && h.preview, 'an https URL: preview');
  const http = Src.resolveEventsFeedSource('http://example.com/feed.json');
  check(http.kind === 'default' && !http.preview && /https/.test(http.error), 'http: refused, real feed, with a reason');
  const ftp = Src.resolveEventsFeedSource('ftp://x/y');
  check(ftp.kind === 'default' && !!ftp.error, 'another scheme: refused');
  const cwd = path.resolve('/tmp/potacat-cwd');
  const rel = Src.resolveEventsFeedSource('docs/samples/x.json', cwd);
  check(rel.kind === 'file' && rel.file === path.resolve(cwd, 'docs/samples/x.json') && rel.preview, 'a relative path: read from the start folder');
  const abs = path.resolve('/data/feed.json');
  check(Src.resolveEventsFeedSource(abs, cwd).file === abs, 'an absolute path: as given');
  const fileUrl = require('url').pathToFileURL(abs).href;
  check(Src.resolveEventsFeedSource(fileUrl).file === abs, 'a file:// URL: its path');
  check(/PREVIEW/.test(Src.previewLogLine(h)) && /not read or written/.test(Src.previewLogLine(h)), 'the log line says a preview feed is in use and the cache is untouched');
  check(Src.previewLogLine(d) === '', 'no log line for the real feed');
}

console.log('The sample feeds validate:');
for (const f of ['solstice-2026-active.json', 'solstice-2026-preview.json']) {
  const data = JSON.parse(readSrc(path.join(__dirname, '..', 'docs', 'samples', f)));
  const problems = validateEventsCatalog(data, { feed: true });
  check(problems.length === 0, `${f}: ${problems.join('; ') || 'no problems'}`);
  const list = A.collectAnnouncements(data.announce, data.events);
  check(list.length === 1, `${f}: its announcement validates`);
}
{
  const bad = { schemaVersion: 1, updated: '2026-12-15', events: [{ ...JSON.parse(readSrc(path.join(__dirname, '..', 'docs', 'samples', 'solstice-2026-active.json'))).events[0], announce: { id: 'x', title: 'no from' } }] };
  check(validateEventsCatalog(bad, { feed: true }).some((p) => /announce/.test(p)), 'the feed validator reports a broken announce');
}

console.log('Wiring (source):');
{
  const main = readSrc(path.join(__dirname, '..', 'main.js'));
  check(!/https\.get\('https:\/\/potacat\.com\/events\/active\.json'/.test(main), 'the feed URL is no longer hard-coded at the fetch');
  check(/https\.get\(EVENTS_FEED_SOURCE\.url/.test(main), 'the fetch uses the resolved source');
  const apply = main.slice(main.indexOf('function applyEventsFeed('), main.indexOf('function fetchActiveEvents('));
  check(/if \(!EVENTS_FEED_SOURCE\.preview\) saveEventsCache/.test(apply), 'a preview feed is never written to the events cache');
  check(/EVENTS_FEED_SOURCE\.preview \? BUILTIN_EVENTS : loadEventsCache\(\)/.test(main), 'a preview feed never reads the events cache');
  check(/eventAnnouncements: _events\.announcements/.test(main), 'announcements ride the ECHOCAT settings blob');
  const answer = main.slice(main.indexOf('function answerEventAnnouncement('), main.indexOf('function answerEventAnnouncement(') + 900);
  check(/settings\.announceSeen\[id\] = Date\.now\(\)/.test(answer), 'an answer marks the id seen');
  const app = readSrc(path.join(__dirname, '..', 'renderer', 'app.js'));
  const show = app.slice(app.indexOf('function tryShowAnnounce('), app.indexOf('function tryShowAnnounce(') + 2200);
  check(show.length > 100 && !/innerHTML/.test(show), 'the dialog never uses innerHTML for feed words');
  check(/dlg\.onclose = \(\) => answer\('later'\)/.test(show), 'Esc counts as Not now (marks it seen)');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
