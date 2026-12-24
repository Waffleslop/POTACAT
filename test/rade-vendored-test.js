'use strict';
// lib/rade_native: the changes POTACAT makes to the vendored RADE and Opus
// sources survive an update (VENDORED.md), and none of the 80 MB of source
// goes into the installer.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { readSrc } = require('./_src');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'lib', 'rade_native');
let passed = 0;
function t(name, fn) { fn(); passed++; console.log('  ok', name); }
const read = (p) => readSrc(path.join(DIR, p));

t('Opus has room for RADE V2\'s decoder layers (Opus\'s own 1024 is a stack overflow)', () => {
  const m = /#define MAX_CONV_INPUTS_ALL (.+)/.exec(read('opus_src/dnn/nnet.c'));
  assert.ok(m && Number(m[1]) >= 1792, m && m[1]);
});
t('rade\'s headers take RADE_STATIC, and both builds define it', () => {
  for (const h of ['rade_api.h', 'rade_speech.h']) assert.ok(/#ifdef RADE_STATIC.*\n#define RADE_EXPORT\n#elif/.test(read('rade_src/' + h)), h);
  assert.ok(/^\s+RADE_STATIC$/m.test(read('CMakeLists.txt')));
  assert.ok(read('binding.gyp').includes('"RADE_STATIC"'));
});
t('rade is compiled with Opus\'s own definitions (they decide the shape of Opus\'s network calls)', () => {
  const cm = read('CMakeLists.txt');
  assert.ok(cm.includes('get_target_property(OPUS_DEFS opus COMPILE_DEFINITIONS)'));
  assert.ok(/target_compile_definitions\(rade PRIVATE\n\s+\$\{OPUS_DEFS\}/.test(cm));
});
t('every source CMake names is here, and VENDORED.md names the version', () => {
  for (const [, f] of read('CMakeLists.txt').matchAll(/^\s+(rade_src\/\w+\.c)$/gm)) assert.ok(fs.existsSync(path.join(DIR, f)), f);
  assert.ok(read('VENDORED.md').includes(/PACKAGE_VERSION="([\d.]+)"/.exec(read('opus_src/package_version'))[1]));
});
t('the installer takes the addon and the licences, not the sources or libraries', () => {
  const files = require('../package.json').build.files;
  const not = files.indexOf('!lib/rade_native/{rade_src,opus_src,rade_lib,rade_build_tmp}/**/*');
  assert.ok(not > files.indexOf('lib/**/*'), 'after the lib/**/* it narrows');
  assert.ok(files.includes('LICENSES/**/*'));
  for (const f of ['rade_c-BSD-2-Clause.txt', 'opus-BSD-3-Clause.txt']) assert.ok(fs.existsSync(path.join(ROOT, 'LICENSES', f)), f);
});

console.log(`\n${passed} passed`);
