#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// #1386: POTACAT Cloud removes a shack's address (Cloud access ended, or the
// address was removed) and /status answers with a null tunnelId. The card said
// "Reconnecting…" for good, kept the old address, and gave no
// reason. Nothing asks for a new address but the operator. The real CloudTunnelManager
// against a fake Cloud. Run: node test/cloud-tunnel-address-gone-test.js
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { CloudTunnelManager, ADDRESS_GONE_TEXT, ACCESS_BACK_TEXT } = require('../lib/cloud-tunnel');

const queue = [];
const test = (name, fn) => queue.push([name, fn]);

const LIVE = { healthy: true, cloudHost: 'n0call.potacat.com', tunnelId: 't1' };
const DOWN = { healthy: false, cloudHost: 'n0call.potacat.com', tunnelId: 't1', cfStatus: 'down' };
const GONE = { healthy: false, cloudHost: null, tunnelId: null, createdAt: null };

function shack() {
  const cloud = { status: LIVE, provisions: 0, refuse: null, next: { tunnelToken: 'tok1', cloudHost: 'n0call.potacat.com', tunnelId: 't1' }, onStatus: null, onProvision: null, onClaim: null, calls: [] };
  const sync = {
    async _authedRequest(method, url) {
      cloud.calls.push(url.split('?')[0].split('/').pop());
      if (url.includes('/status')) { const s = cloud.status; if (cloud.onStatus) await cloud.onStatus(); return s; }
      if (url.endsWith('/provision')) { cloud.provisions++; if (cloud.onProvision) await cloud.onProvision(); if (cloud.refuse) throw cloud.refuse; return cloud.next; }
      if (method === 'POST' && url.endsWith('/claim') && cloud.onClaim) await cloud.onClaim();
      return { ok: true, connectors: [] };
    },
  };
  const children = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-gone-'));
  const m = new CloudTunnelManager({
    userDataPath: dir, getCloudSync: () => sync, getCloudflaredPath: () => 'cloudflared-fake',
    getDeviceInfo: () => ({ deviceId: 'd1', name: 'SHACK' }), claimPollMs: 1e6,
    spawn: () => {
      const c = new EventEmitter();
      c.stderr = new EventEmitter(); c.stdout = new EventEmitter();
      c.kill = () => { c.killed = true; };
      children.push(c);
      return c;
    },
  });
  m.startHealthCheck = () => {}; // each test runs the check itself
  return { m, cloud, dir, running: () => children.filter((c) => !c.killed).length, end: () => { m.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
async function liveShack() {
  const s = shack();
  await s.m.enable();
  await s.m._checkOnce();
  assert.strictEqual(s.m.getState().status, 'live');
  return s;
}

test('the address is gone: the card says why, drops the old address and stops the connector', async () => {
  const s = await liveShack();
  const seen = [];
  s.m.on('change', (st) => seen.push(st));
  s.cloud.status = GONE;
  await s.m._checkOnce();
  const st = s.m.getState();
  assert.strictEqual(st.status, 'error', 'not "Reconnecting…"');
  assert.strictEqual(st.lastError, ADDRESS_GONE_TEXT);
  assert.strictEqual(st.addressGone, true);
  assert.strictEqual(st.cloudHost, '', 'the old address is off the screen');
  assert.strictEqual(s.m.getCloudHost(), '', 'and out of the pairing code');
  assert.strictEqual(s.running(), 0);
  assert.strictEqual(seen[seen.length - 1].lastError, ADDRESS_GONE_TEXT, 'the card is told');
  await s.m._checkOnce();
  assert.strictEqual(s.running(), 0, 'the next check does not start it again');
  s.end();
});

test('nothing asks for a new address by itself: it may have been removed on purpose', async () => {
  const s = await liveShack();
  s.cloud.status = GONE;
  await s.m._checkOnce(); await s.m._checkOnce();
  assert.strictEqual(s.cloud.provisions, 1, 'only the first enable');
  s.end();
});

test('access returns: the card says so and what to press; only the press asks for a new address', async () => {
  const s = await liveShack();
  const seen = [];
  s.cloud.status = GONE;
  await s.m._checkOnce();
  s.m.on('change', (st) => seen.push(st.lastError));
  await s.m.accessReturned();
  assert.deepStrictEqual(seen, [ACCESS_BACK_TEXT], 'the card is told');
  await s.m._checkOnce();
  assert.deepStrictEqual([s.m.getState().status, s.m.getState().lastError], ['error', ACCESS_BACK_TEXT], 'and it stays');
  assert.strictEqual(s.cloud.provisions, 1, 'nothing asked for one');
  s.cloud.next = { tunnelToken: 'tok2', cloudHost: 'n0call.potacat.com', tunnelId: 't2' };
  await s.m.enable();
  s.cloud.status = { ...LIVE, tunnelId: 't2' };
  await s.m._checkOnce();
  const st = s.m.getState();
  assert.deepStrictEqual([st.status, st.addressGone, st.cloudHost, st.tunnelId, st.lastError], ['live', false, 'n0call.potacat.com', 't2', '']);
  assert.strictEqual(s.running(), 1);
  s.end();
});

test('access returns before the check has seen the address gone: the card says access is back', async () => {
  const s = await liveShack();
  s.cloud.status = GONE;
  await s.m.accessReturned();
  assert.strictEqual(s.m.getState().lastError, ACCESS_BACK_TEXT);
  assert.strictEqual(s.cloud.provisions, 1);
  s.end();
});

test('access returns while the tunnel is only down: an address removed later is not asked for', async () => {
  const s = await liveShack();
  s.cloud.status = DOWN;
  await s.m.accessReturned();
  assert.deepStrictEqual([s.m.getState().status, s.m.getState().lastError], ['reconnecting', '']);
  s.cloud.status = GONE;
  await s.m._checkOnce(); await s.m._checkOnce();
  assert.strictEqual(s.cloud.provisions, 1);
  assert.strictEqual(s.m.getState().lastError, ADDRESS_GONE_TEXT);
  s.end();
});

test('turned off while the new address is on its way: it stays off and the address is given back', async () => {
  for (const first of [true, false]) { // the very first Turn on, and one after the address had gone
    const s = first ? shack() : await liveShack();
    if (!first) { s.cloud.status = GONE; await s.m._checkOnce(); }
    s.cloud.next = { tunnelToken: 'tok2', cloudHost: 'n0call.potacat.com', tunnelId: 't2' };
    s.cloud.onProvision = async () => { await s.m.disable(); s.cloud.calls = []; };
    const st = await s.m.enable();
    assert.deepStrictEqual([st.enabled, st.status, st.lastError, s.running()], [false, 'off', '', 0]);
    assert.strictEqual(s.m.getCloudHost(), '');
    assert.strictEqual(s.m.launcherCredentials(), null);
    assert.ok(!fs.existsSync(path.join(s.dir, 'cloud-tunnel.json')), 'nor on at the next start');
    assert.deepStrictEqual(s.cloud.calls, ['release', 'revoke']);
    s.end();
  }
});

test('turned off while Cloud was refusing, or while the claim was out: still off', async () => {
  const s = shack();
  s.cloud.onProvision = () => s.m.disable();
  s.cloud.refuse = Object.assign(new Error('Your Cloud access has ended.'), { code: 'subscription_required' });
  const st = await s.m.enable();
  assert.deepStrictEqual([st.enabled, st.status, st.lastError], [false, 'off', '']);
  s.end();
  const c = shack();
  c.cloud.onClaim = () => c.m.disable();
  await c.m.enable();
  assert.deepStrictEqual([c.m.getState().enabled, c.m.getState().status, c.running()], [false, 'off', 0]);
  c.end();
});

test('turned off and on again while the first answer was out: the address in use is not given back', async () => {
  const s = shack();
  s.cloud.onProvision = async () => { s.cloud.onProvision = null; await s.m.disable(); await s.m.enable(); s.cloud.calls = []; };
  await s.m.enable();
  assert.deepStrictEqual([s.m.getState().enabled, s.running(), s.cloud.calls], [true, 1, []]);
  s.end();
});

test('signed out while the answer was out: it stays off and no Cloud call follows', async () => {
  const s = shack();
  s.cloud.onProvision = () => { s.m.stopSignedOut(); s.cloud.calls = []; };
  await s.m.enable();
  assert.deepStrictEqual([s.m.getState().enabled, s.running(), s.cloud.calls], [false, 0, []]);
  s.end();
});

test('the operator presses Turn on without access: Cloud\'s reason stays, not "Reconnecting…"', async () => {
  const s = await liveShack();
  s.cloud.status = GONE;
  await s.m._checkOnce();
  s.cloud.refuse = Object.assign(new Error('Your Cloud access has ended.'), { code: 'subscription_required' });
  await assert.rejects(s.m.enable(), /entitlement-required/);
  assert.strictEqual(s.m.getState().status, 'error');
  await s.m._checkOnce();
  assert.strictEqual(s.m.getState().lastError, 'Your Cloud access has ended.');
  s.end();
});

test('a tunnel that is only down still reconnects', async () => {
  const s = await liveShack();
  s.cloud.status = DOWN;
  await s.m._checkOnce();
  assert.strictEqual(s.m.getState().status, 'reconnecting');
  assert.strictEqual(s.m.getState().cloudHost, 'n0call.potacat.com');
  assert.strictEqual(s.running(), 1);
  s.end();
});

test('an old answer changes nothing: turned off, or given a new address, while the check was out', async () => {
  const off = await liveShack();
  off.cloud.status = GONE;
  off.cloud.onStatus = async () => { off.cloud.onStatus = null; await off.m.disable(); };
  await off.m._checkOnce();
  assert.deepStrictEqual([off.m.getState().status, off.m.getState().addressGone], ['off', false]);
  off.end();
  const s = await liveShack();
  s.cloud.status = GONE;
  s.cloud.next = { tunnelToken: 'tok2', cloudHost: 'n0call.potacat.com', tunnelId: 't2' };
  s.cloud.onStatus = async () => { s.cloud.onStatus = null; await s.m.enable(); };
  await s.m._checkOnce();
  assert.strictEqual(s.m.getState().addressGone, false);
  assert.strictEqual(s.running(), 1);
  s.end();
});

test('main and the Cloud card use it', () => {
  const main = readSrc(path.join(__dirname, '..', 'main.js'));
  const fn = main.slice(main.indexOf('function cloudTunnelOnWithAccess(sub) {'), main.indexOf('function cloudStateNow() {'));
  assert.ok(/if \(d\.why === 'already-on'\) cloudTunnel\.accessReturned\(\)/.test(fn));
  assert.strictEqual((main.match(/if \((state|st)\.enabled && (?:settings|getSettings\(\))\.cloudTunnelUserOff\)/g) || []).length, 2, 'an enable that ended off does not forget the operator turned it off');
  assert.ok(/getState\(\)\.enabled && !cloudTunnel\.getState\(\)\.addressGone\) return \{ ok: true \}/.test(main), 'a phone can ask for the new address too');
  const ui = readSrc(path.join(__dirname, '..', 'renderer', 'cloud-ui.js'));
  assert.ok(/ctEnableBtn\.classList\.toggle\('hidden', !!state\.enabled && !state\.addressGone\)/.test(ui), 'Turn on is there to press');
  assert.ok(ADDRESS_GONE_TEXT.includes('Turn on Cloud Tunnel'));
});

(async () => {
  let failed = 0;
  for (const [name, fn] of queue) {
    try { await fn(); console.log('  ok  ' + name); }
    catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
  }
  console.log(`\n${queue.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
