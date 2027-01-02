#!/usr/bin/env node
'use strict';
// main/remote-audio-status.js and main/linux-sound-capture.js, started with fakes.
const assert = require('assert');
const { EventEmitter } = require('events');
const { ownedValues } = require('../lib/owned-value');
const alsa = require('../lib/alsa');

let pass = 0, fail = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function start() {
  const t = { log: [], sent: [], order: [], ipcMain: new EventEmitter(), windows: ownedValues(['vfo']), audioWin: null, server: null };
  require('../main/remote-audio-status')({
    ipcMain: t.ipcMain, windows: t.windows, currentRemoteServer: () => t.server, getRemoteAudioWin: () => t.audioWin,
    sendCatLog: (s) => { t.log.push(s); t.order.push('log'); }, noteTxOutput: (s) => { t.noted = s; t.order.push('tx output'); }, notePeak: (p) => t.sent.push(['press', p]),
  }).register();
  t.say = (status) => { t.log.length = t.order.length = 0; t.ipcMain.emit('remote-audio-status', {}, status); return t.log.slice(); };
  return t;
}
const wasLog = console.log, wasError = console.error;
const quiet = (fn) => { console.log = console.error = () => {}; try { return fn(); } finally { console.log = wasLog; console.error = wasError; } };

test('the audio window is hidden once it captures, and only then', () => {
  const t = start(), hidden = [];
  quiet(() => t.say({ status: 'started' })); // no window: nothing to hide
  t.audioWin = { isDestroyed: () => false, hide: () => hidden.push(1) };
  quiet(() => t.say({ status: 'stopped' }));
  assert.strictEqual(hidden.length, 0);
  quiet(() => t.say({ status: 'started' }));
  assert.strictEqual(hidden.length, 1);
  t.audioWin = { isDestroyed: () => true, hide: () => assert.fail('gone') };
  quiet(() => t.say({ status: 'started' }));
});
test('its connection state goes to the phone that is connected now', () => {
  const t = start(), told = [];
  quiet(() => t.say({ connectionState: 'connected' }));
  t.server = { broadcastRadioStatus: (s) => told.push(s) };
  quiet(() => { t.say({ connectionState: 'failed' }); t.say({ warning: 'x' }); });
  assert.deepStrictEqual(told, [{ audioState: 'failed' }]);
});
test('every report has its line in the session log', () => {
  const t = start(), line = (s) => { const l = quiet(() => t.say(s)); assert.strictEqual(l.length, 1, JSON.stringify(l)); return l[0]; };
  const g = { host: 2, srflx: 0, relay: 0 };
  assert.match(line({ iceGathered: { ...g, servers: 1 } }), /host 2, srflx 0, relay 0 \(1 servers configured\) — HOST-ONLY/);
  assert.doesNotMatch(line({ iceGathered: { ...g, servers: 0 } }), /HOST-ONLY/);
  assert.doesNotMatch(line({ iceGathered: { ...g, relay: 1, servers: 1 } }), /HOST-ONLY/);
  assert.match(line({ iceCandidateError: { errorCode: 701, url: 'stun:x', errorText: 'no answer' } }), /error 701 for stun:x — no answer$/);
  assert.doesNotMatch(line({ iceGathered: { ...g, srflx: 1, servers: 1 } }), /HOST-ONLY/);
  assert.match(line({ selectedPair: { local: 'relay', remote: 'host', protocol: 'udp' } }), /— RELAY/);
  assert.match(line({ selectedPair: { local: 'host', remote: 'relay', protocol: 'udp' } }), /via host\/relay \(udp\) — RELAY/);
  assert.match(line({ selectedPair: { local: 'host', remote: 'srflx', protocol: 'udp' } }), /— direct$/);
  assert.match(line({ iceConnectionState: 'failed' }), /ICE FAILED/);
  assert.match(line({ captureLabel: 'USB CODEC' }), /capturing radio audio from: USB CODEC$/);
  assert.match(line({ txOutputLabel: 'USB CODEC' }), /microphone to: USB CODEC$/);
  assert.match(line({ warning: 'w' }), /WARNING: w$/);
  assert.match(line({ error: 'e' }), /ERROR: e$/);
  assert.match(line({ txTap: { wallMs: 10000, rendered: 1875, posted: 1875, delivered: 1875, sampleRate: 24000, quantum: 128 } }), /^\[Echo CAT Audio\] ./);
  assert.deepStrictEqual(quiet(() => t.say({ status: 'started', iceConnectionState: 'connected' })), []);
});
test('main.js hears every report about the voice output, between the input line and the output line', () => {
  const t = start(), s = { captureLabel: 'in', txOutputBlocked: true, txOutputLabel: 'out' };
  quiet(() => t.say(s));
  assert.strictEqual(t.noted, s);
  assert.deepStrictEqual(t.order, ['log', 'tx output', 'log']);
  const stopped = { status: 'stopped' };
  quiet(() => t.say(stopped));
  assert.strictEqual(t.noted, stopped, 'a bare stop is told too');
});
test('the voice level goes to the press, the VFO window and a running server', () => {
  const t = start(), level = (p) => { t.sent.length = 0; t.ipcMain.emit('remote-audio-tx-meter', {}, p); return t.sent.slice(); };
  assert.deepStrictEqual(level(0.1), [['press', 0.1]]);
  t.windows.set('vfo', { isDestroyed: () => false, webContents: { send: (ch, p) => t.sent.push([ch, p]) } });
  t.server = { running: false, sendToClient: (m) => t.sent.push(m) };
  assert.deepStrictEqual(level(0.2), [['press', 0.2], ['vfo-popout-tx-meter', 0.2]]);
  t.server.running = true;
  assert.deepStrictEqual(level(0.3), [['press', 0.3], ['vfo-popout-tx-meter', 0.3], { type: 'tx-meter', value: 0.3 }]);
  t.windows.set('vfo', { isDestroyed: () => true, webContents: { send: () => assert.fail('gone') } });
  assert.deepStrictEqual(level(0.4), [['press', 0.4], { type: 'tx-meter', value: 0.4 }]);
});

test('Linux capture: refused elsewhere; each has its own channel; stop, an error, a closed window and quit all end it', async () => {
  const real = { ...alsa }, asks = {}, ran = [];
  const ipcMain = { handle: (ch, fn) => { assert.ok(!asks[ch], ch + ' twice'); asks[ch] = fn; } };
  let here = false;
  Object.assign(alsa, {
    isAvailable: () => here, listDevices: () => ['hw:0,0'], _loadError: () => 'why',
    startCapture: (device, o) => { if (device === 'bad') throw new Error('busy'); const s = { rate: 48000, channels: 1, stops: 0, stop() { this.stops++; }, o }; ran.push(s); return s; },
  });
  try {
    const mod = require('../main/linux-sound-capture')({ ipcMain });
    mod.stopAll(); // before it was started: nothing to stop, no error
    mod.register();
    assert.deepStrictEqual([asks['alsa-available'](), asks['alsa-list-devices'](), asks['alsa-load-error']()], [false, ['hw:0,0'], 'why']);
    const sent = [], sender = { gone: false, isDestroyed() { return this.gone; }, send: (ch, d) => sent.push([ch, d]) };
    const go = (device = 'hw:0,0') => asks['alsa-start-capture']({ sender }, { device, rate: 44100, channels: 2, chunkFrames: 480, intervalMs: 7 });
    await assert.rejects(go(), /not available/);
    here = true;
    await assert.rejects(go('bad'), /alsa-start-capture: busy/);
    const a = await go(), b = await go(), c = await go();
    assert.ok(a.channel === 'alsa-audio-chunk-' + a.sessionId && a.rate === 48000 && new Set([a.channel, b.channel, c.channel]).size === 3);
    assert.deepStrictEqual([ran[0].o.rate, ran[0].o.channels, ran[0].o.chunkFrames, ran[0].o.intervalMs], [44100, 2, 480, 7]);
    ran[1].o.onAudio([1], { rate: 48000, channels: 1 });
    assert.deepStrictEqual(sent, [[b.channel, { samples: [1], rate: 48000, channels: 1 }]]);
    assert.deepStrictEqual([asks['alsa-stop-capture']({}, a.sessionId), ran[0].stops, asks['alsa-stop-capture']({}, a.sessionId)], [true, 1, false]);
    ran[1].o.onError(new Error('unplugged'));
    assert.deepStrictEqual(sent[1], [b.channel, { error: 'unplugged' }]);
    assert.strictEqual(asks['alsa-stop-capture']({}, b.sessionId), false);
    await go();
    mod.stopAll();
    assert.deepStrictEqual(ran.map((s) => s.stops), [1, 0, 1, 1]);
    mod.stopAll();
    assert.strictEqual(ran[2].stops, 1, 'once');
    await go(); sender.gone = true;
    ran[4].o.onAudio([1], {});
    assert.ok(ran[4].stops === 1 && sent.length === 2);
    ran[4].o.onError(new Error('late'));
    assert.strictEqual(sent.length, 2, 'nothing to a window that is gone');
    await go(); await go();
    ran[5].stop = () => { throw new Error('stuck'); };
    mod.stopAll();
    assert.strictEqual(ran[6].stops, 1, 'one that fails to stop does not keep the next one running');
  } finally { Object.assign(alsa, real); }
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message).slice(0, 700)); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
