'use strict';
// scripts/check-mac-minimum.js: the macOS an addon asks for is read from the file.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readMachO, faults } = require('../scripts/check-mac-minimum');

const u32 = (...n) => { const b = Buffer.alloc(n.length * 4); n.forEach((v, i) => b.writeUInt32LE(v >>> 0, i * 4)); return b; };
const V = (major, minor = 0) => (major << 16) | (minor << 8);
const build = (minos, platform = 1) => u32(0x32, 24, platform, minos, V(26), 0);
const oldMin = (minos) => u32(0x24, 16, minos, V(12));
const lib = (name) => { const s = Buffer.alloc(Math.ceil((name.length + 1) / 8) * 8); s.write(name); return Buffer.concat([u32(0x0c, 24 + s.length, 24, 0, 0, 0), s]); };
const thin = (cpu, ...cmds) => { const body = Buffer.concat(cmds); return Buffer.concat([u32(0xfeedfacf, cpu, 0, 8, cmds.length, body.length, 0, 0), body]); };
const ARM = 0x0100000c; const X64 = 0x01000007;
const wrong = (buf, max = 12, arch = 'arm64') => faults(readMachO(buf), max, arch);

test('an addon for macOS 11 or 12.0 with system libraries is fine', () => {
  assert.deepEqual(wrong(thin(ARM, lib('/usr/lib/libc++.1.dylib'), build(V(11)))), []);
  assert.deepEqual(wrong(thin(ARM, build(V(12)))), []);
  assert.deepEqual(wrong(thin(X64, oldMin(V(10, 15))), 12, 'x64'), []);
});
test('an addon marked for the build machine\'s newer macOS fails', () => {
  assert.match(wrong(thin(ARM, build(V(15))))[0], /needs macOS 15\.0/);
  assert.match(wrong(thin(ARM, build(V(12, 3))))[0], /needs macOS 12\.3/);
});
test('no macOS version, the wrong processor, a Homebrew library: each fails', () => {
  assert.match(wrong(thin(ARM, build(V(11), 2)))[0], /does not say/);
  assert.match(wrong(thin(X64, build(V(11))))[0], /no arm64 code/);
  assert.match(wrong(thin(ARM, build(V(11)), lib('/opt/homebrew/lib/libopus.0.dylib')))[0], /build machine: \/opt\/homebrew/);
});
test('a file for both processors is judged by the one asked for', () => {
  const a = thin(X64, build(V(10, 15))); const b = thin(ARM, build(V(14)));
  const head = Buffer.alloc(48); [0xcafebabe, 2, X64, 0, 48, a.length, 0, ARM, 0, 48 + a.length, b.length, 0].forEach((v, i) => head.writeUInt32BE(v, i * 4));
  const fat = Buffer.concat([head, a, b]);
  assert.deepEqual(wrong(fat, 12, 'x64'), []);
  assert.match(wrong(fat)[0], /needs macOS 14\.0/);
});
test('the packaged app is judged by the addon it really used, as a file on disk', () => {
  const { bundledAddon } = require('../scripts/check-mac-bundle');
  const said = 'K4 Opus 12 kHz mono encode/decode passed: /d/POTACAT.app/Contents/Resources/app.asar\nK4 Opus addon: /d/POTACAT.app/Contents/Resources/app.asar/node_modules/@discordjs/opus/prebuild/x/opus.node\n';
  assert.equal(bundledAddon(said), '/d/POTACAT.app/Contents/Resources/app.asar.unpacked/node_modules/@discordjs/opus/prebuild/x/opus.node');
  assert.equal(bundledAddon(said.replaceAll('app.asar/', 'app.asar.unpacked/')), bundledAddon(said));
  assert.throws(() => bundledAddon('K4 Opus 12 kHz mono encode/decode passed: /d'), /did not say/);
});
test('something that is no macOS binary is refused', () => {
  assert.throws(() => readMachO(Buffer.from('MZ not a Mac file at all, only text')), /not a 64-bit macOS binary/);
});
