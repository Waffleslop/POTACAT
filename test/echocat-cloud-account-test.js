#!/usr/bin/env node
'use strict';
// main/echocat-cloud-account.js, started with a server, an account and settings of the test's own. Nothing goes out.
const assert = require('assert');
const { EventEmitter } = require('events');
const { ownedValue } = require('../lib/owned-value');

let pass = 0, fail = 0;
const tests = [], test = (name, fn) => tests.push([name, fn]);

function start(settings = {}) {
  const t = { did: [], answer: {}, settingsOwner: ownedValue(null), tunnelOwner: ownedValue(null) };
  const does = (name, value) => (...a) => { t.did.push([name, ...a]); const v = t.answer[name] === undefined ? value : t.answer[name]; if (v instanceof Error) throw v; return v; };
  t.sync = { _post: async (...a) => does('post', {})(...a), _authedRequest: async (...a) => does('authed', { ok: 1 })(...a), verifySubscription: async () => does('verify', 'verified')() };
  t.ipc = { getCloudSync: () => t.sync, cloudSessionChanged: does('session'), refreshSubscription: async (w) => does('refresh', null)(w), cachedSubscription: () => 'cached', checkoutState: () => 'idle',
    pendingStatus: () => ({ pendingChanges: 4 }), startCheckout: async (...a) => does('checkout', { url: 'u' })(...a), portalUrl: async () => ({ url: 'p' }), syncNow: async () => does('sync', { synced: 1 })(), uploadFullLog: async () => does('upload', { sent: 2 })() };
  t.server = new EventEmitter();
  t.use = (s) => { t.settings = s; t.settingsOwner.set(s); };
  t.use(settings);
  require('../main/echocat-cloud-account')({
    onRemoteServer: (fn) => { fn(t.server); t.attach = fn; }, settingsOwner: t.settingsOwner, tunnelOwner: t.tunnelOwner, saveSettings: (s) => t.did.push(['saved', s === t.settings, { ...s }]),
    sendCatLog() {}, getCloudIpc: () => t.ipc, teardownCloudDeviceHeartbeat: does('heartbeat off'), localQsoCount: () => 12,
  });
  t.ask = (event, ...a) => { t.did.length = 0; return new Promise((done) => { assert.strictEqual(t.server.listenerCount(event), 1, event); t.server.emit(event, ...a, done); }); };
  t.names = () => t.did.map((x) => x[0]);
  return t;
}
const EVENTS = ['cloud-tunnel-enable', 'cloud-login', 'cloud-register', 'cloud-logout', 'cloud-get-status', 'cloud-stripe-checkout', 'cloud-stripe-portal', 'cloud-sync-now', 'cloud-bulk-upload', 'cloud-verify-subscription', 'cloud-save-bmac-email'];
const session = { accessToken: 'a', refreshToken: 'r', user: { callsign: 'N0CALL' } };

test('each message has one answer', () => assert.deepStrictEqual(start().server.eventNames().sort(), EVENTS.slice().sort()));
test('sign in: this computer keeps its id, the session is saved before the account is told', async () => {
  const t = start({ cloudDeviceId: 'pc' });
  t.answer.post = session;
  assert.deepStrictEqual(await t.ask('cloud-login', { email: 'e', password: 'w' }), { success: true, user: session.user });
  assert.deepStrictEqual(t.did[0], ['post', '/v1/auth/login', { email: 'e', password: 'w', deviceId: 'pc' }, true]);
  assert.deepStrictEqual(t.did[1], ['saved', true, { cloudDeviceId: 'pc', cloudAccessToken: 'a', cloudRefreshToken: 'r', cloudUser: session.user }]);
  assert.deepStrictEqual(t.did[2], ['session', 'signin']);
  assert.ok(!('cloudSyncEnabled' in t.settings), 'signing in does not turn sync on');
});
test('sign in on a computer without an id: it gets one, and keeps it', async () => {
  const t = start();
  t.answer.post = session;
  await t.ask('cloud-login', { email: 'e', password: 'w' });
  const id = t.settings.cloudDeviceId;
  assert.deepStrictEqual([t.names(), t.did[1][2].deviceId], [['saved', 'post', 'saved', 'session'], id]);
  assert.match(id, /^[0-9a-f-]{36}$/);
  await t.ask('cloud-login', { email: 'e', password: 'w' });
  assert.strictEqual(t.settings.cloudDeviceId, id);
});
test('ECHOCAT off and on again: the new server answers, each message once', async () => {
  const t = start({ cloudAccessToken: 'a' });
  t.server = new EventEmitter(); t.attach(t.server);
  assert.deepStrictEqual(t.server.eventNames().sort(), EVENTS.slice().sort());
  assert.strictEqual((await t.ask('cloud-get-status')).loggedIn, true);
});
test('sign in refused: the reason goes back, nothing is changed', async () => {
  const t = start({ cloudDeviceId: 'pc' });
  t.answer.post = new Error('Wrong password');
  assert.deepStrictEqual(await t.ask('cloud-login', {}), { error: 'Wrong password' });
  assert.deepStrictEqual([t.names(), t.settings], [['post'], { cloudDeviceId: 'pc' }]);
});
test('a new account: a computer without an id gets one, and sync is on', async () => {
  const t = start();
  t.answer.post = session;
  await t.ask('cloud-register', { email: 'e', password: 'w', callsign: 'N0CALL' });
  assert.deepStrictEqual(t.names(), ['saved', 'post', 'saved', 'session']);
  const [, url, body] = t.did[1];
  assert.match(body.deviceId, /^[0-9a-f-]{36}$/);
  assert.deepStrictEqual([url, body], ['/v1/auth/register', { email: 'e', password: 'w', callsign: 'N0CALL', displayName: 'N0CALL', deviceId: t.settings.cloudDeviceId, signup: { client: 'echocat-device', entry: 'settings' } }]);
  assert.deepStrictEqual([t.settings.cloudSyncEnabled, t.settings.cloudAccessToken, t.did[3][1]], [true, 'a', 'register']);
});
test('sign out: the session goes here even when the server cannot be told', async () => {
  const t = start({ cloudAccessToken: 'a', cloudRefreshToken: 'r', cloudUser: {}, cloudLastSyncTimestamp: 1, cloudLastSyncAt: 2, cloudDeviceId: 'pc' });
  t.answer.post = new Error('no network');
  assert.deepStrictEqual(await t.ask('cloud-logout'), { success: true });
  assert.deepStrictEqual(t.names(), ['heartbeat off', 'post', 'saved', 'session']);
  assert.deepStrictEqual([t.did[1].slice(1), t.did[3][1]], [['/v1/auth/logout', { refreshToken: 'r' }, true], 'signout']);
  assert.deepStrictEqual(t.settings, { cloudAccessToken: null, cloudRefreshToken: null, cloudUser: null, cloudLastSyncTimestamp: null, cloudLastSyncAt: null, cloudDeviceId: 'pc' });
  t.ipc = null;
  assert.deepStrictEqual([await t.ask('cloud-logout'), t.names()], [{ success: true }, ['heartbeat off', 'saved']], 'no session: nothing to tell the server');
});
test('status: signed out says only that; signed in, the live subscription or the kept one', async () => {
  const t = start();
  assert.deepStrictEqual(await t.ask('cloud-get-status'), { loggedIn: false });
  t.use({ cloudAccessToken: 'a', cloudUser: 'me', cloudLastSyncAt: 5, cloudTotalQsos: 0 });
  assert.deepStrictEqual(await t.ask('cloud-get-status'), { loggedIn: true, user: 'me', subscription: 'cached', localQsos: 12, checkout: 'idle', lastSyncAt: 5, pendingChanges: 4, sync: { totalQsos: 0, deviceCount: null } });
  assert.deepStrictEqual(t.did, [['refresh', 'web-status']]);
  t.answer.refresh = 'live';
  assert.strictEqual((await t.ask('cloud-get-status')).subscription, 'live');
  t.ipc = null;
  const s = await t.ask('cloud-get-status');
  assert.deepStrictEqual([s.subscription, s.checkout, s.pendingChanges], [null, null, 0]);
});
test('sync, upload, paying and the subscription go to the account; the device opens the page itself', async () => {
  const t = start({});
  assert.deepStrictEqual([await t.ask('cloud-sync-now'), t.did], [{ synced: 1 }, [['sync']]]);
  assert.deepStrictEqual([await t.ask('cloud-bulk-upload'), t.did], [{ sent: 2 }, [['upload']]]);
  assert.strictEqual(await t.ask('cloud-verify-subscription'), 'verified');
  assert.deepStrictEqual(await t.ask('cloud-stripe-portal'), { url: 'p' });
  await t.ask('cloud-stripe-checkout', { plan: 'yearly' });
  assert.deepStrictEqual(t.did, [['checkout', 'yearly', 'echocat', { noOpen: true }]]);
  await t.ask('cloud-save-bmac-email', 'e');
  assert.deepStrictEqual(t.did, [['saved', true, { cloudBmacEmail: 'e' }], ['authed', 'POST', '/v1/subscription/set-bmac-email', { bmacEmail: 'e' }]]);
});
test('before the account is ready: said, and nothing is saved', async () => {
  const t = start();
  t.ipc = null;
  for (const event of ['cloud-login', 'cloud-register', 'cloud-stripe-checkout', 'cloud-sync-now', 'cloud-bulk-upload', 'cloud-save-bmac-email'])
    assert.deepStrictEqual([await t.ask(event, {}), t.did], [{ error: 'Cloud not initialized' }, []], event);
  for (const event of ['cloud-stripe-portal', 'cloud-verify-subscription']) assert.deepStrictEqual(await t.ask(event), { error: 'Cloud not initialized' }, event);
});
test('the tunnel: turned on only when ready, signed in and paid for; an address that is gone is asked for again', async () => {
  const paid = { status: 'active', active: true, plan: 'monthly' }, t = start(), on = [];
  const why = async () => (await t.ask('cloud-tunnel-enable')).error;
  assert.strictEqual(await why(), 'not_ready');
  let state = { enabled: false };
  t.tunnelOwner.set({ getState: () => state, enable: async (o) => { on.push(o); return { enabled: true }; } });
  assert.strictEqual(await why(), 'signed_out');
  t.use({ cloudAccessToken: 'a' });
  assert.strictEqual(await why(), 'no_access');
  t.use({ cloudAccessToken: 'a', cloudSubscriptionCache: paid, cloudTunnelUserOff: true });
  assert.deepStrictEqual([await t.ask('cloud-tunnel-enable'), on, t.names(), 'cloudTunnelUserOff' in t.settings], [{ ok: true }, [{}], ['saved'], false]);
  state = { enabled: true };
  assert.deepStrictEqual([await t.ask('cloud-tunnel-enable'), on.length], [{ ok: true }, 1]);
  state = { enabled: true, addressGone: true };
  assert.deepStrictEqual([await t.ask('cloud-tunnel-enable'), on.length, t.names()], [{ ok: true }, 2, []]);
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message).slice(0, 900)); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
