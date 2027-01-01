#!/usr/bin/env node
'use strict';
// Which macOS a compiled addon asks for, read from the file itself.
// A binary built on a newer Mac can be marked for that Mac's system: it then
// loads on the build machine and is refused on an older Mac. The K4 audio addon
// is rebuilt on Apple Silicon (scripts/install-k4-opus.js), so CI reads it.
// Also fails when it leans on a library that is only on the build machine.
// It reads what the file says; it does not run it on that macOS.
//
//   node scripts/check-mac-minimum.js --max=12 --arch=arm64 [file...]   (no file: the K4 Opus addon)
const fs = require('node:fs');
const path = require('node:path');

const CPU = { 0x01000007: 'x64', 0x0100000c: 'arm64' };
const PLATFORM_MACOS = 1;
const LC_LOAD_DYLIB = [0x0c, 0x80000018, 0x8000001f]; // plain, weak, re-exported

const version = (v) => `${v >>> 16}.${(v >>> 8) & 0xff}`;

function readSlice(buf, base) {
  if (buf.readUInt32LE(base) !== 0xfeedfacf) throw new Error('not a 64-bit macOS binary');
  const out = { arch: CPU[buf.readUInt32LE(base + 4)] || 'unknown', minos: null, libs: [] };
  let at = base + 32;
  for (let n = buf.readUInt32LE(base + 16); n > 0; n--) {
    const cmd = buf.readUInt32LE(at); const size = buf.readUInt32LE(at + 4);
    if (size < 8) throw new Error('damaged load command');
    if (cmd === 0x32 && buf.readUInt32LE(at + 8) === PLATFORM_MACOS) out.minos = version(buf.readUInt32LE(at + 12)); // LC_BUILD_VERSION
    if (cmd === 0x24) out.minos = version(buf.readUInt32LE(at + 8)); // LC_VERSION_MIN_MACOSX
    if (LC_LOAD_DYLIB.includes(cmd)) {
      const name = buf.subarray(at + buf.readUInt32LE(at + 8), at + size);
      const end = name.indexOf(0);
      out.libs.push(name.toString('utf8', 0, end < 0 ? name.length : end));
    }
    at += size;
  }
  return out;
}

/** Every architecture in the file: [{ arch, minos: '11.0' | null, libs }]. */
function readMachO(buf) {
  if (buf.readUInt32BE(0) !== 0xcafebabe) return [readSlice(buf, 0)];
  return Array.from({ length: buf.readUInt32BE(4) }, (_, i) => readSlice(buf, buf.readUInt32BE(8 + i * 20 + 8)));
}

/** What is wrong with it for a Mac on macOS `max` with this processor; [] = nothing. */
function faults(slices, max, arch) {
  const s = slices.find((x) => x.arch === arch);
  if (!s) return [`has no ${arch} code (${slices.map((x) => x.arch).join(', ')})`];
  const out = [];
  if (!s.minos) out.push('does not say which macOS it needs');
  else if (Number(s.minos.split('.')[0]) > max || (Number(s.minos.split('.')[0]) === max && s.minos !== `${max}.0`)) out.push(`needs macOS ${s.minos}, newer than ${max}.0`);
  for (const lib of s.libs) if (!/^(\/usr\/lib\/|\/System\/|@rpath\/|@loader_path\/)/.test(lib)) out.push(`needs a library from the build machine: ${lib}`);
  return out;
}

function k4OpusFile() {
  const manifest = require.resolve('@discordjs/opus/package.json');
  return require(require.resolve('@discordjs/node-pre-gyp', { paths: [path.dirname(manifest)] })).find(manifest);
}

function main(argv) {
  const opt = (name) => { const a = argv.find((x) => x.startsWith(`--${name}=`)); return a && a.split('=')[1]; };
  const max = Number(opt('max')); const arch = opt('arch');
  if (!(max > 0) || !Object.values(CPU).includes(arch)) { console.error('usage: check-mac-minimum.js --max=12 --arch=arm64|x64 [file...]'); return 2; }
  const named = argv.filter((x) => !x.startsWith('--'));
  let bad = 0;
  for (const file of named.length ? named : [k4OpusFile()]) {
    const slices = readMachO(fs.readFileSync(file));
    for (const s of slices) console.log(`${path.basename(file)} ${s.arch}: macOS ${s.minos || '?'} or later; ${s.libs.join(', ')}`);
    for (const f of faults(slices, max, arch)) { console.error(`::error::${path.basename(file)} ${f}`); bad++; }
  }
  return bad ? 1 : 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { readMachO, faults };
