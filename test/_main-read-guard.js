'use strict';
// Loaded before every test by scripts/run-tests.js. main.js is being split into
// main/*.js, so a test that reads main.js from disk by itself sees only part of
// the main process, and a "this must not appear" check in it would pass for the
// wrong reason. Such a read throws here; test/_src.js readSrc reads it whole.
const fs = require('fs');
const path = require('path');
const MAIN = path.join(__dirname, '..', 'main.js');
const ALLOWED = /[\\/]test[\\/]_src\.js|[\\/]scripts[\\/]/; // the reader itself; the repo's own tools

function check(p) {
  if (typeof p !== 'string' || path.basename(p) !== 'main.js' || path.resolve(p) !== MAIN) return;
  const caller = (new Error().stack || '').split('\n').slice(1).find((l) => !l.includes('_main-read-guard.js') && !l.includes('node:'));
  if (caller && ALLOWED.test(caller)) return;
  throw new Error("read main.js with readSrc from test/_src.js, not fs: it adds the code that moved to main/*.js");
}
for (const [obj, names] of [[fs, ['readFileSync', 'readFile', 'createReadStream', 'openSync']], [fs.promises, ['readFile', 'open']]]) {
  for (const n of names) {
    const real = obj[n];
    obj[n] = function (p, ...a) { check(p); return real.call(this, p, ...a); };
  }
}
