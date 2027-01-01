#!/usr/bin/env node
'use strict';
// #2132: a voice macro on a K4's network link played to this computer's
// speakers while the K4 was keyed. Now main sends it over the link: ready
// before the key-down, unkeyed when it is out. main.js's own handlers and
// dispatcher, the real CAT client and the real over; only the socket is a list.
// Run: node test/k4-macro-test.js
const { respawn, makeMain, mainIndex, origin, ipcHandlerText } = require('./_tx-main');
respawn(__filename);
const test = require('node:test');
const assert = require('node:assert');
const { CatClient } = require('../lib/cat');
const K4Over = require('../lib/k4-over');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const REC = Float32Array.from({ length: 1600 }, (_, i) => 0.5 * Math.sin(i / 5)); // 0.1 s at 16 kHz

function shack({ encoder = { encode: () => Buffer.from([1]) }, settings = {}, set = {}, jtcatSending = false } = {}) {
  const wire = [], said = [], ended = [];
  const cat = new CatClient();
  cat.connected = true;
  cat.transport = { write: (d) => { wire.push(String(d)); return true; } };
  cat.sendK4Audio = () => { if (wire[wire.length - 1] !== 'audio') wire.push('audio'); return true; };
  const main = makeMain({
    trace: { add() {}, problems: [] }, rig: cat, catTarget: { type: 'k4-network', host: 'k4' }, settings,
    set: {
      K4Over,
      k4OverIo: { link: () => (cat.connected ? cat : null), encoder: () => encoder, log() {}, overs: [{ active: () => jtcatSending }] },
      pttKeyGate: () => Promise.resolve(true),
      sayYaesuLanTxRefused: (text, where) => said.push({ text, where }),
      ...set,
    },
  });
  const s = main.scope;
  s.handleRemotePtt = main.handleRemotePtt;
  const names = ['k4JtcatTxTarget'];
  // eslint-disable-next-line no-new-func
  Object.assign(s, new Function('__s', `with (__s) { return (function () {
    ${names.map((n) => origin(n).fn).join('\n')}
    ${mainIndex().consts.get('k4Macro').text}
    return { ${names.join(', ')}, k4Macro };
  })(); }`)(s));
  // The window: told to stop, it says voice-macro-ptt off, as both windows do.
  const window = { isDestroyed: () => false, send: (ch) => { if (ch === 'stop-voice-macro') { ended.push(ch); main.ipc['voice-macro-ptt']({ sender: window }, false); } } };
  s.stopVoiceMacroIn = main.stopVoiceMacroIn;
  s.voiceMacroWhere = () => ['main', 'echocat'];
  s.Sculan10 = { TX_AUDIO_RATE: 16000 };
  s.yaesuLanBufferTxReady = () => false;
  // eslint-disable-next-line no-new-func
  const lan = new Function('__s', `with (__s) { return (${ipcHandlerText('voice-macro-lan')}); }`)(s);
  test.after(() => main.handleRemotePtt(false));
  return { s, main, cat, wire, said, ended, play: (samples = REC) => lan({ sender: window }, { samples, sampleRate: 16000, label: 'CQ' }), stop: () => main.ipc['voice-macro-ptt']({ sender: window }, false) };
}

test('a macro: TX;, its audio over the link, one RX;, and the window\'s button goes back', async () => {
  const k = shack();
  k.play();
  await wait(1200);
  assert.deepStrictEqual(k.wire, ['TX;', 'audio', 'RX;']);
  assert.strictEqual(k.ended.length, 1);
  assert.deepStrictEqual(k.said, []);
});

for (const [what, o, samples, words] of [
  ['the encoder did not load', { encoder: null }, REC, /encoder for the K4 did not load/],
  ['the recording is silent', {}, new Float32Array(1600), /recording is silent/],
  ['the radio is in CW', { set: { _currentMode: 'CW' } }, REC, /in CW/],
  ['JTCAT is sending on the link', { jtcatSending: true }, REC, /already sending/],
]) {
  test(`${what}: the radio is sent nothing at all, and the operator is told`, () => {
    const k = shack(o);
    k.play(samples);
    assert.deepStrictEqual(k.wire, []);
    assert.strictEqual(k.said.length, 1);
    assert.match(k.said[0].text, words);
    assert.match(k.said[0].text, /The radio was not keyed/);
    assert.strictEqual(k.ended.length, 1);
  });
}

test('pressed while someone is transmitting: refused, and their over goes on', () => {
  const k = shack();
  k.main.handleRemotePtt(true, { audio: false });
  k.play();
  assert.deepStrictEqual(k.wire, ['TX;']);
  assert.match(k.said[0].text, /already transmitting/);
});

test('the operator stops it: RX; at once, and nothing after it', async () => {
  const k = shack();
  k.play(Float32Array.from({ length: 48000 }, (_, i) => 0.5 * Math.sin(i / 5)));
  await wait(100);
  k.stop();
  await wait(300);
  assert.deepStrictEqual(k.wire, ['TX;', 'audio', 'RX;']);
});

test('the link drops during it: said, and the release is owed', async () => {
  const k = shack();
  k.play(Float32Array.from({ length: 48000 }, (_, i) => 0.5 * Math.sin(i / 5)));
  await wait(100);
  k.cat.connected = false;
  await wait(300);
  assert.match(k.said[0].text, /Transmission stopped: the K4 disconnected/);
  assert.strictEqual(k.main.scope._pttReleasePending, true);
});

test('a K4 with a sound device chosen: keyed and unkeyed by the window, as before', () => {
  const k = shack({ settings: { remoteAudioOutput: 'usb' } });
  k.main.ipc['voice-macro-ptt']({}, true);
  k.s.settings.remoteAudioOutput = ''; // changed while it plays: it is still unkeyed
  k.stop();
  assert.deepStrictEqual(k.wire, ['TX;', 'RX;']);
});
