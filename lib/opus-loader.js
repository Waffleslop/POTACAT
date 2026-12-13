// SPDX-License-Identifier: Apache-2.0
'use strict';
// #1281: load @discordjs/opus (K4 network audio) under Electron.
//
// The package's own loader asks node-pre-gyp for
// prebuild/{node_abi}-napi-v3-{platform}-{arch}-..., and under Electron node_abi
// is electron-vNN, while npm only installed the prebuild for plain Node
// (prebuild/node-vNNN-napi-v3-...). On the Linux build that left K4 network
// audio dead ("Failed to load @discordjs/opus"). The addon is N-API v3, so the
// Node-named binary is ABI-stable and loads under Electron; when the normal
// require fails, this loads the package's N-API v3 prebuild for this platform
// and arch directly. A build that ships the Electron-named prebuild never gets
// here: the normal require runs first.

const path = require('path');
const fs = require('fs');

/**
 * Load @discordjs/opus. Returns { opus, fallback } where fallback names the
 * prebuild directory when the N-API fallback was used, else null.
 * Throws the original require error when nothing loads.
 * opts (tests): requireFn, readdir, platform, arch.
 */
function loadOpus(opts = {}) {
  const req = opts.requireFn || require;
  const readdir = opts.readdir || fs.readdirSync;
  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  try {
    return { opus: req('@discordjs/opus'), fallback: null };
  } catch (err) {
    let dir;
    let names;
    try {
      dir = path.join(path.dirname(req.resolve('@discordjs/opus/package.json')), 'prebuild');
      names = readdir(dir);
    } catch {
      throw err;
    }
    const want = `-napi-v3-${platform}-${arch}-`;
    for (const name of names.filter((n) => n.includes(want)).sort()) {
      try {
        const opus = req(path.join(dir, name, 'opus.node'));
        if (opus && typeof opus.OpusEncoder === 'function') return { opus, fallback: name };
      } catch { /* try the next one */ }
    }
    throw err;
  }
}

module.exports = { loadOpus };
