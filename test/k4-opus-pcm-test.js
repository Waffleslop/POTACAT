'use strict';
const { readSrc } = require('./_src');
// #1279: K4 network RX audio. decode() from @discordjs/opus returns a Buffer of
// bytes; handleK4AudioFrame read it as Int16 samples, so the audio was a flat
// byte-valued signal (peak ~0.0078) and FT8 decoded nothing.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { opusBytesToInt16 } = require('../lib/k4-opus-pcm');

const MAIN = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');

function le16(values) {
  const b = Buffer.alloc(values.length * 2);
  values.forEach((v, i) => b.writeInt16LE(v, i * 2));
  return b;
}

test('aligned Buffer: samples, not bytes', () => {
  const out = opusBytesToInt16(le16([0, 1000, -1000, 32767, -32768]));
  assert.ok(out instanceof Int16Array);
  assert.deepStrictEqual(Array.from(out), [0, 1000, -1000, 32767, -32768]);
});

test('Buffer on an odd byte offset is copied, values intact', () => {
  const big = Buffer.alloc(11);
  le16([1234, -4321, 7]).copy(big, 1);
  const odd = big.subarray(1, 7);
  assert.strictEqual(odd.byteOffset % 2, 1);
  assert.deepStrictEqual(Array.from(opusBytesToInt16(odd)), [1234, -4321, 7]);
});

test('empty and null give an empty Int16Array; an Int16Array passes through', () => {
  assert.strictEqual(opusBytesToInt16(null).length, 0);
  assert.strictEqual(opusBytesToInt16(Buffer.alloc(0)).length, 0);
  const i16 = new Int16Array([5, -5]);
  assert.strictEqual(opusBytesToInt16(i16), i16);
});

test('a real Opus round trip keeps the level (when the addon loads here)', (t) => {
  let OpusEncoder;
  try { ({ OpusEncoder } = require('@discordjs/opus')); } catch { return t.skip('@discordjs/opus not loadable in this runtime'); }
  const enc = new OpusEncoder(12000, 2);
  const frames = 720; // 60 ms at 12 kHz, stereo interleaved
  const pcm = new Int16Array(frames * 2);
  for (let i = 0; i < frames; i++) pcm[i * 2] = pcm[i * 2 + 1] = Math.round(16000 * Math.sin(2 * Math.PI * 1000 * i / 12000));
  let peak = 0;
  for (let k = 0; k < 4; k++) { // the codec needs a few frames to settle
    const out = opusBytesToInt16(enc.decode(enc.encode(Buffer.from(pcm.buffer))));
    assert.strictEqual(out.length, frames * 2);
    peak = 0;
    for (let i = 0; i < out.length; i += 2) peak = Math.max(peak, Math.abs(out[i]));
  }
  assert.ok(peak > 8000, 'decoded peak ' + peak + ' is a real tone, not byte values');
});

test('handleK4AudioFrame converts decode() output before reading samples', () => {
  const i = MAIN.indexOf('function handleK4AudioFrame(');
  assert.ok(i >= 0);
  const body = MAIN.slice(i, MAIN.indexOf('\n}\n', i));
  assert.match(body, /K4OpusPcm\.opusBytesToInt16\(decoder\.decode\(frame\.data\)\)/);
  assert.doesNotMatch(body, /stereoInt16 = decoder\.decode\(/);
});
