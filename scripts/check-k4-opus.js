'use strict';

// Run in a separate process. A native fault cannot be caught in JavaScript.
// For a bundle, use its own loader so Electron resolves exactly what ships.
const path = require('node:path');
const assert = require('node:assert/strict');
const root = process.argv[2] || path.resolve(__dirname, '..');
const { opus } = require(path.join(root, 'lib', 'opus-loader')).loadOpus();
if (process.argv[2]) {
  assert.ok(process.versions.electron, 'Expected the packaged Electron runtime');
  assert.ok(Object.keys(require.cache).some(file => file.startsWith(root + path.sep) && file.endsWith('opus.node')),
    'Opus must come from the packaged app');
}
const encoder = new opus.OpusEncoder(12000, 1);
const decoder = new opus.OpusEncoder(12000, 1);
const pcm = Buffer.alloc(720 * 2); // K4: 60 ms, 12 kHz mono, signed 16-bit
for (const hz of [0, 1500]) {
  for (let i = 0; i < 720; i++) pcm.writeInt16LE(Math.round(16000 * Math.sin(i * 2 * Math.PI * hz / 12000)), i * 2);
  const packet = encoder.encode(pcm);
  assert.ok(packet.length, 'Empty K4 Opus packet');
  const decoded = decoder.decode(packet);
  assert.equal(decoded.length, pcm.length);
  if (hz) assert.ok(decoded.some(byte => byte), 'Silent K4 Opus output');
}
console.log('K4 Opus 12 kHz mono encode/decode passed:', root);
// check-mac-bundle.js reads this line: the addon that was really used, of all the copies there may be.
console.log('K4 Opus addon:', Object.keys(require.cache).find(file => file.endsWith('opus.node')));
