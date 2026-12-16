// Cloud announcements (lib/cloud-announcements.js): GET /v1/announcements,
// hourly, shown once per device in the events feed's announce dialog. Parse,
// ETag/304, audience, window, seen-once across restarts, the cloud: namespace,
// the token only to Cloud's own URL, failure quietness, and the main.js wiring.
// Run: node test/cloud-announcements-test.js
'use strict';
const path = require('path');
const C = require('../lib/cloud-announcements');
const A = require('../lib/event-announce');
const { readSrc } = require('./_src');

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { passed++; console.log(`  ok   ${label}`); }
  else { failed++; console.error(`  FAIL ${label}`); }
}

const item = (over) => ({
  id: 'cloud-1', from: '2026-12-16T00:00:00Z', until: '2026-12-22T00:00:00Z',
  title: 'Solstice on Monday', body: 'Line one\nLine two',
  link: { label: 'Rules', url: 'https://potacat.com/solstice' },
  cta: null, audience: 'desktop', eventId: null, test: false, ...over,
});
const T_IN = Date.parse('2026-12-18T12:00:00Z');

async function main() {
  console.log('Parse:');
  {
    const list = C.parseAnnouncements({ announcements: [item(), item({ id: 'cloud-2', audience: 'both', cta: 'Count me in', test: true, extra: 'ignored' })] });
    check(list.length === 2, 'desktop and both are kept');
    check(list[0].id === 'cloud:cloud-1' && list[0].cloudId === 'cloud-1', 'the seen-store id is namespaced cloud:<id>');
    check(list[0].cta === 'OK', 'cta null: the default button word');
    check(list[1].cta === 'Count me in' && list[1].test === true, 'cta and test carried');
    check(list[0].test === false, 'test defaults to false');
    check(list[0].link && list[0].link.url === 'https://potacat.com/solstice', 'the link object is read');
    check(!('extra' in list[1]), 'unknown fields are ignored');
    check(list[0].body === 'Line one\nLine two', 'body newlines kept, plain text');
    check(C.parseAnnouncements({}) === null && C.parseAnnouncements(null) === null && C.parseAnnouncements({ announcements: {} }) === null, 'not the agreed shape: null');
    const bad = C.parseAnnouncements({ announcements: [
      item({ id: 'has space' }), item({ id: 'cloud-3', title: '' }), item({ id: 'cloud-4', from: 'soon' }),
      item({ id: 'cloud-5', until: undefined }), item({ id: 'cloud-6', link: { label: 'x', url: 'http://plain.example' } }),
      null, 'text', item({ id: 'cloud-1' }), item({ id: 'cloud-1', title: 'dupe' }),
    ] });
    check(bad.length === 2, 'invalid items dropped, a repeated id keeps its first copy');
    check(bad.find((a) => a.cloudId === 'cloud-6').link === null, 'an http link is dropped (https only)');
    check(bad.find((a) => a.cloudId === 'cloud-1').title === 'Solstice on Monday', 'first copy of a repeated id wins');
    const html = C.parseAnnouncements({ announcements: [item({ title: '<b>bold</b>' })] });
    check(html[0].title === '<b>bold</b>', 'markup is kept as text (the dialog sets textContent)');
  }

  console.log('Audience:');
  {
    const list = C.parseAnnouncements({ announcements: [item({ id: 'p', audience: 'phone' }), item({ id: 'x', audience: 'tv' }), item({ id: 'n', audience: undefined }), item({ id: 'd' })] });
    check(list.length === 1 && list[0].cloudId === 'd', 'phone, unknown and missing audiences are skipped');
  }

  console.log('Window and seen-once:');
  {
    const list = C.parseAnnouncements({ announcements: [item(), item({ id: 'cloud-2', from: '2026-12-17T00:00:00Z' })] });
    check(A.pickAnnouncement(list, {}, Date.parse('2026-12-15T00:00:00Z')) === null, 'before from: not shown');
    check(A.pickAnnouncement(list, {}, Date.parse('2026-12-22T00:00:00Z')) === null, 'at until: not shown');
    check(A.pickAnnouncement(list, {}, T_IN).id === 'cloud:cloud-1', 'inside: the earliest first, one at a time');
    // seen-once across restarts: settings.announceSeen survives as JSON.
    const seen = JSON.parse(JSON.stringify({ 'cloud:cloud-1': T_IN }));
    check(A.pickAnnouncement(list, seen, T_IN).id === 'cloud:cloud-2', 'the next one follows the answered one');
    seen['cloud:cloud-2'] = T_IN;
    const reloaded = JSON.parse(JSON.stringify(seen));
    check(A.pickAnnouncement(list, reloaded, T_IN) === null, 'after a restart both stay seen');
    // A feed announcement with the bare id is not marked seen by the cloud one.
    check(!reloaded['cloud-1'], 'namespace: a feed id "cloud-1" is not the Cloud one');
    check(C.isCloudId('cloud:cloud-1') && !C.isCloudId('cloud-1'), 'isCloudId reads the namespace');
    check(!/^[A-Za-z0-9._-]{1,80}$/.test('cloud:x'), 'a feed id can never contain the colon');
    const testToLive = C.parseAnnouncements({ announcements: [item({ test: false })] });
    check(A.pickAnnouncement(testToLive, { 'cloud:cloud-1': T_IN }, T_IN) === null, 'a test item that goes live keeps its id: not shown twice');
  }

  console.log('Event link:');
  {
    const list = C.parseAnnouncements({ announcements: [item({ eventId: 'solstice-2026' }), item({ id: 'cloud-2', eventId: 'solstice-2026', cta: 'Join' })] });
    check(list[0].cta === A.DEFAULT_CTA_EVENT, 'an event item with no cta: "Track this event"');
    const known = C.linkEvents(list, ['solstice-2026']);
    check(known[0].eventId === 'solstice-2026', 'a known event stays linked');
    const unknown = C.linkEvents(list, ['other']);
    check(unknown[0].eventId === null && unknown[0].cta === A.DEFAULT_CTA_PLAIN, 'an unknown event: a plain notice with "OK"');
    check(unknown[1].cta === 'Join', 'Cloud\'s own word stays');
  }

  console.log('Request headers and the token:');
  {
    const h = C.requestHeaders({ url: C.DEFAULT_URL, etag: 'W/"abc"', version: '1.14.10', token: 'tok' });
    check(h['User-Agent'] === 'POTACAT/1.14.10', 'User-Agent POTACAT/<version>');
    check(h['If-None-Match'] === 'W/"abc"', 'If-None-Match carries the last ETag');
    check(h.Authorization === 'Bearer tok', 'signed in, Cloud URL: Bearer token');
    check(!('Authorization' in C.requestHeaders({ url: C.DEFAULT_URL, version: '1' })), 'signed out: no Authorization');
    check(!('If-None-Match' in C.requestHeaders({ url: C.DEFAULT_URL })), 'no ETag yet: no If-None-Match');
    for (const url of ['https://example.com/v1/announcements', 'https://api.potacat.com/v1/announcements?x=1', 'https://api.potacat.com.evil.test/v1/announcements', 'http://api.potacat.com/v1/announcements', 'https://API.potacat.com/v1/announcements']) {
      check(!('Authorization' in C.requestHeaders({ url, token: 'tok' })), `never a token to ${url}`);
    }
    check(Object.keys(h).sort().join(',') === 'Accept,Authorization,If-None-Match,User-Agent', 'no other header (no device id)');
  }

  console.log('Source (POTACAT_ANNOUNCEMENTS_URL):');
  {
    const d = C.resolveSource(undefined, '/x');
    check(d.kind === 'default' && d.url === C.DEFAULT_URL && !d.preview, 'unset: Cloud');
    const h = C.resolveSource('https://preview.example/a.json');
    check(h.kind === 'https' && h.preview, 'an https URL: preview');
    check(/PREVIEW/.test(C.previewLogLine(h)) && C.previewLogLine(d) === '', 'one log line for a preview only');
    const f = C.resolveSource('docs/samples/cloud-announcements-preview.json', path.join(__dirname, '..'));
    check(f.kind === 'file' && f.preview, 'a plain path: file preview');
    const bad = C.resolveSource('http://plain.example/a.json');
    check(bad.kind === 'default' && /POTACAT_ANNOUNCEMENTS_URL/.test(bad.error), 'http is refused, Cloud used, with the reason');
  }

  console.log('Poller: ETag, 304, failures:');
  {
    const calls = [];
    const logs = [];
    let lists = 0;
    let next = [];
    const resp = (status, body, etag) => ({ status, headers: { get: (k) => (k === 'etag' ? etag || null : null) }, text: async () => body });
    const fetch = async (url, opts) => { calls.push({ url, headers: opts.headers, signal: opts.signal }); const r = next.shift(); if (r instanceof Error) throw r; return r; };
    let token = null;
    const p = C.createPoller({ source: C.resolveSource(undefined), fetch, readFile: async () => '', getToken: () => token, version: '9.9.9', log: (l) => logs.push(l), onList: () => { lists++; } });

    next.push(resp(200, JSON.stringify({ announcements: [item()] }), '"e1"'));
    check(await p.pollOnce() === 'updated' && p.list().length === 1 && lists === 1, '200: list updated, shown');
    check(!('If-None-Match' in calls[0].headers) && !('Authorization' in calls[0].headers), 'first poll signed out: no ETag, no token');
    check(calls[0].signal instanceof AbortSignal, 'a timeout signal is attached');
    token = 'tok';
    next.push(resp(304, '', null));
    check(await p.pollOnce() === 'unchanged' && p.list().length === 1 && lists === 1, '304: unchanged, list kept, nothing re-shown');
    check(calls[1].headers['If-None-Match'] === '"e1"' && calls[1].headers.Authorization === 'Bearer tok', 'next poll: ETag and token');

    next.push(resp(500, 'oops'), resp(200, 'not json'), new Error('getaddrinfo ENOTFOUND'), Object.assign(new Error('t'), { name: 'TimeoutError' }), resp(200, '{"nope":1}'));
    for (let i = 0; i < 5; i++) await p.pollOnce();
    check(logs.length === 1 && /trying again in an hour/.test(logs[0]), 'five failures in a row: one log line');
    check(p.failStreak() === 5 && p.list().length === 1 && p.etag() === '"e1"', 'failures keep the last list and ETag');
    next.push(resp(304, '', null));
    await p.pollOnce();
    check(p.failStreak() === 0 && logs.length === 2, 'a success ends the streak (one line)');
    next.push(resp(404, ''));
    await p.pollOnce();
    check(logs.length === 3, 'a new streak gets its one line');
    next.push(resp(200, JSON.stringify({ announcements: [] }), '"e2"'));
    await p.pollOnce();
    check(p.list().length === 0 && p.etag() === '"e2"', 'an empty list clears it');

    // A preview is never sent the token.
    const pc = [];
    const pv = C.createPoller({ source: C.resolveSource('https://preview.example/a.json'), fetch: async (url, o) => { pc.push(o.headers); return resp(200, '{"announcements":[]}', null); }, readFile: async () => '', getToken: () => 'tok', version: '1' });
    await pv.pollOnce();
    check(!('Authorization' in pc[0]), 'an https preview gets no token');
    let fetched = false;
    const fp = C.createPoller({ source: C.resolveSource('docs/samples/cloud-announcements-preview.json', path.join(__dirname, '..')), fetch: async () => { fetched = true; }, readFile: async (f) => readSrc(f), getToken: () => 'tok' });
    check(await fp.pollOnce() === 'updated' && !fetched, 'a file preview is read from disk, no request');
  }

  console.log('The sample file:');
  {
    const data = JSON.parse(readSrc(path.join(__dirname, '..', 'docs', 'samples', 'cloud-announcements-preview.json')));
    const list = C.parseAnnouncements(data);
    check(list.length === 2 && list[0].test === true && list[1].test === false, 'two desktop items, the first a test; the phone one skipped');
  }

  console.log('Wiring (source):');
  {
    const main = readSrc(path.join(__dirname, '..', 'main.js'));
    check(/CloudAnnounce\.resolveSource\(process\.env\.POTACAT_ANNOUNCEMENTS_URL/.test(main), 'the source comes from POTACAT_ANNOUNCEMENTS_URL');
    check(/setTimeout\(pollCloudAnnouncements, CloudAnnounce\.FIRST_POLL_MS\)/.test(main) && /setInterval\(pollCloudAnnouncements, CloudAnnounce\.POLL_EVERY_MS\)/.test(main), 'polled after a delay, then hourly');
    check(C.FIRST_POLL_MS >= 20000 && C.POLL_EVERY_MS === 3600000 && C.TIMEOUT_MS === 10000, 'delays: launch delay, hourly, 10 s timeout');
    const on = main.slice(main.indexOf('function cloudAnnouncementsOn('), main.indexOf('function cloudAnnouncementsOn(') + 200);
    check(/settings\.cloudAnnouncements !== false/.test(on) && /!isRemoteMode\(\)/.test(on), 'default on; off in remote-client mode');
    const poll = main.slice(main.indexOf('function pollCloudAnnouncements('), main.indexOf('function pushEventAnnouncement('));
    check(/if \(!cloudAnnouncementsOn\(\)\) return;/.test(poll), 'the poll stops when off');
    check(/getToken: \(\) => \(settings && settings\.cloudAccessToken\)/.test(poll), 'the token is the one sync uses');
    const push = main.slice(main.indexOf('function pushEventAnnouncement('), main.indexOf('function pushEventAnnouncement(') + 300);
    check(/pickAnnouncement\(shownAnnouncements\(\)/.test(push), 'the dialog picks from feed + Cloud');
    const answer = main.slice(main.indexOf('function answerEventAnnouncement('), main.indexOf('function answerEventAnnouncement(') + 200);
    check(/shownAnnouncements\(\)\.find/.test(answer), 'an answer to a Cloud item is marked seen like a feed one');
    const cat = main.slice(main.indexOf('function buildEventCatalogPayload('), main.indexOf('function eventAnnouncements('));
    check(/currentAnnouncements\(eventAnnouncements\(\)/.test(cat) && !/shownAnnouncements/.test(cat), 'Cloud items are not relayed to ECHOCAT');
    check(/announceUrls\(shownAnnouncements\(\)\)/.test(main), 'a Cloud link may open in the system browser');
    check(/if \(partial\) delete partial\.cloudAnnouncements;/.test(main), 'a device cannot change the setting');
    const app = readSrc(path.join(__dirname, '..', 'renderer', 'app.js'));
    check(/'set-cloud-announcements'\)\.checked = s\.cloudAnnouncements !== false/.test(app), 'the Settings box shows default on');
    check(/cloudAnnouncements: document\.getElementById\('set-cloud-announcements'\)\.checked/.test(app), 'the Settings box is saved');
    check(/'event-announce-test'\)\.classList\.toggle\('hidden', a\.test !== true\)/.test(app), 'a test item shows the Test label');
    const html = readSrc(path.join(__dirname, '..', 'renderer', 'index.html'));
    check(/id="set-cloud-announcements"/.test(html) && /id="event-announce-test"[^>]*>Test</.test(html), 'the checkbox and the label exist');
    const secrets = readSrc(path.join(__dirname, '..', 'lib', 'settings-secrets.js'));
    check(!/cloudAnnouncements/.test(secrets), 'the setting is not a secret');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
