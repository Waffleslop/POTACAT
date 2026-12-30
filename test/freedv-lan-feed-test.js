'use strict';
const { readSrc } = require('./_src');
// #1244: FreeDV receive from Yaesu SCU-LAN10 network audio. The LAN frames
// went to ECHOCAT, the VFO window, JTCAT and SSTV but never to FreeDV, which
// recorded the PC's default input instead (a mic, or nothing) and never synced.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { toInt16, rendererYields, FRESH_MS } = require('../lib/freedv-lan-feed');

const MAIN = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');

function body(startMarker) {
  const i = MAIN.indexOf(startMarker);
  assert.ok(i >= 0, 'main.js has ' + startMarker);
  const end = MAIN.indexOf('\n}\n', i);
  return MAIN.slice(i, end > i ? end : i + 6000);
}

test('toInt16: full scale, clipping and NaN', () => {
  const out = toInt16(new Float32Array([0, 1, -1, 0.5, 2, -3, NaN]));
  assert.ok(out instanceof Int16Array);
  assert.deepStrictEqual(Array.from(out), [0, 32767, -32768, 16384, 32767, -32768, 0]);
});

test('the sound-card copy yields only while LAN audio is fresh', () => {
  const now = 100000;
  assert.strictEqual(rendererYields({ lanActive: true, lastLanFeedMs: now - 100, now }), true);
  assert.strictEqual(rendererYields({ lanActive: true, lastLanFeedMs: now - FRESH_MS - 1, now }), false, 'a quiet stream hands back');
  assert.strictEqual(rendererYields({ lanActive: false, lastLanFeedMs: now - 100, now }), false, 'LAN not the source');
  assert.strictEqual(rendererYields({ lanActive: true, lastLanFeedMs: 0, now }), false, 'never fed');
});

test('main.js feeds the SCU-LAN10 frames to FreeDV receive at 8 kHz', () => {
  const fn = body('function handleYaesuLanAudioFrame(');
  assert.match(fn, /new StreamingResampler\(rate, 8000\)/, 'an 8 kHz resampler');
  assert.match(fn, /freedvEngine\.feedRxAudio\(/, 'FreeDV receive is fed');
  assert.match(fn, /FreedvLanFeed\.toInt16\(/, 'as Int16, the engine\'s input');
  assert.match(fn, /_lastFreedvYaesuLanFeedMs = Date\.now\(\)/, 'freshness recorded');
  assert.doesNotMatch(fn, /feedTxAudio|setTxEnabled/, 'receive only');
});

test('the renderer copy is dropped while LAN audio feeds FreeDV', () => {
  const i = MAIN.indexOf("ipcMain.on('freedv-rx-audio'");
  assert.ok(i >= 0);
  const handler = MAIN.slice(i, MAIN.indexOf('\n  });', i));
  const yieldAt = handler.indexOf('FreedvLanFeed.rendererYields(');
  const feedAt = handler.indexOf('freedvEngine.feedRxAudio(');
  assert.ok(yieldAt > 0, 'the IPC asks the yield rule');
  assert.ok(feedAt > yieldAt, 'before feeding the engine');
  assert.match(handler, /lanActive: yaesuLanAudioActive\(\)/);
});
