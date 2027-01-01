#!/usr/bin/env node
'use strict';
// #2132: a phone's or browser's PTT on a K4's network link keyed the radio and
// its microphone went nowhere: main dropped the chunks unless a Flex stream was
// up. Here main.js's own PTT handler, chunk handler and voice glue run with the
// real CAT client and the real lib/k4-voice-tx.js; only the socket is a list.
// Run: node test/k4-voice-tx-test.js
const { respawn, makeMain, mainIndex, origin, ipcHandlerText } = require('./_tx-main');
respawn(__filename);
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { CatClient } = require('../lib/cat');
const K4Over = require('../lib/k4-over');
const K4VoiceTx = require('../lib/k4-voice-tx');
const { createVoiceHolder } = require('../lib/voice-holder');

const loud = (level = 0.5, n = 1440) => new Float32Array(n).fill(level); // 1440 at 24 kHz: one 60 ms frame

/** Two ECHOCAT devices' sockets and the server fields the voice rule reads. */
function socket(id, pass) { return { id, readyState: 1, _authenticated: true, _pttClientId: id.padEnd(22, 'x'), _passSession: pass || null }; }

function shack({ encoder = {}, settings = {}, set = {} } = {}) {
  const wire = [], levels = [], said = [];
  const cat = new CatClient();
  cat.connected = true;
  cat.transport = { write: (d) => { wire.push(Buffer.isBuffer(d) ? 'audio' : String(d)); return true; } };
  cat.sendK4Audio = () => { wire.push('audio'); return true; };
  const enc = encoder && { encode: (b) => { if (encoder.fail) throw new Error('boom'); levels.push(b.readInt16LE(0) / 32767); return Buffer.from([1]); } };
  const phone = socket('phone'), other = socket('other');
  const main = makeMain({
    trace: { add() {}, problems: [] }, rig: cat, catTarget: { type: 'k4-network', host: 'k4' }, settings,
    set: {
      K4Over, K4VoiceTx,
      k4OverIo: { link: () => (cat.connected ? cat : null), encoder: () => enc, log() {}, overs: [] },
      _getK4OpusEncoder: () => enc,
      _audioStartRequestedAt: 0, remoteAudioWin: { isDestroyed: () => false }, _icomNetworkTransport: null, yaesuLanTransport: () => null,
      _buildAudioBridgeConfig: () => ({ txGuardMs: 0 }),
      ...set,
    },
  });
  const s = main.scope;
  Object.assign(s.remoteServer, {
    _clients: new Set([phone]), _audioWs: phone, _pttOwnerWs: null,
    _pttIdentity: (ws) => ({ id: ws._pttClientId, scope: ws._passSession ? 'pass:x' : 'owner', deviceId: '' }),
    sendToClient: (m) => said.push(m),
    forcePttRelease() { this._pttActive = false; this._pttOwnerWs = null; },
  });
  s.voiceHolder = createVoiceHolder(() => s.remoteServer);
  s.voiceHolder.noteAudio();
  // main.js's own lines.
  const names = ['k4JtcatTxTarget', 'k4PhoneVoiceStop', 'k4PhoneVoiceRefused', '_resetK4TxBuf'];
  s.handleRemotePtt = main.handleRemotePtt;
  // eslint-disable-next-line no-new-func
  Object.assign(s, new Function('__s', `with (__s) { return (function () {
    ${names.map((n) => origin(n).fn).join('\n')}
    ${mainIndex().consts.get('k4VoiceTx').text}
    return { ${names.join(', ')}, k4VoiceTx, chunkIn: (${ipcHandlerText('dax-tx-chunk')}) }; })(); }`)(s));
  test.after(() => main.handleRemotePtt(false));
  const ptt = (state, ws = phone) => {
    s.remoteServer._pttActive = state;
    s.remoteServer._pttOwnerWs = state ? ws : null;
    main.on.ptt({ state });
  };
  const speak = (level, from = 'bridge') => s.chunkIn({ sender: from }, loud(level));
  return { s, main, cat, wire, levels, said, phone, other, ptt, speak };
}

test('the phone\'s voice goes over the K4 link, between TX; and RX;', () => {
  const k = shack();
  k.speak(0.5);
  k.ptt(true);
  k.speak(0.5);
  k.speak(0.25);
  k.ptt(false);
  k.speak(0.5);
  assert.deepStrictEqual(k.wire, ['TX;', 'audio', 'audio', 'RX;']);
  assert.deepStrictEqual(k.levels.map((v) => v.toFixed(2)), ['0.50', '0.25']);
});

test('what was left of one over is never the start of the next', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const k = shack({ set: { _buildAudioBridgeConfig: () => ({ txGuardMs: 120 }) } });
  k.ptt(true);
  k.s.chunkIn({}, loud(0.9, 1000)); // under one frame
  k.ptt(false);
  t.mock.timers.tick(20);
  k.ptt(true);
  k.speak(0.9); // still the audio the phone's guard delay held at the release
  t.mock.timers.tick(120 + K4VoiceTx.LATE_MS);
  k.speak(0.5);
  assert.deepStrictEqual(k.levels.map((v) => v.toFixed(2)), ['0.50']);
});

test('another device keys: the voice on the audio link is not theirs, and stays off the air', () => {
  const k = shack();
  k.s.remoteServer._clients.add(k.other);
  k.ptt(true, k.other);
  k.speak(0.5);
  assert.deepStrictEqual(k.wire, ['TX;'], 'keyed as before: they may be at the radio');
});

test('the audio link moves to another device: nothing goes out until its own audio is up', () => {
  const k = shack();
  k.s.remoteServer._clients.add(k.other);
  k.s.remoteServer._audioWs = k.other;
  k.s.voiceHolder.noteAudio();
  k.s._audioStartRequestedAt = 5;
  k.ptt(true, k.other);
  k.speak(0.9);
  k.s._audioStartRequestedAt = 0;
  k.speak(0.5);
  assert.deepStrictEqual(k.levels.map((v) => v.toFixed(2)), ['0.50']);
});

test('the same page back on a new connection still has its voice; a guest is not the owner', () => {
  const k = shack();
  k.ptt(true, { ...k.phone });
  k.speak(0.5);
  assert.strictEqual(k.levels.length, 1);
  k.ptt(false);
  k.ptt(true, { ...k.phone, _passSession: { code: 'x' } });
  k.speak(0.5);
  assert.strictEqual(k.levels.length, 1);
});

test('/api/ptt: the only device\'s voice goes out; not with two devices, and never a guest\'s', () => {
  const k = shack();
  k.ptt(true, null);
  k.speak(0.5);
  k.s.remoteServer._clients.add(k.other);
  k.speak(0.5);
  k.s.remoteServer._clients.delete(k.other);
  k.phone._passSession = { code: 'x' };
  k.speak(0.5);
  assert.strictEqual(k.levels.length, 1);
});

test('a key-down that is not the phone\'s PTT carries no phone voice', () => {
  const k = shack();
  k.main.handleRemotePtt(true, { audio: false });
  k.speak(0.5);
  k.main.handleRemotePtt(false);
  // The phone's over ended by a time limit, not its own release; then JTCAT keys.
  k.ptt(true);
  k.main.handleRemotePtt(false);
  k.main.handleRemotePtt(true, { audio: true, emission: 'DATA', txKind: 'ft8' });
  k.speak(0.5);
  assert.deepStrictEqual(k.levels, []);
});

test('an over ended by a time limit or the SWR guard, with the phone still holding PTT: no more voice', () => {
  const k = shack();
  k.ptt(true);
  k.speak(0.5);
  k.main.handleRemotePtt(false); // not the phone's own release
  k.speak(0.5);
  assert.deepStrictEqual(k.wire, ['TX;', 'audio', 'RX;']);
});

test('while a prepared over is on the link, or before the TX; is out, no voice is mixed in', () => {
  const k = shack();
  let sending = true;
  k.s.k4OverIo.overs.push({ active: () => sending });
  k.ptt(true);
  k.speak(0.5);
  sending = false;
  k.s._pttKeyPending = Promise.resolve();
  k.speak(0.5);
  assert.deepStrictEqual(k.levels, []);
});

test('no encoder: not keyed, and the phone is told what to pick', () => {
  const k = shack({ encoder: null });
  k.ptt(true);
  assert.deepStrictEqual(k.wire, []);
  assert.ok(k.said.some((m) => m.type === 'tune-blocked' && /TX audio out/.test(m.reason)));
  assert.ok(k.said.some((m) => m.type === 'ptt-applied' && m.state === false));
});

test('no encoder, but the voice does not need it: keyed as before', () => {
  for (const [what, o] of [
    ['a sound device is chosen', { settings: { remoteAudioOutput: 'usb' } }],
    ['ECHOCAT audio is off', { set: { remoteAudioWin: null } }],
    ['CW', { set: { _currentMode: 'CW' } }],
  ]) {
    const k = shack({ encoder: null, ...o });
    k.ptt(true);
    assert.deepStrictEqual(k.wire, ['TX;'], what);
  }
});

test('the encoder fails during the over: released, and said', () => {
  const k = shack({ encoder: { fail: true } });
  k.ptt(true);
  k.speak(0.5);
  k.speak(0.5);
  assert.deepStrictEqual(k.wire, ['TX;', 'RX;']);
  assert.ok(k.said.some((m) => /Transmission stopped: boom/.test(m.reason || '')));
});

// ── the VFO window's PTT ──
function vfoShack(o = {}) {
  const k = shack(o);
  const page = { tune: [] };
  k.s.vfoPopoutWin = { isDestroyed: () => false, webContents: { send: (ch, m) => { if (ch === 'tune-blocked') page.tune.push(m); } } };
  k.s.sayYaesuLanTxRefused = (why, where) => { if (where.includes('vfo')) page.tune.push(why); };
  return { ...k, page, vfoPtt: (state) => k.main.ipc['naked-ptt']({}, state), vfoSpeak: (l) => k.speak(l, k.s.vfoPopoutWin.webContents) };
}

test('the VFO window\'s microphone goes over the link while its PTT is held, and the phone\'s does not mix in', () => {
  const k = vfoShack();
  k.vfoPtt(true);
  k.vfoSpeak(0.5);
  k.speak(0.9); // the audio bridge
  k.ptt(true); // the phone presses during the VFO window's over
  k.speak(0.9);
  k.vfoSpeak(0.25);
  k.vfoPtt(false);
  k.vfoSpeak(0.5);
  assert.deepStrictEqual(k.levels.map((v) => v.toFixed(2)), ['0.50', '0.25']);
});

test('the phone\'s over: the VFO window\'s microphone does not mix in', () => {
  const k = vfoShack();
  k.ptt(true);
  k.vfoPtt(true);
  k.vfoSpeak(0.9);
  k.speak(0.5);
  assert.deepStrictEqual(k.levels.map((v) => v.toFixed(2)), ['0.50']);
});

test('the VFO window\'s PTT is never refused or let go for its audio: a microphone at the radio may carry the voice', () => {
  for (const encoder of [null, { fail: true }]) {
    const k = vfoShack({ encoder });
    k.vfoPtt(true);
    k.vfoSpeak(0.5);
    k.vfoSpeak(0.5);
    assert.deepStrictEqual(k.wire, ['TX;']);
    assert.strictEqual(k.page.tune.length, 1, 'said once');
    assert.match(k.page.tune[0], /not reaching the K4.*TX audio out/);
  }
});

test('the audio bridge: over the link by route, into the chosen sound device otherwise', () => {
  const cfg = origin('_buildAudioBridgeConfig').fn;
  const build = (output) => {
    const s = { settings: { catTarget: { type: 'k4-network' }, remoteAudioOutput: output }, tciRigTarget: () => null, smartSdrAudio: null,
      _icomNetworkTransport: null, yaesuLanVoiceRoute: () => false, _turnIceServers: null, _turnExpiresAt: 0, _turnIceServersResolved: null, cat: { connected: true } };
    // eslint-disable-next-line no-new-func
    return new Function('__s', `with (__s) { ${origin('k4JtcatTxTarget').fn}\n${cfg}\nreturn _buildAudioBridgeConfig(); }`)(new Proxy(s, { has: (t, k) => typeof k === 'string' && k !== '__s', get: (t, k) => (k in t ? t[k] : k in globalThis ? globalThis[k] : () => 0) }));
  };
  assert.strictEqual(build('').daxTxDirect, true);
  assert.strictEqual(build('usb').daxTxDirect, false);
  assert.strictEqual(build('usb').k4, true);
  // With a sound device for the voice, the receive audio still comes over the link: never the computer's microphone.
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'remote-audio.html'), 'utf8');
  assert.match(html, /else if \(config\.daxTxDirect \|\| config\.k4\) \{[\s\S]{0,400}silentStandInStream\(\)/);
});
