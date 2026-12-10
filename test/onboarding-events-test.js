// Anonymous onboarding events (lib/onboarding-events.js): the gate, once per
// install, the four-key body with nothing about the operator, one constant URL,
// fire-and-forget with a 5 s timeout and no retry, and main.js's thin glue.
'use strict';
const assert = require('assert');
const path = require('path');
const { EventEmitter } = require('events');
const { readSrc } = require('./_src');
const OE = require('../lib/onboarding-events');

let pass = 0, fail = 0;
const pending = [];
function t(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') { pending.push(r.then(() => { pass++; console.log('  ok ' + name); }, (err) => { fail++; console.log('  FAIL ' + name + '\n    ' + (err && err.stack || err)); })); return; }
    pass++; console.log('  ok ' + name);
  } catch (err) { fail++; console.log('  FAIL ' + name + '\n    ' + (err && err.stack || err)); }
}

const ID = '3f2a9c1e-5b7d-4e2f-9a10-0123456789ab';

function tracker(opts) {
  const o = Object.assign({ allowed: true }, opts || {});
  const sentStore = { v: o.sent };
  const posts = [];
  const tr = OE.createOnboardingEvents({
    allowed: () => o.allowed,
    getSent: () => sentStore.v,
    setSent: (v) => { sentStore.v = v; },
    getId: () => (o.id === undefined ? ID : o.id),
    version: () => '1.14.10',
    os: 'win32',
    post: (url, body) => { posts.push({ url, body }); return o.postResult || Promise.resolve(204); },
    now: () => 1000,
  });
  return { tr, posts, sentStore };
}

console.log('Anonymous onboarding events');

t('the five events and the one URL', () => {
  assert.deepStrictEqual(OE.EVENTS, ['first-run', 'cloud-shown', 'cloud-skipped', 'cloud-accepted', 'cloud-signin']);
  assert.deepStrictEqual(OE.RENDERER_EVENTS, ['cloud-shown', 'cloud-skipped', 'cloud-accepted', 'cloud-signin'], 'first-run is main\'s own');
  assert.strictEqual(OE.ONBOARDING_EVENTS_URL, 'https://api.potacat.com/v1/onboarding/events');
  assert.strictEqual(OE.TIMEOUT_MS, 5000);
});

t('sent only when usage statistics are allowed', () => {
  const { tr, posts, sentStore } = tracker({ allowed: false });
  assert.strictEqual(tr.track('cloud-shown'), 'not-allowed');
  assert.strictEqual(posts.length, 0);
  assert.strictEqual(sentStore.v, undefined, 'nothing remembered either');
});

t('each event at most once per install, remembered before the request goes out', () => {
  const { tr, posts, sentStore } = tracker({ postResult: Promise.resolve(401) });
  assert.strictEqual(tr.track('first-run'), 'sent');
  assert.deepStrictEqual(sentStore.v, { 'first-run': 1000 });
  assert.strictEqual(tr.track('first-run'), 'already', 'a 401 (route not deployed yet) still counts as done');
  assert.strictEqual(tr.track('cloud-shown'), 'sent');
  assert.strictEqual(posts.length, 2);
  // A resumed flow after a restart reads the same record.
  const again = tracker({ sent: sentStore.v });
  assert.strictEqual(again.tr.track('cloud-shown'), 'already');
  assert.strictEqual(again.posts.length, 0);
});

t('the body is exactly { id, version, os, event }: no callsign, email, grid or address', () => {
  const { tr, posts } = tracker();
  tr.track('cloud-accepted');
  assert.strictEqual(posts[0].url, OE.ONBOARDING_EVENTS_URL);
  assert.deepStrictEqual(posts[0].body, { id: ID, version: '1.14.10', os: 'win32', event: 'cloud-accepted' });
  assert.deepStrictEqual(Object.keys(posts[0].body), ['id', 'version', 'os', 'event']);
  const leak = OE.buildPayload({ id: ID, version: '1.14.10', os: 'win32', event: 'first-run', callsign: 'K1ABC', email: 'a@b.c', grid: 'FN20' });
  assert.deepStrictEqual(Object.keys(leak), ['id', 'version', 'os', 'event']);
});

t('unknown events, and an id that is not the random install id, are not sent', () => {
  const { tr, posts } = tracker();
  assert.strictEqual(tr.track('cloud-maybe'), 'unknown');
  const bad = tracker({ id: 'K1ABC' });
  assert.strictEqual(bad.tr.track('cloud-shown'), 'bad-payload');
  assert.strictEqual(posts.length + bad.posts.length, 0);
  assert.strictEqual(OE.buildPayload({ id: ID, version: '', os: 'win32', event: 'first-run' }), null);
  assert.strictEqual(OE.buildPayload({ id: ID, version: '1', os: 'Windows NT!', event: 'first-run' }).os, 'unknown');
});

t('a damaged sent record reads as nothing sent; markSent keeps the first time', () => {
  assert.deepStrictEqual(OE.normalizeSent('x'), {});
  assert.deepStrictEqual(OE.normalizeSent({ 'first-run': 'no', 'cloud-shown': 5, other: 9 }), { 'cloud-shown': 5 });
  assert.deepStrictEqual(OE.markSent({ 'cloud-shown': 5 }, 'cloud-shown', 9), { 'cloud-shown': 5 });
});

t('a post that throws or rejects never reaches the caller', () => {
  const sent = { v: undefined };
  const tr = OE.createOnboardingEvents({
    allowed: () => true, getSent: () => sent.v, setSent: (v) => { sent.v = v; },
    getId: () => ID, version: '1.0.0', os: 'linux',
    post: () => { throw new Error('boom'); },
  });
  assert.strictEqual(tr.track('cloud-skipped'), 'sent');
  const tr2 = OE.createOnboardingEvents({
    allowed: () => true, getSent: () => undefined, setSent: () => {},
    getId: () => ID, version: '1.0.0', os: 'linux',
    post: () => Promise.reject(new Error('offline')),
  });
  assert.strictEqual(tr2.track('cloud-skipped'), 'sent');
});

// A fake https module: one request, its options, and what the test makes it do.
function fakeHttps(behaviour) {
  const calls = [];
  return {
    calls,
    request(opts, cb) {
      const req = new EventEmitter();
      const call = { opts, written: '', destroyed: false };
      calls.push(call);
      req.write = (d) => { call.written += d; };
      req.destroy = () => { call.destroyed = true; };
      req.end = () => { setImmediate(() => behaviour(req, cb)); };
      return req;
    },
  };
}

t('postJson: one POST with a 5 s timeout; resolves with the status', async () => {
  const h = fakeHttps((req, cb) => cb({ statusCode: 204, resume() {} }));
  const r = await OE.postJson({ https: h, url: OE.ONBOARDING_EVENTS_URL, body: { a: 1 } });
  assert.strictEqual(r, 204);
  assert.strictEqual(h.calls.length, 1);
  assert.strictEqual(h.calls[0].opts.hostname, 'api.potacat.com');
  assert.strictEqual(h.calls[0].opts.path, '/v1/onboarding/events');
  assert.strictEqual(h.calls[0].opts.method, 'POST');
  assert.strictEqual(h.calls[0].opts.timeout, 5000);
  assert.strictEqual(h.calls[0].written, '{"a":1}');
});

t('postJson: a timeout destroys the request and resolves; no second try', async () => {
  const h = fakeHttps((req) => req.emit('timeout'));
  const r = await OE.postJson({ https: h, url: OE.ONBOARDING_EVENTS_URL, body: {} });
  assert.strictEqual(r, 'timeout');
  assert.strictEqual(h.calls[0].destroyed, true);
  assert.strictEqual(h.calls.length, 1);
});

t('postJson: a network error resolves, never rejects', async () => {
  const h = fakeHttps((req) => req.emit('error', new Error('ENOTFOUND')));
  assert.strictEqual(await OE.postJson({ https: h, url: OE.ONBOARDING_EVENTS_URL, body: {} }), 'error');
  assert.strictEqual(await OE.postJson({ https: null, url: OE.ONBOARDING_EVENTS_URL, body: {} }), 'error');
});

console.log('main.js glue');
const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
const preload = readSrc(path.join(__dirname, '..', 'preload.js'));

t('the tracker is gated by telemetryAllowed and uses the existing random id', () => {
  const i = main.indexOf('const onboardingEvents = OnboardingEvents.createOnboardingEvents({');
  assert.ok(i > 0);
  const block = main.slice(i, main.indexOf('\n});', i));
  assert.ok(/allowed: telemetryAllowed,/.test(block));
  assert.ok(/settings\.telemetryId/.test(block) && /generateTelemetryId\(\)/.test(block));
  assert.ok(/os: process\.platform/.test(block));
  assert.ok(/postJson\(\{ https: require\('https'\), url, body \}\)/.test(block));
  assert.ok(!/myCallsign|grid|email|cloudUser/.test(block), 'nothing about the operator');
});

t('first-run is sent from the save that turns firstRun false, not on request', () => {
  assert.ok(/const _wasFirstRun = !!settings\.firstRun;/.test(main));
  assert.ok(/if \(_wasFirstRun && !settings\.firstRun\) onboardingEvents\.track\('first-run'\);/.test(main));
  assert.ok(/ipcMain\.on\('onboarding-event', \(_e, event\) => \{\n\s*if \(OnboardingEvents\.RENDERER_EVENTS\.includes\(event\)\) onboardingEvents\.track\(event\);/.test(main));
  assert.ok(/onboardingEvent: \(event\) => ipcRenderer\.send\('onboarding-event', event\)/.test(preload));
});

t('the sent record is machine-scoped; the URL is written only in the lib', () => {
  const g = main.slice(main.indexOf('const GLOBAL_KEYS = new Set(['), main.indexOf(']);', main.indexOf('const GLOBAL_KEYS = new Set([')));
  assert.ok(/'onboardingEventsSent',/.test(g));
  assert.ok(!/v1\/onboarding\/events/.test(main), 'one constant, in lib/onboarding-events.js');
});

Promise.all(pending).then(() => {
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
