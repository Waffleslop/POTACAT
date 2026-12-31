#!/usr/bin/env node
'use strict';
// The ECHOCAT message handlers that moved out of connectRemote() into main/echocat-*.js, started as the
// app starts them and driven through the real server (lib/remote-server.js) by an owner and by a guest:
//   - each handler is on every new server, and only once
//   - a handler uses the settings and the window of the moment the message arrives
//   - what a Guest Pass may not send never reaches a handler
// Run: node test/echocat-messages-test.js
const assert = require('assert');
const WebSocket = require('ws');
const { RemoteServer } = require('../lib/remote-server');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
}
function fakeWs({ guest } = {}) {
  const ws = { readyState: WebSocket.OPEN, _authenticated: true, sent: [], _socket: { remoteAddress: '127.0.0.1' } };
  ws.send = (wire) => ws.sent.push(JSON.parse(wire));
  ws.close = () => { ws.readyState = WebSocket.CLOSED; };
  if (guest) ws._passSession = { code: 'otter-newt-mosaic-rooster', sessionId: 'x'.repeat(64) };
  return ws;
}
function serverWith(ws) {
  const rs = new RemoteServer();
  rs._client = ws;
  rs._clients.add(ws);
  return rs;
}

/** main.js as far as these files see it: its hooks, its settings, its window, and the calls they are handed. */
function station() {
  const hooks = [], calls = [], saved = [], toWindow = [];
  const s = { settings: { watchlist: '', echoFilters: {} }, hooks, calls, saved, toWindow };
  s.win = { isDestroyed: () => false, webContents: { send: (...a) => toWindow.push(a) } };
  const onRemoteServer = (fn) => hooks.push(fn);
  const getSettings = () => s.settings, getWin = () => s.win;
  const saveSettings = (x) => saved.push(x);
  const call = (name, value) => (...a) => { calls.push([name, ...a]); return value; };
  require('../main/echocat-spot-filters')({ onRemoteServer, getSettings, saveSettings, getWin, activeRigBands: () => ['20m', '40m'], changeSpotHides: call('changeSpotHides'), changeSpotSkips: call('changeSpotSkips') });
  require('../main/echocat-watchlist')({ onRemoteServer, getSettings, saveSettings, getWin, markUserActive: call('markUserActive'), sendCatLog: call('sendCatLog'), updateRemoteSettings: call('updateRemoteSettings') });
  require('../main/echocat-spot-sources')({ onRemoteServer, getSettings, saveSettings, getWin, connectCluster: call('connectCluster'), disconnectCluster: call('disconnectCluster'), refreshSpots: call('refreshSpots'), applyClusterNodeChoice: call('applyClusterNodeChoice', { ok: true }) });
  s.wire = (rs) => { for (const h of hooks) h(rs); };
  return s;
}
const MOVED = ['set-echo-filters', 'hide-spot', 'unhide-spot', 'skip-spot', 'set-spot-mute-rules', 'watchlist-edit', 'set-sources', 'set-cluster-node'];

console.log('ECHOCAT messages in main/echocat-*.js');
test('each file adds one hook, and a new server gets every handler once', () => {
  const s = station();
  assert.strictEqual(s.hooks.length, 3);
  for (let i = 0; i < 2; i++) { // a server, then the one that replaces it
    const rs = serverWith(fakeWs());
    s.wire(rs);
    for (const ev of MOVED) assert.strictEqual(rs.listenerCount(ev), 1, ev);
  }
});

test('an owner changes the spot sources: saved, the window told, cluster and spots restarted', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  rs._handleMessage(ws, { type: 'set-sources', sources: { pota: false, cluster: true } }, null);
  assert.strictEqual(s.settings.enablePota, false);
  assert.strictEqual(s.settings.enableCluster, true);
  assert.deepStrictEqual(s.saved, [s.settings]);
  assert.deepStrictEqual(s.toWindow, [['reload-prefs']]);
  assert.deepStrictEqual(s.calls.map((c) => c[0]), ['connectCluster', 'refreshSpots']);
});

test('a handler uses the settings and the window main.js has when the message arrives', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  const first = s.settings;
  s.settings = { watchlist: 'K1ABC', echoFilters: {} }; // main.js replaced the object (a settings save, an import)
  const laterWindow = [];
  s.win = { isDestroyed: () => false, webContents: { send: (...a) => laterWindow.push(a) } };
  rs._handleMessage(ws, { type: 'watchlist-edit', add: ['W1AW'], reqId: 'r7' }, null);
  assert.strictEqual(first.watchlist, '', 'the replaced object is left alone');
  assert.ok(/K1ABC/.test(s.settings.watchlist) && /W1AW/.test(s.settings.watchlist), s.settings.watchlist);
  assert.deepStrictEqual(s.toWindow, []);
  assert.deepStrictEqual(laterWindow.map((a) => a[0]), ['watchlist-updated']);
  const reply = ws.sent.find((m) => m.type === 'watchlist-result');
  assert.ok(reply && reply.ok === true && reply.reqId === 'r7', JSON.stringify(reply));
  assert.deepStrictEqual(s.calls.map((c) => c[0]), ['markUserActive', 'sendCatLog', 'updateRemoteSettings']);
});

test('hide, unhide and skip go to the one list; mute rules are saved and sent back with the filters', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  rs._handleMessage(ws, { type: 'hide-spot', call: 'K2XYZ', key: '*', expiresAt: 123 }, null);
  rs._handleMessage(ws, { type: 'unhide-spot', call: 'K2XYZ', key: '*' }, null);
  rs._handleMessage(ws, { type: 'skip-spot', call: 'K2XYZ', frequency: '7030.0', skipped: true }, null);
  assert.deepStrictEqual(s.calls.map((c) => c[0]), ['changeSpotHides', 'changeSpotHides', 'changeSpotSkips']);
  assert.deepStrictEqual(s.calls[2].slice(1), ['K2XYZ', '7030.0', true]);
  rs._handleMessage(ws, { type: 'set-spot-mute-rules', rules: [] }, null);
  assert.ok(Array.isArray(s.settings.spotMuteRules));
  assert.deepStrictEqual(s.toWindow.map((a) => a[0]), ['spot-mute-rules']);
});

test('the cluster node answer carries the request id', () => {
  const s = station(), ws = fakeWs(), rs = serverWith(ws);
  s.wire(rs);
  rs._handleMessage(ws, { type: 'set-cluster-node', id: 'n1', enabled: true, reqId: 'r9' }, null);
  assert.deepStrictEqual(s.calls, [['applyClusterNodeChoice', 'n1', true, 'ECHOCAT']]);
  const reply = ws.sent.find((m) => m.type === 'cluster-node-result');
  assert.ok(reply && reply.ok === true && reply.reqId === 'r9', JSON.stringify(reply));
});

test('a Guest Pass: what the server refuses never reaches a handler', () => {
  const A = require('../lib/guest-pass-authority');
  const s = station(), ws = fakeWs({ guest: true }), rs = serverWith(ws);
  s.wire(rs);
  const messages = {
    'set-echo-filters': { filters: { bands: ['20m'] } }, 'hide-spot': { call: 'K2XYZ', key: '*' }, 'unhide-spot': { call: 'K2XYZ', key: '*' },
    'skip-spot': { call: 'K2XYZ', frequency: '7030.0', skipped: true }, 'set-spot-mute-rules': { rules: [] },
    'watchlist-edit': { add: ['W1AW'] }, 'set-sources': { sources: { pota: false } }, 'set-cluster-node': { id: 'n1', enabled: true },
  };
  const emitted = [];
  const emit = rs.emit.bind(rs);
  rs.emit = (ev, ...args) => { if (MOVED.includes(ev)) emitted.push(ev); return emit(ev, ...args); };
  const handled = [];
  for (const type of MOVED) {
    const n = s.calls.length + s.saved.length;
    rs._handleMessage(ws, { type, ...messages[type] }, null);
    if (s.calls.length + s.saved.length > n) handled.push(type);
  }
  // Who may send what is decided in the server before it emits (lib/guest-pass-authority.js and the
  // server's own cases). A handler runs when the server emits, and only then.
  assert.deepStrictEqual(handled, emitted, 'a handler ran for exactly what the server let through');
  for (const type of ['set-spot-mute-rules', 'watchlist-edit', 'set-cluster-node', 'hide-spot', 'unhide-spot', 'skip-spot']) assert.ok(!handled.includes(type), type + ' reached a handler for a guest');
  for (const type of MOVED) if (!A.isGuestAllowed(type)) assert.ok(!handled.includes(type), type);
  assert.strictEqual(s.settings.spotMuteRules, undefined);
  assert.strictEqual(s.settings.watchlist, '');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
