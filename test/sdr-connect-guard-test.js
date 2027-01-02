#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
/**
 * Gentle automatic SDR connects (#1339). Every tune outside the radio's range
 * connected the first WebSDR in the list again, whatever had happened the last
 * time, until a KiwiSDR locked the operator's address out for 24 hours.
 *
 * - lib/sdr-connect-guard.js: back off after a failure, stop after
 *   MAX_AUTO_FAILS, stop after a refusal; a hand connect lifts it, audio clears it.
 * - lib/kiwisdr.js: a receiver's refusal (too_busy, badp, ip_limit) is emitted
 *   as 'refused' with its reason, before the 'error' the operator sees.
 * - lib/sdr-failure.js: the lockout is named in the VFO window.
 * - main.js: the automatic connect asks the guard, and every attempt reports
 *   back to it.
 * - The operator's log: two presses 0.1 s apart, and the first connect, let
 *   go of while still connecting, reopened itself over TLS: four connections
 *   to the Kiwi from two presses. disconnect() now ends it, and the VFO window
 *   ignores a second press for a receiver still connecting.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');
const G = require('../lib/sdr-connect-guard');
const { KiwiSdrClient } = require('../lib/kiwisdr');
const SdrFailure = require('../lib/sdr-failure');

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

const msg = (s) => Buffer.concat([Buffer.from('MSG '), Buffer.from(s)]);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function fakeKiwi(script) {
  return new Promise((resolve) => {
    const server = http.createServer();
    const wss = new WebSocket.Server({ server });
    wss.on('connection', (ws) => script(ws));
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => { wss.close(); server.close(); } }));
  });
}
/** Connect a client to a fake Kiwi that sends `text`; the events it emitted, in order. */
async function refusalEvents(text) {
  const k = await fakeKiwi((ws) => setTimeout(() => ws.send(msg(text)), 30));
  const c = new KiwiSdrClient();
  const seen = [];
  c.on('refused', (why) => seen.push(['refused', why]));
  c.on('error', (why) => seen.push(['error', why]));
  c.connect('127.0.0.1', k.port, '', 'N0CALL');
  await wait(250);
  c.disconnect();
  k.close();
  return seen;
}

(async () => {
  console.log('The guard');
  const KEY = 'kiwi.example:8073';
  let t = 1000000;
  const clock = () => t;

  await check('a receiver never tried may be connected by itself', () => {
    const g = G.createSdrConnectGuard({ now: clock });
    assert.strictEqual(g.allowAuto(KEY).ok, true);
  });

  await check('after a failure it waits 30 s, then 60 s, then 120 s', () => {
    const g = G.createSdrConnectGuard({ now: clock });
    g.noteFailure(KEY);
    assert.strictEqual(g.allowAuto(KEY).ok, false, 'straight after the failure');
    t += 29 * 1000; assert.strictEqual(g.allowAuto(KEY).ok, false, 'at 29 s');
    t += 1000; assert.strictEqual(g.allowAuto(KEY).ok, true, 'at 30 s');
    g.noteFailure(KEY);
    t += 59 * 1000; assert.strictEqual(g.allowAuto(KEY).ok, false, 'second wait is 60 s');
    t += 1000; assert.strictEqual(g.allowAuto(KEY).ok, true);
    g.noteFailure(KEY);
    t += 119 * 1000; assert.strictEqual(g.allowAuto(KEY).ok, false, 'third wait is 120 s');
    t += 1000; assert.strictEqual(g.allowAuto(KEY).ok, true);
  });

  await check('the wait never grows past 10 minutes', () => {
    const g = G.createSdrConnectGuard({ now: clock });
    for (let i = 0; i < 4; i++) g.noteFailure(KEY);
    assert.ok(g.state(KEY).nextAt - t <= G.MAX_WAIT_MS);
  });

  await check(`after ${G.MAX_AUTO_FAILS} failures in a row it stops connecting by itself, however long it waits`, () => {
    const g = G.createSdrConnectGuard({ now: clock });
    for (let i = 0; i < G.MAX_AUTO_FAILS; i++) g.noteFailure(KEY);
    t += 24 * 3600 * 1000;
    const r = g.allowAuto(KEY, 'Bucks');
    assert.strictEqual(r.ok, false);
    assert.match(r.why, /Bucks failed 5 times in a row/);
    assert.match(r.why, /connect it by hand/);
  });

  await check("a refusal stops it at once and the reason carries the receiver's words", () => {
    const g = G.createSdrConnectGuard({ now: clock });
    g.noteRefusal(KEY, 'KiwiSDR bad password');
    t += 24 * 3600 * 1000;
    const r = g.allowAuto(KEY, 'Bucks');
    assert.strictEqual(r.ok, false);
    assert.match(r.why, /Bucks refused the last connection \(KiwiSDR bad password\)/);
  });

  await check('a hand connect lifts the block; audio clears the record', () => {
    const g = G.createSdrConnectGuard({ now: clock });
    g.noteRefusal(KEY, 'no');
    g.noteManual(KEY);
    assert.strictEqual(g.allowAuto(KEY).ok, true, 'after the hand connect');
    g.noteFailure(KEY);
    g.noteSuccess(KEY);
    assert.strictEqual(g.state(KEY), null);
    assert.strictEqual(g.allowAuto(KEY).ok, true);
  });

  await check('receivers are kept apart', () => {
    const g = G.createSdrConnectGuard({ now: clock });
    g.noteRefusal(KEY, 'no');
    assert.strictEqual(g.allowAuto('other.example:8073').ok, true);
  });

  console.log('The KiwiSDR client names a refusal');
  for (const [text, re] of [
    ['too_busy=1', /limits sessions/],
    ['badp=1', /bad password/],
    ['ip_limit=1440,203.0.113.7', /stopped this internet address/],
  ]) {
    await check(`${text} -> 'refused' first, then the same words as 'error'`, async () => {
      const seen = await refusalEvents(text);
      assert.ok(seen.length >= 2, 'events: ' + JSON.stringify(seen));
      assert.strictEqual(seen[0][0], 'refused');
      assert.match(seen[0][1], re);
      assert.deepStrictEqual(seen[1], ['error', seen[0][1]]);
    });
  }
  await check('too_busy=0 (the all-clear heartbeat) is no refusal', async () => {
    const seen = await refusalEvents('too_busy=0');
    assert.deepStrictEqual(seen.filter((e) => e[0] === 'refused'), []);
  });

  console.log('A connect we let go of stays gone (the log in #1339)');
  await check('disconnect() while still connecting opens no TLS retry: the receiver sees one connection, not two', async () => {
    // A receiver that takes the TCP connection and never answers the handshake.
    const net = require('net');
    let conns = 0;
    const socks = [];
    const server = net.createServer((sock) => { conns++; socks.push(sock); sock.on('error', () => {}); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const c = new KiwiSdrClient();
    const logs = [];
    c.on('log', (m) => logs.push(m));
    c.on('error', () => {});
    c.connect('127.0.0.1', server.address().port, '', 'N0CALL');
    await wait(150);
    c.disconnect();             // replaced by another connect, as two presses do
    await wait(400);
    socks.forEach((s) => s.destroy());
    server.close();
    assert.strictEqual(logs.filter((m) => /trying TLS/.test(m)).length, 0, 'logs: ' + JSON.stringify(logs));
    assert.strictEqual(conns, 1, 'connections the receiver saw');
  });
  await check('the VFO window ignores a second press while the same receiver is still connecting', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'vfo-popout.html'), 'utf8');
    const i = html.indexOf('function kiwiTryConnect(st) {');
    assert.ok(i > 0);
    const body = html.slice(i, html.indexOf('window.api.kiwiConnect(', i));
    assert.match(body, /if \(kiwiTrying && kiwiTrying\.fullHost === st\.fullHost && !kiwiConnected\) return;/);
  });

  console.log('The VFO window names the lockout');
  await check('the ip_limit refusal is "locked you out", not "could not be reached"', () => {
    const k = new KiwiSdrClient();
    let why = '';
    k.on('refused', (w) => { why = w; });
    k.on('error', () => {});
    k._parseText('ip_limit=1440,203.0.113.7');
    assert.strictEqual(SdrFailure.classify(why).kind, 'locked');
    assert.strictEqual(SdrFailure.mark('locked'), 'locked you out');
    assert.match(SdrFailure.message('Bucks', why), /^Bucks has stopped your internet address/);
  });

  console.log('main.js uses it');
  const main = readSrc(path.join(__dirname, '..', 'main.js'));
  await check('the automatic connect asks the guard before it connects', () => {
    const i = main.indexOf('function listenSdrConnectFor(');
    assert.ok(i > 0);
    const body = main.slice(i, main.indexOf('\n}', i));
    const ask = body.indexOf('sdrConnectGuard.allowAuto(');
    const go = body.indexOf("ipcMain.emit('kiwi-connect'");
    assert.ok(ask > 0 && go > ask, 'allowAuto before the kiwi-connect emit');
  });
  await check('every connect reports to the guard: hand connect, refusal, error, close, audio', () => {
    const i = main.indexOf('function wireClient(');
    const body = main.slice(i, main.indexOf('\n}\n', i));
    for (const s of ['sdrConnectGuard.noteManual(', 'sdrConnectGuard.noteRefusal(', 'sdrConnectGuard.noteFailure(',
      'sdrConnectGuard.noteSuccess(', "kiwiClient.on('refused'"]) {
      assert.ok(body.includes(s), 'missing ' + s);
    }
    assert.match(body, /kiwiClient\.on\('error', [^\n]*msg\) => \{\s*attemptFailed\(\);/);
    assert.match(body, /kiwiClient\.on\('disconnected', \(\) => \{\s*attemptFailed\(\);/);
  });
  await check('a disconnect by choice is not counted as a failure', () => {
    const n = (main.match(/kiwiAttempt = null; \/\/ closed by choice/g) || []).length;
    assert.strictEqual(n, 1);
    assert.ok(main.includes("ipcMain.on('kiwi-disconnect', () => { close(); sdr.closed(); });") && /remoteServer\.on\('kiwi-disconnect', \(\) => \{\s+sdrConnect\.close\(\);/.test(main), 'desktop and ECHOCAT disconnects both clear the attempt');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
