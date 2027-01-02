#!/usr/bin/env node
'use strict';
// main/pairing-screen.js, main/cloud-shacks.js, the rename in main/shack-list.js and the buttons of main/launcher.js, started with fakes.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { ownedValue, ownedValues } = require('../lib/owned-value');
const { RemoteServer } = require('../lib/remote-server');

let pass = 0, fail = 0;
const tests = [], test = (name, fn) => tests.push([name, fn]);
const ipc = () => { const asks = {}; return { asks, handle: (ch, fn) => { assert.ok(!asks[ch], ch + ' twice'); asks[ch] = fn; }, on: (ch, fn) => { assert.ok(!asks[ch], ch + ' twice'); asks[ch] = fn; } }; };
const owned = (v) => { const o = ownedValue(null); o.set(v); return o; };
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };

// A clock the test moves: the screen's own timers only.
function clock() {
  const real = { setInterval, clearInterval, setTimeout, clearTimeout }, on = new Map();
  let n = 0;
  const add = (every) => (fn, ms) => { on.set(++n, { fn, ms, every }); return n; };
  const del = (id) => { on.delete(id); };
  Object.assign(global, { setInterval: add(true), setTimeout: add(false), clearInterval: del, clearTimeout: del });
  return { on, run: (ms) => { for (const [id, t] of [...on]) if (t.ms === ms) { if (!t.every) on.delete(id); t.fn(); } }, back: () => Object.assign(global, real) };
}

function screen() {
  const t = { ...ipc(), log: [], order: [], hooks: [], sent: [], minted: [], live: new Set(), adverts: [], tunnel: ownedValue(null), settings: owned({ cloudAccessToken: 'yes', cloudDeviceId: 'pc', remoteAccess: 'cloud' }) };
  t.server = Object.assign(new EventEmitter(), {
    running: true, _port: 7311,
    createPairingToken: (o) => { t.minted.push(o); const k = 'code' + t.minted.length; t.live.add(k); return k; },
    revokePairingToken: (k) => t.live.delete(k), hasPairingToken: (k) => t.live.has(k), setAdvertState: (a) => t.adverts.push(a.pairingOpen),
    listPairedDevices: () => ['phone'], revokeDevice: (id) => id === '7', renameDevice: (id, name) => id === '7' && name === 'iPad',
  });
  t.sender = Object.assign(new EventEmitter(), { gone: false, isDestroyed() { return this.gone; }, send: (ch, p) => t.sent.push([ch, p]) });
  t.mod = require('../main/pairing-screen')({
    ipcMain: t, onRemoteServer: (fn) => t.hooks.push(fn), getRemoteServer: () => t.server, settingsOwner: t.settings, tunnelOwner: t.tunnel, sendCatLog: (l) => t.log.push(l),
    _pairQrParamsFor: (token) => ({ qrParamsObj: { host: 'h', token, fp: 'AA' }, wsUrl: 'wss://h', fingerprint: 'AA' }), ensureTailscaleCertReady: async () => { t.order.push('certificate'); },
  });
  t.mod.register(async () => { t.order.push('hosts'); });
  t.mod.registerDevices();
  for (const fn of t.hooks) fn(t.server);
  t.open = async () => { const a = await t.asks['pairing-screen-open']({ sender: t.sender }); await settle(); return a; };
  t.last = () => t.sent.filter(([ch]) => ch === 'pairing-screen-update').pop()[1];
  return t;
}

test('the screen shows one code at a time and takes every code back when it closes', async () => {
  const c = clock(), t = screen();
  try {
    assert.deepStrictEqual(t.mod.advertState(), { pairingOpen: false, cloudDeviceId: 'pc' });
    assert.deepStrictEqual(await t.open(), { ok: true, allowTapToPair: true });
    assert.deepStrictEqual([t.order, t.adverts, t.minted], [['certificate', 'hosts'], [true], [{ ttlMs: 120000, trusted: true }]]);
    const p = t.last();
    assert.deepStrictEqual([p.token, p.host, p.fingerprint, p.line], ['code1', 'wss://h', 'AA', 'Waiting for your phone.']);
    assert.ok(p.link.includes('code1') && p.legacy.startsWith('potacat://pair?') && /^<svg/.test(p.qrSvg) && /^<svg/.test(p.legacyQrSvg) && p.qrSvg !== p.legacyQrSvg);
    c.run(5000); await settle();
    assert.strictEqual(t.minted.length, 1, 'still good: kept');
    t.live.clear(); c.run(5000); await settle();
    assert.strictEqual(t.last().token, 'code2', 'the server forgot it: replaced');
    c.run(60000); await settle();
    assert.strictEqual(t.last().token, 'code3', 'renewed');
    t.settings.set({ cloudDeviceId: 'pc' });
    assert.deepStrictEqual(t.mod.advertState(), { pairingOpen: true, cloudDeviceId: '' }, 'signed out: no Cloud id in the advert');
    t.asks['pairing-screen-close']();
    assert.deepStrictEqual([t.live.size, t.adverts, c.on.size], [0, [true, false], 0]);
    const n = t.sent.length;
    t.server.emit('pair-request', { deviceName: 'x', code: '123456' }); await settle();
    assert.strictEqual(t.sent.length, n, 'closed: shows nothing more');
  } finally { c.back(); }
});
test('ECHOCAT switched off with the screen open: the code goes within seconds and is not made again; on again: a new one', async () => {
  for (const off of [(t) => { t.server = null; }, (t) => { t.server.running = false; }]) {
    const c = clock(), t = screen();
    try {
      await t.open(); const server = t.server;
      off(t); c.run(5000); await settle();
      assert.deepStrictEqual([t.last().token, t.last().qrSvg, t.last().link], [undefined, undefined, undefined]);
      assert.match(t.last().line, /ECHOCAT is off/);
      c.run(5000); c.run(5000); c.run(60000); await settle();
      assert.deepStrictEqual([t.minted.length, t.log.filter((l) => /no code until/.test(l)).length], [1, 1]);
      t.server = server; server.running = true; c.run(5000); await settle();
      assert.deepStrictEqual([t.last().token, t.last().line, [...c.on.values()].map((x) => x.ms).sort()], ['code2', 'Waiting for your phone.', [5000, 60000]], 'one watch and one renewal');
    } finally { c.back(); }
  }
});
test('ECHOCAT started anew: a phone that asked the server before is not shown, one that asks the new server is', async () => {
  for (const renewedFirst of [true, false]) {
    const c = clock(), t = screen();
    try {
      await t.open(); const old = t.server;
      old.emit('pair-request', { deviceName: 'Pixel', code: '123456' }); await settle();
      assert.match(t.last().line, /Pixel/);
      old.running = false; if (renewedFirst) { c.run(60000); await settle(); }
      t.live.clear(); t.server = Object.assign(new EventEmitter(), old, { running: true, _events: {} });
      for (const fn of t.hooks) fn(t.server);
      c.run(5000); await settle();
      assert.deepStrictEqual([t.last().token, t.last().line], ['code2', 'Waiting for your phone.'], 'renewed first: ' + renewedFirst);
      t.server.emit('pair-request', { deviceName: 'iPad', code: '654321' }); c.run(5000); await settle();
      assert.match(t.last().line, /iPad/);
    } finally { c.back(); }
  }
});
test('closed, gone, reloaded or opened again while it is still opening: only the last one opened makes codes', async () => {
  for (const end of ['close', 'destroyed', 'did-navigate', 'render-process-gone']) {
    const c = clock(), t = screen();
    try {
      const at = t.asks['pairing-screen-open']({ sender: t.sender });
      if (end === 'close') t.asks['pairing-screen-close'](); else t.sender.emit(end);
      assert.deepStrictEqual(await at, { ok: false }); await settle();
      assert.deepStrictEqual([t.minted.length, c.on.size, t.mod.advertState().pairingOpen], [0, 0, false], end);
      assert.ok((await t.open()).ok && t.last().token === 'code1', 'and it opens again');
    } finally { c.back(); }
  }
  const c = clock(), t = screen();
  try {
    const first = t.asks['pairing-screen-open']({ sender: t.sender });
    assert.deepStrictEqual([await t.open(), await first], [{ ok: true, allowTapToPair: true }, { ok: false }]);
    assert.deepStrictEqual([t.minted.length, c.on.size], [1, 2]);
    t.server.emit('pair-request', { deviceName: 'Pixel', code: '123456' }); await settle();
    t.server.running = false; c.run(5000); await settle();
    assert.match(t.last().line, /ECHOCAT is off/);
    t.server.running = true; c.run(5000); await settle();
    assert.ok(!/Pixel/.test(t.last().line), 'the phone that asked the server before is not shown again');
    t.asks['pairing-screen-close']();
    assert.deepStrictEqual([c.on.size, t.live.size], [0, 0]);
  } finally { c.back(); }
});
test('a new certificate: the code made for the old one is replaced', async () => {
  const c = clock(), t = screen(), crypto = require('crypto'), real = crypto.X509Certificate;
  crypto.X509Certificate = /** @type {any} */ (class { constructor(pem) { this.fingerprint256 = pem; } });
  try {
    t.server._tlsCertPem = 'AA';
    await t.open();
    c.run(5000); await settle();
    assert.strictEqual(t.last().token, 'code1', 'the same certificate: kept');
    t.server._tlsCertPem = 'BB'; c.run(5000); await settle();
    assert.deepStrictEqual([t.last().token, t.live.has('code1')], ['code2', false]);
    c.run(5000); await settle();
    assert.strictEqual(t.last().token, 'code2', 'replaced once');
  } finally { c.back(); crypto.X509Certificate = real; }
});
test('the phone that used this code: paired, connected, and the screen asked to close', async () => {
  const c = clock(), t = screen();
  try {
    await t.open();
    t.server.emit('pairing-token-redeemed', { token: 'another', deviceId: '8', name: 'Other' });
    t.server.emit('paired-device-connected', { deviceId: '8', name: 'Other' }); await settle();
    assert.strictEqual(t.last().state.phase, 'waiting', 'not by this screen');
    t.server.emit('pairing-token-redeemed', { token: 'code1', deviceId: '7', name: 'iPad' }); await settle();
    assert.deepStrictEqual([t.last().state.phase, t.last().token], ['paired', 'code2'], 'a used code is replaced at once');
    t.server.emit('paired-device-connected', { deviceId: '7', name: 'iPad' }); await settle();
    assert.strictEqual(t.last().line, 'Connected: iPad.');
    assert.ok(!t.sent.some(([ch]) => ch === 'pairing-screen-done'));
    c.run(2500);
    assert.strictEqual(t.sent.pop()[0], 'pairing-screen-done');
  } finally { c.back(); }
});
test('a phone that asks: shown with its number; refused goes back to waiting, approved counts as paired here', async () => {
  const c = clock(), t = screen();
  try {
    await t.open();
    const ask = async () => { t.server.emit('pair-request', { deviceName: 'Pixel', code: '123456' }); await settle(); return t.last().line; };
    assert.match(await ask(), /^Pixel wants to pair\. Check that it shows 123 456/);
    t.server.emit('pair-request-resolved', { approved: false, deviceId: '9' }); await settle();
    assert.strictEqual(t.last().state.phase, 'waiting');
    for (const deviceId of ['9', '5']) t.server.emit('paired-device-connected', { deviceId, name: 'Pixel' });
    await settle();
    assert.strictEqual(t.last().state.phase, 'waiting', 'refused here, or never asked here: not this screen\'s device');
    await ask();
    t.server.emit('pair-request-resolved', { approved: true, deviceId: 9 });
    t.server.emit('paired-device-connected', { deviceId: '9', name: 'Pixel' }); await settle();
    assert.strictEqual(t.last().state.phase, 'connected');
  } finally { c.back(); }
});
test('the window closing, reloading or crashing closes the screen; a new screen is not closed by the old window', async () => {
  const c = clock();
  try {
    for (const why of ['destroyed', 'did-navigate', 'render-process-gone']) {
      const t = screen();
      await t.open(); const old = t.sender;
      t.sender = Object.assign(new EventEmitter(), { isDestroyed: () => false, send() {} });
      await t.open();
      old.emit(why); assert.strictEqual(t.mod.advertState().pairingOpen, true);
      t.sender.emit(why); assert.deepStrictEqual([t.mod.advertState().pairingOpen, t.live.size], [false, 0]);
    }
  } finally { c.back(); }
});
test('ECHOCAT not running: said, and no code is made', async () => {
  const t = screen();
  t.server.running = false;
  assert.match((await t.open()).error, /ECHOCAT is not running/);
  t.server = null;
  assert.match((await t.open()).error, /ECHOCAT is not running/);
  assert.strictEqual(t.minted.length, 0);
  assert.deepStrictEqual([t.asks['echocat-list-paired-devices'](), t.asks['echocat-revoke-device']({}, 7), t.asks['echocat-rename-device']({}, 7, 'x')],
    [[], { ok: false, error: 'server not running' }, { ok: false, error: 'server not running' }]);
});
test('ECHOCAT stopping while the certificate is made: said, and no code is made', async () => {
  const t = screen(), at = t.asks['pairing-screen-open']({ sender: t.sender });
  t.server.running = false;
  assert.match((await at).error, /ECHOCAT restarted/);
  assert.strictEqual(t.minted.length, 0);
});
test('the browser address on the screen: the tunnel when it is up, else this network', async () => {
  const c = clock(), t = screen(), realIps = RemoteServer.getLocalIPs;
  RemoteServer.getLocalIPs = () => [{ address: '100.64.0.1', tailscale: true }, { address: '192.168.1.5' }];
  try {
    t.settings.set({ remoteAccess: 'cloud' });
    t.tunnel.set({ getState: () => ({ status: 'live', cloudHost: 'x.example', origin: { state: 'ok' } }) });
    await t.open();
    assert.strictEqual(t.last().webUrl, 'https://x.example');
    t.tunnel.set({ getState: () => ({ status: 'live', cloudHost: 'x.example', origin: { state: 'down' } }) });
    await t.open();
    assert.notStrictEqual(t.last().webUrl, 'https://x.example');
    t.settings.set({ remoteAccess: 'lan', enableRemote: true });
    await t.open();
    assert.match(t.last().webUrl, /192\.168\.1\.5:7311/);
  } finally { c.back(); RemoteServer.getLocalIPs = realIps; }
});
test('the device list, a removal and a rename go to the server', () => {
  const t = screen();
  assert.deepStrictEqual([t.asks['echocat-list-paired-devices'](), t.asks['echocat-revoke-device']({}, 7), t.asks['echocat-rename-device']({}, 7, 'iPad'), t.asks['echocat-revoke-device']({})],
    [['phone'], { ok: true }, { ok: true }, { ok: false }]);
});

function cloud(settings) {
  const t = { ...ipc(), did: [], settings, dials: [], answer: () => ({ deviceId: 'new', deviceToken: 'key', fingerprint: 'BB' }) };
  t.sync = { devices: [], listDevices: async (kind) => { t.did.push('list ' + kind); return { devices: t.sync.devices }; },
    authorizePair: async (id, o) => { t.did.push('authorize ' + id + ' ' + o.clientDeviceId); return t.authz; } };
  t.authz = { pairToken: 'p', shack: { deviceId: 's1', name: 'Home', rigModel: 'X', fingerprint: 'AA', lanHost: 'wss://10.0.0.2:7300', tsHost: 'ts', cloudHost: 'home.example' } };
  t.ipc = { getCloudSync: () => t.sync };
  require('../main/cloud-shacks')({
    ipcMain: t, settingsOwner: owned(settings), saveSettings: () => t.did.push('save'), sendCatLog() {}, sendShackList: () => t.did.push('list sent'), getCloudIpc: () => t.ipc,
    ensureCloudDeviceRegistered: async (why) => { t.did.push('register ' + why); return t.reg; },
    doPairAccountRedeem: async (url, pin, token, id) => { t.dials.push([url, pin, token, id]); return t.answer(url); },
    tearDownRemoteClient: () => t.did.push('hang up ' + settings.activeTargetId), ensureRemoteClient: () => t.did.push('dial ' + settings.activeTargetId),
  }).register();
  t.ask = (ch, ...a) => { t.did.length = t.dials.length = 0; return t.asks[ch]({}, ...a); };
  return t;
}
const signedIn = (more) => ({ cloudAccessToken: 'yes', cloudDeviceId: 'pc', ...more });

test('Cloud shacks: not signed in, not ready: said, and nothing is asked', async () => {
  const t = cloud({});
  assert.match((await t.ask('cloud-find-shacks')).error, /Not signed in/);
  assert.match((await t.ask('cloud-pair-shack', 's1')).error, /Not signed in/);
  const u = cloud(signedIn()); u.ipc = null;
  assert.match((await u.ask('cloud-find-shacks')).error, /not initialized/);
  assert.match((await u.ask('cloud-pair-shack', 's1')).error, /not initialized/);
  const v = cloud(signedIn());
  assert.match((await v.ask('cloud-pair-shack')).error, /shackDeviceId required/);
  assert.deepStrictEqual([t.did, u.did, v.did], [[], [], []]);
});
test('Cloud shacks: this computer is registered first; itself and a shack without its address are left out', async () => {
  const t = cloud(signedIn());
  t.sync.devices = [{ device_id: 'pc' }, { device_id: 's1' }, { device_id: 's2', holds_cloud_host: false }];
  assert.deepStrictEqual(await t.ask('cloud-find-shacks'), { ok: true, shacks: [{ device_id: 's1' }] });
  assert.deepStrictEqual(t.did, ['register undefined', 'list shack']);
});
test('Cloud shacks: pairing tries this network, Tailscale, then the tunnel, and keeps the shack', async () => {
  const t = cloud(signedIn({ connectionTargets: [{ id: 'new', name: 'older' }, { id: 'other' }] }));
  t.answer = (url) => { if (!/home\.example/.test(url)) throw new Error('no route'); return { deviceId: 'new', deviceToken: 'key' }; };
  assert.deepStrictEqual(await t.ask('cloud-pair-shack', 's1'), { ok: true, targetId: 'new', leg: 'cloud', name: 'Home' });
  assert.deepStrictEqual(t.dials.map((d) => [d[1], d[2], d[3]]), [['AA', 'p', 's1'], ['AA', 'p', 's1'], ['', 'p', 's1']]);
  assert.ok(t.dials[0][0] === 'wss://10.0.0.2:7300' && /ts/.test(t.dials[1][0]) && t.dials[2][0] === 'wss://home.example');
  assert.deepStrictEqual(t.did, ['register pair', 'authorize s1 pc', 'save', 'list sent']);
  assert.deepStrictEqual(t.settings.connectionTargets.map((x) => x.id), ['other', 'new']);
  const row = t.settings.connectionTargets[1];
  assert.deepStrictEqual([row.deviceToken, row.fingerprint, row.trust, row.accountLinked, row.expiresAt, row.lastReachableLeg], ['key', 'AA', 'account', true, null, 'cloud']);
});
test('Cloud shacks: a failed registration, a refusal or no way in leaves the list as it was', async () => {
  const t = cloud(signedIn({ connectionTargets: [] }));
  t.reg = { error: new Error('x') };
  assert.ok((await t.ask('cloud-pair-shack', 's1')).error && !t.did.some((d) => /authorize/.test(d)));
  t.reg = null; t.answer = () => { throw new Error('refused'); };
  assert.deepStrictEqual([await t.ask('cloud-pair-shack', 's1'), t.dials.length], [{ error: 'refused' }, 3]);
  t.authz = { pairToken: 'p', shack: { deviceId: 's1' } };
  assert.match((await t.ask('cloud-pair-shack', 's1')).error, /no reachable hosts/);
  t.authz = {};
  assert.match((await t.ask('cloud-pair-shack', 's1')).error, /no token/);
  assert.deepStrictEqual(t.settings.connectionTargets, []);
});
test('pairing again: the same shack by its certificate; the old row goes; a shack in use is dialled anew', async () => {
  const t = cloud(signedIn({ activeTargetId: 'old', connectionTargets: [{ id: 'old', name: 'Home', trust: 'account', fingerprint: 'aa:bb' }, { id: 'p', kind: 'pass' }, { id: 'l' }] }));
  t.sync.devices = [{ device_id: 'x', name: 'Home' }, { device_id: 's1', fingerprint: 'AABB' }];
  assert.match((await t.ask('connection-targets-repair', 'none')).error, /no longer in the list/);
  assert.match((await t.ask('connection-targets-repair', 'p')).error, /Guest Pass/);
  assert.strictEqual((await t.ask('connection-targets-repair', 'l')).needsLink, true);
  assert.deepStrictEqual(t.did, []);
  assert.deepStrictEqual(await t.ask('connection-targets-repair', 'old'), { ok: true, targetId: 'new' });
  assert.deepStrictEqual(t.did, ['register undefined', 'list shack', 'register pair', 'authorize s1 pc', 'save', 'list sent', 'hang up old', 'save', 'dial new', 'list sent']);
  assert.deepStrictEqual([t.settings.activeTargetId, t.settings.connectionTargets.map((x) => x.id)], ['new', ['p', 'l', 'new']]);
  t.settings.connectionTargets.push({ id: 'idle', accountLinked: true, cloudHost: 'b.example' });
  t.settings.activeTargetId = null; t.sync.devices = [{ device_id: 's2', cloud_host: 'b.example' }];
  await t.ask('connection-targets-repair', 'idle');
  assert.ok(t.did.includes('authorize s2 pc') && !t.did.some((d) => /hang up/.test(d)) && t.settings.activeTargetId === null);
  // A pairing that fails keeps the row, and the shack in use.
  t.settings.connectionTargets.push({ id: 'kept', accountLinked: true, cloudHost: 'b.example' });
  t.settings.activeTargetId = 'kept'; t.answer = () => { throw new Error('refused'); };
  assert.deepStrictEqual(await t.ask('connection-targets-repair', 'kept'), { ok: false, error: 'refused' });
  assert.ok(t.settings.activeTargetId === 'kept' && t.settings.connectionTargets.some((x) => x.id === 'kept') && !t.did.some((d) => /hang up|dial|save/.test(d)));
  t.settings.connectionTargets.push({ id: 'lost', accountLinked: true, name: 'Lost' });
  assert.match((await t.ask('connection-targets-repair', 'lost')).error, /not in your Cloud account/);
});
test('a shack is renamed: cut at 60, an empty name keeps the old one, and the window sees it', () => {
  const settings = { connectionTargets: [{ id: 'a', name: 'Old' }] }, t = ipc(), did = [], windows = ownedValues(['main']);
  windows.set('main', { isDestroyed: () => false, webContents: { send: (ch, rows) => did.push([ch, rows[0].name]) } });
  require('../main/shack-list')({ ipcMain: t, windows, getSettings: () => settings, saveSettings: () => did.push('save'), sendCatLog() {}, getRemoteServer: () => null }).registerList();
  const rename = (id, name) => t.asks['connection-targets-rename']({}, id, name);
  assert.deepStrictEqual([rename('a', ' ' + 'n'.repeat(80)), did], [{ ok: true }, ['save', ['connection-targets-updated', 'n'.repeat(60)]]]);
  rename('a', '  ');
  assert.strictEqual(settings.connectionTargets[0].name, 'n'.repeat(60));
  assert.deepStrictEqual(rename('b', 'x'), { ok: false, reason: 'not-found' });
  delete settings.connectionTargets;
  assert.deepStrictEqual(rename('a', 'x'), { ok: false });
});
test('the launcher buttons: the choice to restart through the Cloud is saved in the settings that hold now', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-launcher-buttons-')), t = ipc(), settingsOwner = owned({}), saved = [], home = os.homedir, appData = process.env.APPDATA;
  // Both are needed: the launcher's own settings are under APPDATA on Windows, under the home folder elsewhere.
  os.homedir = () => dir; process.env.APPDATA = dir;
  // The launcher is asked for its status over HTTP: nobody answers here, and a real one is never asked.
  const nets = [require('http'), require('https')], realRequests = nets.map((n) => n.request), noAnswer = () => { const q = /** @type {any} */ (new EventEmitter()); q.end = q.write = q.destroy = q.setTimeout = () => q; setImmediate(() => q.emit('error', new Error('nobody there'))); return q; };
  for (const n of nets) n.request = noAnswer;
  try {
    require('../main/launcher')({ ipcMain: t, settingsOwner, tunnelOwner: ownedValue(null), saveSettings: (s) => saved.push(s), appRoot: dir, app: { isPackaged: false, getPath: () => dir }, sendCatLog() {} }).register();
    assert.deepStrictEqual(Object.keys(t.asks).sort(), ['launcher-diag', 'launcher-install', 'launcher-set-via-cloud', 'launcher-start', 'launcher-status', 'launcher-uninstall']);
    const now = {};
    settingsOwner.set(now);
    await t.asks['launcher-set-via-cloud']({}, 1);
    assert.deepStrictEqual([saved.length, saved[0] === now, now.launcherViaCloud], [1, true, true]);
    await t.asks['launcher-set-via-cloud']({}, 0);
    assert.strictEqual(now.launcherViaCloud, false);
  } finally { nets.forEach((n, i) => { n.request = realRequests[i]; }); os.homedir = home; if (appData === undefined) delete process.env.APPDATA; else process.env.APPDATA = appData; fs.rmSync(dir, { recursive: true, force: true }); }
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message).slice(0, 900)); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
