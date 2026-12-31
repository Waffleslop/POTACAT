'use strict';

// @discordjs/opus 0.10.0 enables the two SILK NSQ NEON helpers on Apple
// Silicon but omits their implementation. macOS permits unresolved addon
// symbols, so require() succeeds and the first 12 kHz encode can segfault.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function includeNeon(gyp) {
  const source = '"opus/silk/arm/NSQ_neon.c",';
  if (gyp.includes(source)) return gyp;
  const anchor = '"opus/silk/arm/LPC_inv_pred_gain_neon_intr.c",';
  if (!gyp.includes(anchor)) throw new Error('Unexpected Opus ARM64 source list');
  return gyp.replace(anchor, anchor + '\n                            ' + source);
}

function install() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return;
  const manifest = require.resolve('@discordjs/opus/package.json');
  const cwd = path.dirname(manifest);
  if (require(manifest).version === '0.10.0') {
    const resolve = name => require.resolve(name, { paths: [cwd] });
    const gyp = path.join(cwd, 'deps', 'binding.gyp');
    const before = fs.readFileSync(gyp, 'utf8');
    const after = includeNeon(before);
    if (before !== after) fs.writeFileSync(gyp, after);
    const binary = require(resolve('@discordjs/node-pre-gyp')).find(manifest);
    const undefinedSymbols = execFileSync('nm', ['-u', binary], { encoding: 'utf8' });
    if (/silk_(NSQ_noise_shape_feedback_loop|noise_shape_quantizer_short_prediction)_neon/.test(undefinedSymbols)) {
      console.log('Rebuilding K4 Opus with the missing Apple Silicon SILK routines');
      const preGyp = resolve('@discordjs/node-pre-gyp/bin/node-pre-gyp');
      execFileSync(process.execPath, [preGyp, 'rebuild', '--jobs=4'], { cwd, stdio: 'inherit' });
    }
  }
  execFileSync(process.execPath, [require.resolve('./check-k4-opus')], { stdio: 'inherit' });
}

if (require.main === module) install();
module.exports = { includeNeon };
