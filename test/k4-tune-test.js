#!/usr/bin/env node
'use strict';
// #2132: Tune on a K4's network link keyed the radio and played its tone to
// this computer's speakers. main.js's own Tune, dispatcher and glue, the real
// CAT client and the real over; only the socket is a list.
// Run: node test/k4-tune-test.js
const { respawn, makeMain, mainIndex, origin } = require('./_tx-main');
respawn(__filename);
const test = require('node:test');
const assert = require('node:assert');
const { CatClient } = require('../lib/cat');
const K4Over = require('../lib/k4-over');
const K4JtcatTx = require('../lib/k4-jtcat-tx');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function shack({ encoder = {}, settings = {}, gain = 1 } = {}) {
  const wire = [], said = [], pages = [], pcm = [];
  const cat = new CatClient();
  cat.connected = true;
  cat.transport = { write: (d) => { wire.push(String(d)); return true; } };
  cat.sendK4Audio = () => { if (wire[wire.length - 1] !== 'audio') wire.push('audio'); return true; };
  const enc = encoder && { encode: (b) => { if (encoder.failAt && pcm.length >= encoder.failAt) throw new Error('boom'); pcm.push(new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))); return Buffer.from([1]); } };
  const main = makeMain({
    trace: { add() {}, problems: [] }, rig: cat, catTarget: { type: 'k4-network', host: 'k4' }, settings,
    set: {
      K4Over, K4JtcatTx, JTCAT_TUNE_DURATION_S: 2, JTCAT_TUNE_FREQ_HZ: 1500, ICOM_NETWORK_TX_AUDIO_ENABLED: true, _icomNetworkTransport: null,
      _jtcatDirectTxGainLevel: gain, _jtcatTuneTxActive: false,
      k4OverIo: { link: () => (cat.connected ? cat : null), encoder: () => enc, log() {}, overs: [] },
      pttKeyGate: () => Promise.resolve(true), k4JtcatSay: (t) => said.push(t), broadcastJtcatTuneState() {}, applyRaisedCosineFade() {},
      clampNumber: (v, lo, hi) => Math.min(hi, Math.max(lo, v)),
      jtcatTuneState: { active: false, toneHz: 0, endsAt: 0 },
      win: { isDestroyed: () => false, webContents: { send: (ch) => pages.push(ch) } },
    },
  });
  const s = main.scope;
  s.handleRemotePtt = main.handleRemotePtt;
  s.yaesuLanBufferTxReady = () => false;
  const names = ['k4JtcatTxTarget', 'jtcatDirectTxActive', 'jtcatTuneToneHz', 'makeSineToneSamples', '_stopDirectTuneTone', 'startJtcatTune', 'stopJtcatTune'];
  // eslint-disable-next-line no-new-func
  Object.assign(s, new Function('__s', `with (__s) { return (function () {
    ${names.map((n) => origin(n).fn).join('\n')}
    ${mainIndex().consts.get('k4Tune').text}
    return { ${names.join(', ')}, k4Tune }; })(); }`)(s));
  test.after(() => { s.stopJtcatTune(); main.handleRemotePtt(false); });
  return { s, main, cat, wire, said, pages, pcm };
}

test('the tone goes over the link, ready before the key, and Tune ends with one RX;', async () => {
  const k = shack({ gain: 0.5 });
  k.s.startJtcatTune({ toneHz: 1000 });
  assert.ok(k.pcm.length >= K4Over.READY_FRAMES, 'encoded before the key');
  await wait(200);
  k.s.stopJtcatTune();
  await wait(150);
  assert.deepStrictEqual(k.wire, ['TX;', 'audio', 'RX;']);
  assert.ok(!k.pages.includes('jtcat-tune-audio-start'), 'nothing on this computer\'s speakers');
  const f = k.pcm[4];
  let crossings = 0;
  for (let i = 1; i < f.length; i++) if ((f[i - 1] < 0) !== (f[i] < 0)) crossings++;
  assert.ok(Math.abs(crossings / 2 / (f.length / 12000) - 1000) < 20, 'the tone that was asked for');
  assert.ok(Math.abs(Math.max(...f) / 32767 - 0.5) < 0.02, 'at the drive of an FT8 over');
});

for (const [what, o, words] of [['the encoder did not load', { encoder: null }, /did not load/], ['the drive is at zero', { gain: 0 }, /silent/]]) {
  test(`${what}: the radio is sent nothing, Tune stays off, and it is said`, () => {
    const k = shack(o);
    k.s.startJtcatTune();
    assert.deepStrictEqual(k.wire, []);
    assert.strictEqual(k.s.jtcatTuneState.active, false);
    assert.match(k.said[0], words);
  });
}

test('the audio fails during Tune: released, off, and said', async () => {
  const k = shack({ encoder: { failAt: 7 } });
  k.s.startJtcatTune();
  await wait(500);
  assert.deepStrictEqual(k.wire, ['TX;', 'audio', 'RX;']);
  assert.strictEqual(k.s.jtcatTuneState.active, false);
  assert.match(k.said[0], /Transmission stopped: .*boom/);
});

test('a K4 with a sound device chosen: the tone plays into it, as before', () => {
  const k = shack({ encoder: null, settings: { remoteAudioOutput: 'usb' } });
  k.s.startJtcatTune();
  k.s.stopJtcatTune();
  assert.deepStrictEqual(k.wire, ['TX;', 'RX;']);
  assert.ok(k.pages.includes('jtcat-tune-audio-start'));
});
