#!/usr/bin/env node
'use strict';
// #2132: multi-slice JTCAT on a K4's network link keyed the radio and played
// its tones to this computer's speakers. The whole 'jtcat-start-multi' handler
// of main.js runs here with the real dispatcher, CAT
// client and over; the socket, the engines and the slice manager are stand-ins.
// Run: node test/k4-multi-slice-test.js
const { respawn, makeMain, origin, ipcHandlerText } = require('./_tx-main');
respawn(__filename);
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { CatClient } = require('../lib/cat');
const K4Over = require('../lib/k4-over');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const TONES = Float32Array.from({ length: 6000 }, (_, i) => 0.5 * Math.sin(i));

class Engine extends EventEmitter {
  constructor() { super(); this._mode = 'FT8'; this._txActive = false; }
  start() { this._txActive = true; this.emit('tx-start', { samples: TONES, message: 'CQ TEST', offsetMs: 400, slot: 'even', freq: 1500 }); }
  txComplete() { if (!this._txActive) return; this._txActive = false; this.emit('tx-end'); }
}

function shack({ encoder = { encode: () => Buffer.from([1]) }, settings = {} } = {}) {
  const wire = [], said = [], pages = [];
  const cat = new CatClient();
  cat.connected = true;
  cat.transport = { write: (d) => { wire.push(String(d)); return true; } };
  cat.sendK4Audio = () => { if (wire[wire.length - 1] !== 'audio') wire.push('audio'); return true; };
  const engine = new Engine(), otherSlice = new Engine();
  const main = makeMain({
    trace: { add() {}, problems: [] }, rig: cat, catTarget: { type: 'k4-network', host: 'k4' }, settings,
    set: {
      K4Over, _jtcatDirectTxGainLevel: 1, JTCAT_RENDERER_TX_DELAY_MS: 10,
      k4JtcatOver: K4Over.createK4Over({ link: () => (cat.connected ? cat : null), encoder: () => encoder, log() {}, name: 't' }),
      jtcatNetworkTxStartDelayMs: () => 500, jtcatPeriodUtc: () => 'this period', k4JtcatSay: (t) => said.push(t),
      win: { isDestroyed: () => false, webContents: { send: (ch) => pages.push(ch) } },
    },
  });
  const s = main.scope;
  Object.assign(s, { handleRemotePtt: main.handleRemotePtt, ft8Engine: otherSlice, k4JtcatPrepare: main.k4JtcatPrepare, ownTxPrivilegeRefused: () => false,
    jtcatRendererTxPayload: () => ({}), jtcatManager: { txSliceId: 'a', setSlotLock() {}, setTxHold() {}, startSlice: () => engine, setDialFreq() {}, on() {}, engine: otherSlice } });
  s.remoteServer.hasClient = () => false;
  // What the handler calls that has nothing to do with the over does nothing here.
  const quiet = new Proxy(s, { has: (t, k) => typeof k === 'string' && k !== '__s',
    get: (t, k) => (k in t ? t[k] : k in globalThis ? globalThis[k] : /^(_jtcat|jtcatAutoCqW)/.test(String(k)) ? { clear() {}, set() {}, release() {} } : () => false),
    set: (t, k, v) => { t[k] = v; return true; } });
  // eslint-disable-next-line no-new-func
  const api = new Function('__s', `with (__s) { return (function () {
    ${['k4JtcatTxTarget', 'jtcatRefuseTx', 'k4JtcatTx'].map((n) => origin(n).fn).join('\n')}
    return { k4JtcatTxTarget, jtcatRefuseTx, k4JtcatTx, multi: (${ipcHandlerText('jtcat-start-multi')}) }; })(); }`)(quiet);
  Object.assign(s, api);
  api.multi({}, [{ sliceId: 'a', band: '20m', freqKhz: 14074 }]);
  test.after(() => main.handleRemotePtt(false));
  return { s, cat, wire, said, pages, engine };
}

test('a slice\'s over goes over the link, between TX; and RX;', async () => {
  const k = shack();
  k.engine.start();
  await wait(1800);
  assert.deepStrictEqual(k.wire, ['TX;', 'audio', 'RX;']);
  assert.strictEqual(k.engine._txActive, false);
  assert.ok(!k.pages.includes('jtcat-tx-audio'), 'nothing on this computer\'s speakers');
});

test('no audio ready: never keyed, still released, said, and counted as a try', () => {
  const k = shack({ encoder: null });
  k.engine.start();
  assert.deepStrictEqual(k.wire, ['RX;'], 'multi-slice always sends RX; at tx-end');
  assert.strictEqual(k.said.length, 1);
  assert.strictEqual(k.engine._lastTxPeriodKey, 'this period');
  assert.strictEqual(k.engine._txActive, false);
});

test('halted: RX; at once, and no more audio', async () => {
  const k = shack();
  k.engine.start();
  await wait(150);
  k.engine.txComplete();
  await wait(200);
  assert.deepStrictEqual(k.wire, ['TX;', 'audio', 'RX;']);
});

test('the audio fails during the over: released, and said', async () => {
  let n = 0;
  const k = shack({ encoder: { encode: () => { if (++n > 6) throw new Error('boom'); return Buffer.from([1]); } } });
  k.engine.start();
  await wait(700);
  assert.deepStrictEqual(k.wire, ['TX;', 'audio', 'RX;']);
  assert.match(k.said[0], /Transmission stopped/);
});

test('a K4 with a sound device chosen: the tones play into it, as before', async () => {
  const k = shack({ encoder: null, settings: { remoteAudioOutput: 'usb' } });
  k.engine.start();
  await wait(50);
  k.engine.txComplete();
  assert.deepStrictEqual(k.wire, ['TX;', 'RX;']);
  assert.ok(k.pages.includes('jtcat-tx-audio'));
});
