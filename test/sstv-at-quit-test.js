#!/usr/bin/env node
'use strict';
// #1445: SSTV's clean-up at quit called two functions that do not exist there,
// inside a try that hid it, so none of it ran.
// Run: node test/sstv-at-quit-test.js
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const vm = require('node:vm');
const { readSrc } = require('./_src');
const { stopSstvAtQuit } = require('../lib/sstv-at-quit');
const { SendGate } = require('../lib/sstv-quiet-wait');

const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
const quit = main.slice(main.indexOf('function gracefulCleanup() {'), main.indexOf('\n}\n', main.indexOf('function gracefulCleanup() {')) + 2);

test('a waiting picture is never sent, the decoders stop, the heartbeat ends', async () => {
  const seen = [];
  let sent = 0;
  const gate = new SendGate({ onSend: () => sent++, onStatus() {}, onGiveUp() {}, onCancel: (_p, why) => seen.push(why) });
  gate.hold({ data: {}, send() { sent++; } }, { enabled: true, requested: true, now: 0 });
  assert.ok(gate.waiting());
  let beats = 0;
  stopSstvAtQuit({ cancelWait: () => gate.cancel('closing'), manager: { stopAll: () => seen.push('stopped') }, heartbeat: setInterval(() => beats++, 5) });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepStrictEqual(seen, ['closing', 'stopped']);
  assert.ok(!gate.waiting());
  assert.strictEqual(sent, 0);
  assert.strictEqual(beats, 0);
});

test('nothing running, or a step that throws: closing goes on, with the other steps done', () => {
  assert.strictEqual(stopSstvAtQuit({ cancelWait() {}, manager: null, heartbeat: null }), undefined);
  let stopped = false;
  stopSstvAtQuit({ cancelWait() { throw new Error('window gone'); }, manager: { stopAll() { stopped = true; } }, heartbeat: null });
  assert.ok(stopped);
});

// The real gracefulCleanup, with every name it uses replaced by a recorder.
test('main.js: the clean-up really runs at quit, once, and PTT is released once, first', () => {
  const calls = [];
  const known = {
    cleanupDone: false, console, clearInterval() {},
    handleRemotePtt: (on) => calls.push('ptt ' + on),
    sstvTxPowerEnd: () => calls.push('power back'),
    sstvEngine: { stop: () => calls.push('engine') },
    disconnectSmartSdr: () => calls.push('link closed'),
    sstvQuietCancel: () => calls.push('wait dropped'),
    sstvManager: { stopAll: () => calls.push('slices') },
    stopSstvAtQuit, _sstvHeartbeatTimer: null, spotTimer: null, solarTimer: null, cat: null,
    clusterClients: new Map(), cwSpotsClients: new Map(), rbn: null, linuxSoundCapture: { stopAll: () => calls.push('captures') }, _cleanExitMarkerPath: '', fs: {},
  };
  const anything = () => new Proxy(function () {}, { get: () => anything(), apply: () => undefined });
  const missing = [];
  const scope = new Proxy(known, {
    has: (t, k) => typeof k === 'string',
    get(t, k) {
      if (k === Symbol.unscopables) return undefined;
      if (k in t) return t[k];
      if (/^stopSstv/.test(k)) missing.push(k);
      return anything();
    },
    set: (t, k, v) => { t[k] = v; return true; },
  });
  vm.runInNewContext(`(function (scope) { with (scope) { ${quit}\n gracefulCleanup(); gracefulCleanup(); } })`)(scope);
  assert.deepStrictEqual(missing, []);
  assert.deepStrictEqual(calls, ['ptt false', 'power back', 'engine', 'link closed', 'wait dropped', 'slices', 'captures']);
});
