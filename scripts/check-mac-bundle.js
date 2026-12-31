#!/usr/bin/env node
'use strict';
// Release gate for the macOS bundle: files the app reads at run time must be
// IN the built .app. W0EGR's 1.13.0 Mac build had no scripts/launcher.js in
// app.asar and the Remote Launcher could not install. Fails the job when a
// required file is missing from both app.asar and Resources/.
const { execFileSync } = require('node:child_process');
const fs = require('fs');
const path = require('path');
const asar = require('@electron/asar');
const { readMachO, faults } = require('./check-mac-minimum');

const OLDEST_MACOS = 12; // the oldest this Electron runs on; test.yml's k4-audio-mac says the same

const REQUIRED = ['scripts/launcher.js'];

/** The addon file check-k4-opus.js says it used, as a real file: Electron names it inside app.asar. */
function bundledAddon(said) {
  const m = /^K4 Opus addon: (.+opus\.node)\s*$/m.exec(said);
  if (!m) throw new Error('check-k4-opus.js did not say which addon it used');
  return m[1].replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked');
}

function main() {
  const apps = [];
  for (const d of fs.readdirSync('dist')) {
    const p = path.join('dist', d, 'POTACAT.app', 'Contents', 'Resources');
    if (fs.existsSync(path.join(p, 'app.asar'))) apps.push(p);
  }
  if (!apps.length) { console.error('::error::no POTACAT.app found under dist/'); return 1; }
  let bad = 0;
  for (const res of apps) {
    // Exercise the bundled Electron runtime and its own asar, including any
    // replacement addon produced by electron-builder after npm ci.
    const program = path.resolve(res, '..', 'MacOS', 'POTACAT');
    const said = execFileSync(program,
      [require.resolve('./check-k4-opus'), path.resolve(res, 'app.asar')], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', timeout: 30000,
      });
    process.stdout.write(said);
    // It played here, on a new macOS. Read from the file that it also loads on the oldest one: packaging can
    // put its own copy of the addon in the app, built for the build machine's macOS.
    const addon = bundledAddon(said);
    const arch = readMachO(fs.readFileSync(program))[0].arch;
    const slices = readMachO(fs.readFileSync(addon));
    for (const s of slices) console.log(`${addon} ${s.arch}: macOS ${s.minos || '?'} or later`);
    for (const f of faults(slices, OLDEST_MACOS, arch)) { console.error(`::error::the K4 audio addon in the app ${f}`); bad++; }
    const listed = new Set(asar.listPackage(path.join(res, 'app.asar')).map((f) => f.split(path.sep).join('/').split('\\').join('/').replace(/^\//, '')));
    for (const f of REQUIRED) {
      const inAsar = listed.has(f);
      const onDisk = fs.existsSync(path.join(res, f));
      console.log(`${res}: ${f} — app.asar ${inAsar ? 'yes' : 'NO'}, Resources ${onDisk ? 'yes' : 'NO'}`);
      if (!inAsar && !onDisk) { console.error(`::error::${f} is missing from ${res}`); bad++; }
    }
  }
  return bad ? 1 : 0;
}

if (require.main === module) process.exit(main());
module.exports = { bundledAddon };
