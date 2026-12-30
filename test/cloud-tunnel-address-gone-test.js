#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// #1386: POTACAT Cloud removes a shack's address (Cloud access ended, or the
// address was removed) and /status answers with a null tunnelId. The card said
// "Reconnecting…" for good, kept the old address, gave no reason, and never
// asked for a new address when access came back. The real CloudTunnelManager
// against a fake Cloud. Run: node test/cloud-tunnel-address-gone-test.js
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { CloudTunnelManager, ADDRESS_GONE_TEXT } = require('../lib/cloud-tunnel');

const queue = [];
const test = (name, fn) => queue.push([name, fn]);
const settle = () => new Promise((r) => setTimeout(r, 20));

const LIVE = { healthy: true, cloudHost: 'n0call.potacat.com', tunnelId: 't1' };
const DOWN = { healthy: false, cloudHost: 'n0call.potacat.com', tunnelId: 't1', cfStatus: 'down' };
const GONE = { healthy: false, cloudHost: null, tunnelId: null, createdAt: null };

function shack() {
  const cloud = { status: LIVE, provisions: 0, refuse: null, next: { tunnelToken: 'tok1', cloudHost: 'n0call.potacat.com', tunnelId: 't1' }, onStatus: null };
  const sync = {
    async _authedRequest(method, url) {
      if (url.includes('/status')) { const s = cloud.status; if (cloud.onStatus) await cloud.onStatus(); return s; }
      if (url.endsWith('/provision')) { cloud.provisions++; if (cloud.refuse) throw cloud.refuse; return cloud.next; }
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

test('access returns: a new address is asked for once and the tunnel runs again', async () => {
  const s = await liveShack();
  s.cloud.status = GONE;
  await s.m._checkOnce();
  s.cloud.next = { tunnelToken: 'tok2', cloudHost: 'n0call.potacat.com', tunnelId: 't2' };
  s.m.accessReturned();
  await settle();
  assert.strictEqual(s.cloud.provisions, 2);
  s.cloud.status = { ...LIVE, tunnelId: 't2' };
  await s.m._checkOnce();
  const st = s.m.getState();
  assert.deepStrictEqual([st.status, st.addressGone, st.cloudHost, st.tunnelId, st.lastError], ['live', false, 'n0call.potacat.com', 't2', '']);
  assert.strictEqual(s.running(), 1);
  s.end();
});

test('access returns while the address is still there: nothing is asked for, then or later', async () => {
  const s = await liveShack();
  s.m.accessReturned();
  await settle();
  s.cloud.status = GONE;
  await s.m._checkOnce();
  assert.strictEqual(s.cloud.provisions, 1);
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
  assert.ok(/if \(d\.why === 'already-on'\) cloudTunnel\.accessReturned\(\);/.test(fn));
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
