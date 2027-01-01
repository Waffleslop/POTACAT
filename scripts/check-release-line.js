#!/usr/bin/env node
'use strict';
// A release's version number has to say which Macs can run it, because the
// update check on macOS 12 goes by the number (lib/mac-update-line.js):
//   1.x  is built on an Electron that runs on macOS 12 (43 or older)
//   2.0+ is built on one that needs macOS 13 (44 or newer)
// Usage, in release.yml: node scripts/check-release-line.js <main|macos-12> <version>
const path = require('path');
const { runsOnMacos12 } = require('../lib/mac-update-line');

const FIRST_ELECTRON_NEEDING_MACOS_13 = 44;

/** What is wrong with releasing `version` there, or '' when nothing is. */
function problem({ line, version, packageVersion, electronVersion }) {
  if (line !== 'main' && line !== 'macos-12') return 'unknown place to release to: ' + line;
  if (!/^\d+\.\d+\.\d+$/.test(version || '')) return 'not a version number: ' + version;
  if (version !== packageVersion) return `asked for ${version}, but package.json says ${packageVersion}`;
  const electron = parseInt(electronVersion, 10);
  if (!electron) return 'the Electron version could not be read';
  const macos12 = electron < FIRST_ELECTRON_NEEDING_MACOS_13;
  if (line === 'macos-12' && !runsOnMacos12(version)) return `${version} is not for macOS 12`;
  if (runsOnMacos12(version) && !macos12) {
    return `Electron ${electronVersion} needs macOS 13, but ${version} would be offered to macOS 12. It has to be 2.0.0 or later`;
  }
  return '';
}

module.exports = { problem };

if (require.main === module) {
  const root = path.join(__dirname, '..');
  const lock = require(path.join(root, 'package-lock.json'));
  const electron = lock.packages['node_modules/electron'];
  const bad = problem({
    line: process.argv[2], version: process.argv[3],
    packageVersion: require(path.join(root, 'package.json')).version,
    electronVersion: electron && electron.version,
  });
  if (bad) { console.error('[check-release-line] ' + bad); process.exit(1); }
  console.log(`[check-release-line] ${process.argv[3]} may go to ${process.argv[2]} (Electron ${electron.version})`);
}
