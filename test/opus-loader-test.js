'use strict';
const { readSrc } = require('./_src');
// #1281: @discordjs/opus under Electron. npm installs only the plain-Node
// prebuild; under Electron node-pre-gyp looks for an electron-vNN one and the
// K4 network audio never started. lib/opus-loader.js falls back to the
// package's N-API v3 prebuild for this platform and arch.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { loadOpus } = require('../lib/opus-loader');

const MAIN = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
const PKG = '/app/node_modules/@discordjs/opus/package.json';
const PRE = '/app/node_modules/@discordjs/opus/prebuild';

function fakeRequire(table) {
  const req = (id) => {
    const v = table[id];
    if (v instanceof Error) throw v;
    if (v === undefined) throw new Error('Cannot find module ' + id);
    return v;
  };
  req.resolve = (id) => {
    if (id === '@discordjs/opus/package.json') return PKG;
    throw new Error('Cannot resolve ' + id);
  };
  return req;
}
class FakeEncoder {}

test('the normal require wins when it works', () => {
  const mod = { OpusEncoder: FakeEncoder };
  const r = loadOpus({ requireFn: fakeRequire({ '@discordjs/opus': mod }), readdir: () => { throw new Error('not reached'); } });
  assert.strictEqual(r.opus, mod);
  assert.strictEqual(r.fallback, null);
});

test('falls back to the N-API v3 prebuild for this platform and arch', () => {
  const mod = { OpusEncoder: FakeEncoder };
  const want = 'node-v127-napi-v3-linux-x64-glibc-2.39';
  const req = fakeRequire({
    '@discordjs/opus': new Error('no electron-v39.0-napi-v3-linux-x64 prebuild'),
    [path.join(PRE, want, 'opus.node')]: mod,
  });
  const r = loadOpus({ requireFn: req, readdir: () => ['node-v127-napi-v3-darwin-arm64-unknown-unknown', want], platform: 'linux', arch: 'x64' });
  assert.strictEqual(r.opus, mod);
  assert.strictEqual(r.fallback, want);
});

test('no prebuild for this platform: the original error is thrown', () => {
  const orig = new Error('original node-pre-gyp error');
  const req = fakeRequire({ '@discordjs/opus': orig });
  assert.throws(() => loadOpus({ requireFn: req, readdir: () => ['node-v127-napi-v3-win32-x64-unknown-unknown'], platform: 'linux', arch: 'x64' }), (e) => e === orig);
});

test('a prebuild that fails to load or lacks OpusEncoder is skipped', () => {
  const orig = new Error('original');
  const bad = 'node-v127-napi-v3-linux-x64-glibc-2.31';
  const empty = 'node-v127-napi-v3-linux-x64-glibc-2.35';
  const req = fakeRequire({
    '@discordjs/opus': orig,
    [path.join(PRE, bad, 'opus.node')]: new Error('GLIBC too old'),
    [path.join(PRE, empty, 'opus.node')]: {},
  });
  assert.throws(() => loadOpus({ requireFn: req, readdir: () => [bad, empty], platform: 'linux', arch: 'x64' }), (e) => e === orig);
});

test('the real package loads in this runtime', (t) => {
  let r;
  try { r = loadOpus(); } catch (e) { return t.skip('@discordjs/opus not installed/loadable here: ' + e.message); }
  assert.strictEqual(typeof r.opus.OpusEncoder, 'function');
});

test('main.js loads Opus only through lib/opus-loader.js', () => {
  assert.doesNotMatch(MAIN, /require\('@discordjs\/opus'\)/);
  assert.match(MAIN, /OpusLoader\.loadOpus\(\)/);
});

test('Apple Silicon build includes the SILK NSQ implementation exactly once', () => {
  const { includeNeon } = require('../scripts/install-k4-opus');
  const original = '"opus/silk/arm/LPC_inv_pred_gain_neon_intr.c",';
  const patched = includeNeon(original);
  assert.ok(patched.includes(original));
  assert.ok(patched.includes('"opus/silk/arm/NSQ_neon.c",'));
  assert.strictEqual(includeNeon(patched), patched);
  assert.throws(() => includeNeon(''), /Unexpected Opus/);
});

test('K4 build check encodes and decodes real 60 ms mono frames', (t) => {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    try { loadOpus(); } catch (err) { return t.skip(err.message); }
  }
  const { execFileSync } = require('node:child_process');
  execFileSync(process.execPath, [require.resolve('../scripts/check-k4-opus')], { timeout: 15000 });
});
