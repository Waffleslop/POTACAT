'use strict';
// #1224: the first CW text of a session moved the phone's audio from the SDR
// to the radio. The CW copy (sidetone) made for the phone was mixed into the
// radio's audio, and building that mix swapped the outgoing track to it even
// while an SDR was what the phone listened to.
// Runs the whole script of renderer/remote-audio.html against fake WebRTC and
// WebAudio objects, driven through the same window.api events main.js sends.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const vm = require('vm');
const { readSrc } = require('./_src');

const html = readSrc(path.join(__dirname, '..', 'renderer', 'remote-audio.html'));
const scripts = [...html.matchAll(/<script>\n([\s\S]*?)<\/script>/g)].map((m) => m[1]);

const tick = () => new Promise((r) => setImmediate(r));

async function makeBridge() {
  const param = (value) => ({
    value, setValueAtTime() {}, linearRampToValueAtTime() {}, setTargetAtTime(v) { this.value = v; }, cancelScheduledValues() {},
  });
  let trackNo = 0;
  const makeTrack = (label) => ({ kind: 'audio', id: label + '-' + (++trackNo), label, enabled: true, stop() {}, addEventListener() {}, getSettings: () => ({}) });
  const makeStream = (label) => { const t = [makeTrack(label)]; return { getTracks: () => t, getAudioTracks: () => t }; };
  const started = []; // every sidetone oscillator started
  const played = [];  // every block of received audio played
  const node = (ctx, kind) => ({ ctx, kind, out: [], connect(n) { this.out.push(n); return n; }, disconnect() { this.out = []; } });
  class AudioContext {
    constructor() { this.state = 'running'; this.currentTime = 0; this.sampleRate = 48000; this.destination = node(this, 'speakers'); }
    createMediaStreamDestination() { const n = node(this, 'streamDest'); n.stream = makeStream('graph'); return n; }
    createMediaStreamSource() { return node(this, 'source'); }
    createGain() { const n = node(this, 'gain'); n.gain = param(1); return n; }
    createAnalyser() { const n = node(this, 'analyser'); n.fftSize = 2048; n.getFloatTimeDomainData = () => {}; n.getByteTimeDomainData = () => {}; return n; }
    createBuffer(c, len, rate) { return { duration: len / rate, getChannelData: () => new Float32Array(len) }; }
    createBufferSource() { const n = node(this, 'pcm'); n.start = () => played.push(n); return n; }
    createOscillator() { const n = node(this, 'osc'); n.frequency = param(0); n.start = () => started.push(n); n.stop = () => {}; return n; }
    async resume() {}
    async close() { this.state = 'closed'; }
  }
  const senders = [];
  class RTCPeerConnection {
    addTrack(track) {
      const s = { track, swaps: [], async replaceTrack(t) { this.swaps.push(t); this.track = t; } };
      senders.push(s);
      return s;
    }
    async createOffer() { return { type: 'offer', sdp: '' }; }
    async setLocalDescription() {}
    addEventListener() {}
    close() {}
  }
  const on = {};
  const api = new Proxy({}, { get: (_t, name) => (/^on[A-Z]/.test(name) ? (cb) => { on[name] = cb; } : () => {}) });
  const el = { srcObject: null, muted: false, volume: 1, play: async () => {}, setSinkId: async () => {}, addEventListener() {} };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    AudioContext, RTCPeerConnection,
    document: { getElementById: () => el, addEventListener() {} },
    navigator: { mediaDevices: { getUserMedia: async () => makeStream('rig'), enumerateDevices: async () => [], addEventListener() {} } },
    setInterval: () => 0, clearInterval() {}, setTimeout: () => 0, clearTimeout() {},
    CwSidetoneVoices: require('../lib/cw-sidetone-voices'),
    TxLevel: require('../lib/tx-level'),
    api, addEventListener() {},
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.TxEqChain = { create: () => ({ apply() {}, disconnect() {}, build() {}, update() {} }) };
  sandbox.window.TxEqChain = sandbox.TxEqChain;
  vm.createContext(sandbox);
  for (const s of scripts) vm.runInContext(s, sandbox, { filename: 'remote-audio.html' });

  // Which graph a node ends in: the track of the stream destination it reaches.
  const endTracks = (n, seen = new Set()) => {
    if (seen.has(n)) return [];
    seen.add(n);
    if (n.kind === 'streamDest') return [n.stream.getAudioTracks()[0]];
    return n.out.flatMap((m) => endTracks(m, seen));
  };
  const b = {
    on, started, senders,
    get sender() { return senders[senders.length - 1]; },
    async start() { await on.onStartAudio({ inputDeviceId: 'rig-in', iceServers: [] }); await tick(); },
    async sdr(active) { on.onKiwiActive(active); await tick(); },
    async direct() { on.onSmartSdrAudioFrame({ pcm: new Float32Array(16), sampleRate: 24000 }); await tick(); },
    // Send CW text; true when the phone hears the copy.
    async cw() {
      const from = started.length;
      on.onCwSidetonePlay({ text: 'E', wpm: 20, pitch: 600 });
      await tick();
      const osc = started.slice(from);
      return osc.length > 0 && osc.every((o) => endTracks(o).includes(b.sender.track));
    },
  };
  // The SDR's audio is in what the phone gets.
  b.hearsSdr = () => {
    on.onKiwiAudioFrame({ pcm: new Float32Array(16), sampleRate: 12000 });
    return endTracks(played[played.length - 1]).includes(b.sender.track);
  };
  await b.start();
  assert.ok(b.sender, 'the bridge started');
  assert.strictEqual(b.hearsSdr(), false, 'the bridge starts on the radio');
  return b;
}

test('SDR on: the first CW text leaves the phone on the SDR, and it hears the sidetone', async () => {
  const b = await makeBridge();
  await b.sdr(true);
  const sdrTrack = b.sender.track;
  assert.ok(b.hearsSdr());
  const swaps = b.sender.swaps.length;
  assert.strictEqual(await b.cw(), true, 'sidetone is in the audio the phone gets');
  assert.strictEqual(b.sender.track, sdrTrack, 'still the SDR');
  assert.ok(b.hearsSdr());
  assert.strictEqual(await b.cw(), true);
  assert.strictEqual(b.sender.swaps.length, swaps, 'the outgoing track was not touched');
});

test('the SDR audio is muted while transmitting, the sidetone is not', async () => {
  const b = await makeBridge();
  await b.sdr(true);
  await b.cw();
  const osc = b.started[b.started.length - 1];
  // osc -> envelope -> sidetone gain -> the outgoing stream, nothing else between
  const gain = osc.out[0].out[0];
  assert.strictEqual(gain.kind, 'gain');
  assert.strictEqual(gain.out[0].kind, 'streamDest');
});

test('radio: the first CW text still moves the phone onto radio + sidetone, once', async () => {
  const b = await makeBridge();
  assert.strictEqual(await b.cw(), true);
  assert.strictEqual(await b.cw(), true);
  assert.strictEqual(b.sender.swaps.length, 1);
});

test('radio, then SDR, then radio: the sidetone follows what the phone hears', async () => {
  const b = await makeBridge();
  assert.strictEqual(await b.cw(), true, 'radio');
  await b.sdr(true);
  const sdrTrack = b.sender.track;
  assert.strictEqual(await b.cw(), true, 'SDR, after a CW text on the radio');
  assert.strictEqual(b.sender.track, sdrTrack);
  await b.sdr(false);
  assert.notStrictEqual(b.sender.track, sdrTrack);
  assert.strictEqual(await b.cw(), true, 'back on the radio');
});

test('first CW text on the SDR, then back to the radio: radio audio and sidetone both work', async () => {
  const b = await makeBridge();
  const radioTrack = b.sender.track;
  await b.sdr(true);
  await b.cw();
  await b.sdr(false);
  assert.strictEqual(b.sender.track, radioTrack);
  assert.strictEqual(await b.cw(), true);
});

test('reconnect while on the SDR: still the SDR after a CW text', async () => {
  const b = await makeBridge();
  await b.sdr(true);
  await b.cw();
  await b.start(); // the phone reconnects: a new peer and sender
  const sdrTrack = b.sender.track;
  assert.ok(b.hearsSdr());
  assert.strictEqual(await b.cw(), true);
  assert.strictEqual(b.sender.track, sdrTrack);
});

test('bridge stopped and started again on the SDR: the sidetone uses the new graph', async () => {
  const b = await makeBridge();
  await b.sdr(true);
  await b.cw();
  b.on.onStopAudio();
  await b.start();
  assert.ok(b.hearsSdr());
  const sdrTrack = b.sender.track;
  assert.strictEqual(await b.cw(), true);
  assert.strictEqual(b.sender.track, sdrTrack);
});

test('direct radio audio (Flex, Icom network, TCI): the sidetone goes there, or to the SDR when that is chosen', async () => {
  const b = await makeBridge();
  await b.direct();
  const radioTrack = b.sender.track;
  assert.strictEqual(await b.cw(), true);
  assert.strictEqual(b.sender.track, radioTrack);
  await b.sdr(true);
  const sdrTrack = b.sender.track;
  assert.notStrictEqual(sdrTrack, radioTrack);
  assert.strictEqual(await b.cw(), true, 'heard on the SDR');
  assert.strictEqual(b.sender.track, sdrTrack);
});

test('no bridge open: a CW text plays nothing and throws nothing', async () => {
  const b = await makeBridge();
  await b.sdr(true);
  b.on.onStopAudio();
  const n = b.started.length;
  b.on.onCwSidetonePlay({ text: 'E', wpm: 20, pitch: 600 });
  assert.strictEqual(b.started.length, n);
});
