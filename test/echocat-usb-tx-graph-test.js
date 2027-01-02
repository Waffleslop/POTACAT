#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// KM0JPR (IC-7300 over its USB CODEC, ECHOCAT iOS), 2026-09-27: "I'm still
// getting weak TX to the radio via Echocat on iPhone" — ALC and power well
// below the stock mic. On a USB CODEC rig the bridge played the phone's mic
// through a bare <audio> element: unity gain, TX drive above 100% clamped,
// and the TX EQ + compressor (whose own comment names the IC-7300) and the
// first-syllable guard existed only on the Flex dax_tx path. The route is now
// a WebAudio graph into the radio's input: guard -> drive -> EQ -> TX gate.
// These run the bridge's own functions against a recording AudioContext.
// Run: node test/echocat-usb-tx-graph-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
const html = readSrc(path.join(__dirname, '..', 'renderer', 'remote-audio.html')).replace(/\r\n/g, '\n');
const eqSrc = readSrc(path.join(__dirname, '..', 'renderer', 'tx-eq-chain.js'));

function slice(from, to) {
  const a = html.indexOf(from), b = html.indexOf(to, a + 1);
  assert.ok(a >= 0 && b > a, `cannot find ${from}`);
  return html.slice(a, b);
}

// A recording WebAudio stand-in: nodes remember what they connect to.
function makeEnv({ sinkFails = false, elementFails = false } = {}) {
  const dev = { sinkFails, elementFails, list: [{ kind: 'audiooutput', deviceId: 'usb-codec-id' }], onChange: null };
  const navigator = { mediaDevices: { addEventListener: (_n, cb) => { dev.onChange = cb; }, enumerateDevices: async () => dev.list } };
  const made = [];
  class Param { constructor(v) { this.value = v; this.targets = []; } setTargetAtTime(v) { this.value = v; this.targets.push(v); } cancelScheduledValues() {} }
  class Node {
    constructor(kind) { this.kind = kind; this.out = []; made.push(this); }
    connect(n) { this.out.push(n); return n; }
    disconnect() { this.out = []; }
  }
  class Ctx {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = new Node('destination'); this.sinkId = ''; this.closed = false; Ctx.last = this; }
    async setSinkId(id) { if (dev.sinkFails) throw new Error('NotFoundError'); this.sinkId = id; }
    createMediaStreamSource() { return new Node('source'); }
    createDelay() { const n = new Node('delay'); n.delayTime = new Param(0); return n; }
    createGain() { const n = new Node('gain'); n.gain = new Param(1); return n; }
    createBiquadFilter() { const n = new Node('biquad'); n.frequency = new Param(0); n.gain = new Param(0); n.Q = new Param(0); return n; }
    createDynamicsCompressor() { const n = new Node('compressor'); for (const k of ['threshold', 'knee', 'ratio', 'attack', 'release']) n[k] = new Param(0); return n; }
    async resume() {}
    async close() { this.closed = true; }
  }
  const audioEl = { muted: false, volume: 1, srcObject: null, async setSinkId(id) { if (dev.elementFails) throw new Error('Requested device not found'); this.sink = id; } };
  const notes = [];
  const saved = { id: 'usb-codec-id' };
  const window = { api: { sendAudioStatus: (m) => notes.push(m), onTxDriveUpdate() {}, onTxEqUpdate() {}, getTxOutputId: async () => saved.id } };
  const sandbox = new Function('window', 'AudioContext', 'audioEl', 'TxLevel', 'navigator', `
    ${eqSrc}
    const TxEqChain = window.TxEqChain;
    let kiwiTxMuted = false;
    ${slice('let _txSinkRoute = false;', '// --- TX EQ + Compressor ---')}
    const _txEqChain = TxEqChain.create();
    let _txEqState = { enabled: false, preset: 'ragchew' };
    ${slice('let _txDrivePct = 100;', 'window.api.onTxDriveUpdate(')}
    ${slice('async function startSinkTxGraph(', 'function stopDaxTxTap() {')}
    return {
      start: startSinkTxGraph, stop: stopSinkTxGraph, recheck: recheckTxOutput,
      open(cfg) { _txSinkRoute = true; return openSinkTx({}, cfg); },
      blocked: () => _txSinkBlocked, halt: () => clearInterval(_txSinkRetry),
      txEdge(on) { kiwiTxMuted = on; ${slice("  if (_sinkTxGate && _sinkTxCtx) {\n    const t", '  // SmartSDR-direct path needs the same')} },
      setDrive(p) { _txDrivePct = p; _applyTxDrive(); },
      setTx(on) { kiwiTxMuted = on; const t = 0; if (_sinkTxGate) _sinkTxGate.gain.setTargetAtTime(on ? 1 : 0, t, 0.005); },
      state: () => ({ drive: _txDriveGain, gate: _sinkTxGate, delay: _sinkTxDelay, legacy: _txSinkLegacy, ctx: _sinkTxCtx }),
    };
  `);
  const bridge = sandbox(window, Ctx, audioEl, require('../lib/tx-level'), navigator); // the page loads ../lib/tx-level.js (#1177)
  return { bridge, audioEl, notes, made, Ctx, dev, saved };
}

// Follow first-connection edges from a node to the destination.
function pathFrom(node) {
  const kinds = [];
  let n = node;
  for (let i = 0; n && i < 20; i++) { kinds.push(n.kind); n = n.out[0]; }
  return kinds;
}

console.log('ECHOCAT USB CODEC TX graph');

(async () => {
  await test('the mic goes to the radio\'s own output device through the graph, element muted', async () => {
    const { bridge, audioEl, Ctx } = makeEnv();
    await bridge.start({}, 'usb-codec-id', { enabled: false }, 120);
    assert.strictEqual(Ctx.last.sinkId, 'usb-codec-id');
    assert.strictEqual(audioEl.muted, true, 'the element must not play the mic too');
    const st = bridge.state();
    assert.strictEqual(st.legacy, false);
    assert.deepStrictEqual(pathFrom(st.delay), ['delay', 'gain', 'gain', 'destination'], 'guard -> drive -> gate -> radio');
  });

  await test('TX drive above 100% is applied, not clamped (KM0JPR)', async () => {
    const { bridge, notes } = makeEnv();
    await bridge.start({}, 'usb-codec-id', { enabled: false }, 0);
    bridge.setDrive(180);
    assert.strictEqual(bridge.state().drive.gain.value, 1.8);
    assert.ok(!notes.some((n) => n && /clamped/.test(n.note || '')), 'no clamp note on the graph route');
  });

  await test('the TX EQ + compressor sits between drive and gate when enabled', async () => {
    const { bridge } = makeEnv();
    await bridge.start({}, 'usb-codec-id', { enabled: true, preset: 'ragchew' }, 0);
    const p = pathFrom(bridge.state().drive);
    assert.ok(p.includes('compressor'), `path ${p.join(' -> ')}`);
    assert.strictEqual(p[p.length - 2], 'gain', 'the gate is the last node');
    assert.strictEqual(p[p.length - 1], 'destination');
  });

  await test('the gate is closed on receive and opens with TX', async () => {
    const { bridge } = makeEnv();
    await bridge.start({}, 'usb-codec-id', { enabled: false }, 0);
    assert.strictEqual(bridge.state().gate.gain.value, 0, 'no mic into the radio on receive (OH7DSQ)');
    bridge.setTx(true);
    assert.strictEqual(bridge.state().gate.gain.value, 1);
    bridge.setTx(false);
    assert.strictEqual(bridge.state().gate.gain.value, 0);
  });

  await test('a device the graph cannot open throws (the caller falls back and says so)', async () => {
    const { bridge } = makeEnv({ sinkFails: true });
    await assert.rejects(() => bridge.start({}, 'gone-id', { enabled: false }, 0));
    bridge.stop();
    assert.strictEqual(bridge.state().ctx, null);
  });

  await test('the caller falls back to the element route and reports it (source guard)', () => {
    const at = html.indexOf('_txSinkRoute = true;');
    const branch = html.slice(at, html.indexOf('// PC-side TX peak meter', at));
    assert.ok(/await openSinkTx\(event\.streams\[0\], config\)/.test(branch));
    assert.ok(!/setSinkId/.test(branch), 'one place opens the device');
  });

  const CFG = { outputDeviceId: 'usb-codec-id', txEq: { enabled: false }, txGuardMs: 0 };
  await test('no graph, but the element can open the device: the mic plays there, only while keyed', async () => {
    const { bridge, audioEl, notes } = makeEnv({ sinkFails: true });
    await bridge.open(CFG);
    assert.strictEqual(audioEl.sink, 'usb-codec-id');
    assert.strictEqual(bridge.blocked(), false);
    assert.strictEqual(audioEl.muted, true);
    bridge.txEdge(true);
    assert.strictEqual(audioEl.muted, false);
    assert.ok(notes.some((n) => /TX audio graph unavailable/.test(n.note || '')), 'the fallback is reported');
  });

  await test('#1414: the device is missing: the mic never plays on another output, keyed or not', async () => {
    const { bridge, audioEl, notes } = makeEnv({ sinkFails: true, elementFails: true });
    await bridge.open(CFG);
    assert.strictEqual(audioEl.muted, true);
    bridge.txEdge(true);
    assert.strictEqual(audioEl.muted, true, 'this used to unmute on the PC default output');
    bridge.halt();
    assert.ok(notes.some((n) => n.txOutputBlocked === true && /Failed to set output device/.test(n.error)));
  });

  await test('#1414: the device comes back: the route opens again by itself', async () => {
    const { bridge, notes, dev } = makeEnv({ sinkFails: true, elementFails: true });
    dev.list = [{ kind: 'audiooutput', deviceId: 'speakers' }];
    await bridge.open(CFG);
    await bridge.recheck();
    assert.strictEqual(bridge.blocked(), true, 'still missing');
    dev.sinkFails = dev.elementFails = false;
    dev.list.push({ kind: 'audiooutput', deviceId: 'usb-codec-id' });
    await bridge.recheck();
    assert.strictEqual(bridge.blocked(), false);
    assert.ok(bridge.state().gate, 'the graph is up');
    assert.strictEqual(notes[notes.length - 1].txOutputBlocked, false);
  });

  await test('#1414: it comes back under a new id, with the operator\'s EQ; a retry that fails says nothing new', async () => {
    const { bridge, notes, dev, saved } = makeEnv({ sinkFails: true, elementFails: true });
    await bridge.open({ ...CFG, txEq: { enabled: true, preset: 'ragchew' } });
    const said = notes.length;
    await bridge.recheck(); // listed, but still will not open
    assert.strictEqual(bridge.blocked(), true);
    assert.strictEqual(notes.length, said);
    dev.sinkFails = dev.elementFails = false;
    dev.list = [{ kind: 'audiooutput', deviceId: 'usb-codec-new' }];
    saved.id = 'usb-codec-new';
    await bridge.recheck();
    assert.strictEqual(bridge.blocked(), false);
    assert.strictEqual(bridge.state().ctx.sinkId, 'usb-codec-new');
    assert.ok(pathFrom(bridge.state().drive).includes('compressor'), 'EQ and compressor are back');
    bridge.halt();
  });

  await test('#1414: the device is pulled out during a session: closed; an unlisted one that opened is left alone', async () => {
    const a = makeEnv();
    await a.bridge.open(CFG);
    a.dev.list = [{ kind: 'audiooutput', deviceId: 'speakers' }];
    await a.bridge.recheck();
    assert.strictEqual(a.bridge.blocked(), true);
    assert.strictEqual(a.bridge.state().ctx, null);
    const b = makeEnv();
    b.dev.list = [{ kind: 'audiooutput', deviceId: 'speakers' }];
    await b.bridge.open(CFG);
    await b.bridge.recheck();
    assert.strictEqual(b.bridge.blocked(), false);
  });

  await test('#1414: with no device picked nothing is refused (the system default, as before)', async () => {
    const { bridge } = makeEnv();
    await bridge.open({ ...CFG, outputDeviceId: '' });
    await bridge.recheck();
    assert.strictEqual(bridge.blocked(), false);
  });

  await test('#1414: main refuses the phone\'s PTT while the bridge has no output, before anything keys', () => {
    const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
    const at = main.indexOf("remoteServer.on('ptt', ({ state }) => {");
    const h = main.slice(at, main.indexOf('// Scan on/off sync', at));
    const body = h.slice(h.indexOf('{ state }) => {') + 15, h.lastIndexOf('});'));
    const run = (state, o = {}) => {
      const did = [];
      new Function('state', '_echoTxOutputBlocked', 'isRemoteMode', '_currentMode', 'sendCatLog', 'remoteServer', 'win', 'noteRemoteTxPress',
        body.slice(0, body.indexOf('// One line per press')) + '; noteRemoteTxPress();')(
        state, o.blocked !== false, () => !!o.remote, o.mode || 'LSB', () => {},
        { forcePttRelease: () => did.push('refused'), sendToClient: (m) => did.push(m.type + ':' + (m.type === 'tune-blocked' ? /^PTT refused: .*Audio Devices/.test(m.reason) : m.state)) }, null, () => did.push('keys'));
      return did.join(' ');
    };
    assert.strictEqual(run(true), 'refused tune-blocked:true ptt-applied:false', 'the phone is told why');
    assert.strictEqual(run(false), 'keys', 'a release always passes');
    assert.strictEqual(run(true, { blocked: false }), 'keys');
    assert.strictEqual(run(true, { mode: 'CW' }), 'keys');
    assert.strictEqual(run(true, { remote: true }), 'keys');
    assert.ok(/_echoTxOutputBlocked = status\.txOutputBlocked;/.test(main));
  });

  await test('main.js: the reports are wired up, and the audio window stopping opens the voice again', () => {
    const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
    for (const call of ['remoteAudioStatus.register();', 'linuxSoundCapture.register();', 'linuxSoundCapture.stopAll();']) assert.ok(main.includes('\n  ' + call), call);
    assert.match(main, /require\('\.\/main\/remote-audio-status'\)\(\{[^}]*noteTxOutput: noteEchoTxOutput,/);
    const at = main.indexOf('function noteEchoTxOutput('), log = [];
    const g = new Function('sendCatLog', 'let _echoTxOutputBlocked = false;' + main.slice(at, main.indexOf('\n}', at) + 2)
      + 'return (s) => { noteEchoTxOutput(s); return _echoTxOutputBlocked; };')((l) => log.push(l));
    assert.deepStrictEqual([g({ txOutputBlocked: true }), g({ warning: 'x' }), log.length], [true, true, 0]);
    assert.deepStrictEqual([g({ txOutputBlocked: false }), log.length], [false, 1]);
    g({ txOutputBlocked: true });
    assert.deepStrictEqual([g({ status: 'started' }), g({ status: 'stopped' })], [true, false]);
  });

  await test('teardown closes the graph and live EQ updates reach it (source guard)', () => {
    const stop = html.slice(html.indexOf('window.api.onStopAudio('), html.indexOf('window.api.onStopAudio(') + 600);
    assert.ok(/stopSinkTxGraph\(\);/.test(stop));
    const eq = html.slice(html.indexOf('window.api.onTxEqUpdate('), html.indexOf('window.api.onTxEqUpdate(') + 900);
    assert.ok(/_sinkTxCtx && _txDriveGain && _sinkTxGate/.test(eq));
  });

  console.log(`\nECHOCAT USB CODEC TX graph: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
