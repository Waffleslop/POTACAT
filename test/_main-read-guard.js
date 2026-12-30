'use strict';
// Loaded before every test by scripts/run-tests.js. main.js is being split into
// main/*.js, so a test that reads main.js from disk by itself sees only part of
// the main process, and a "this must not appear" check in it would pass for the
// wrong reason. Such a read throws here; test/_src.js readSrc reads it whole.
const fs = require('fs');
const path = require('path');
// renderer/app.js is being split into renderer/app/*.js the same way.
const SPLIT = [path.join(__dirname, '..', 'main.js'), path.join(__dirname, '..', 'renderer', 'app.js')];
const ALLOWED = /[\\/]test[\\/]_src\.js|[\\/]scripts[\\/]/; // the reader itself; the repo's own tools

function check(p) {
  if (typeof p !== 'string' || !/(main|app)\.js$/.test(p) || !SPLIT.includes(path.resolve(p))) return;
  const caller = (new Error().stack || '').split('\n').slice(1).find((l) => !l.includes('_main-read-guard.js') && !l.includes('node:'));
  if (caller && ALLOWED.test(caller)) return;
  throw new Error("read main.js and renderer/app.js with readSrc from test/_src.js, not fs: it adds the code that moved to main/*.js and renderer/app/*.js");
}
// `main.slice(main.indexOf(A), main.indexOf(B))` is '' when a move puts B before
// A, and "this must not appear" in '' always passes. On a text as long as main.js
// a slice that starts at a marker that is not there, or runs backwards, throws.
const slice = String.prototype.slice;
String.prototype.slice = function (a, b) {
  if (this.length > 1e6 && b !== undefined && (a === -1 || (a >= 0 && b >= 0 && b < a))) {
    throw new Error(`a slice of a long source text from ${a} to ${b} is empty: a marker is missing, or the two are out of order (did code move to main/?)`);
  }
  return slice.call(this, a, b);
};
for (const [obj, names] of [[fs, ['readFileSync', 'readFile', 'createReadStream', 'openSync']], [fs.promises, ['readFile', 'open']]]) {
  for (const n of names) {
    const real = obj[n];
    obj[n] = function (p, ...a) { check(p); return real.call(this, p, ...a); };
  }
}
