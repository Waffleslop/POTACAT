'use strict';
// Macs on macOS 12. POTACAT 1.x runs on them; 2.0 and later is built on an
// Electron that needs macOS 13. So such a Mac takes its updates from a place of
// its own, the GitHub release tagged "macos-12", which every 1.x release also
// publishes to (release.yml), and is never offered 2.0.
// Pure: no network, no Electron. main/updates.js uses it.

const { isNewerVersion } = require('./update-feedback');

const TAG = 'macos-12';
const PAGE_URL = 'https://github.com/Waffleslop/POTACAT/releases/tag/' + TAG;
/** Where electron-updater reads latest-mac.yml and the files it names. */
const FEED_URL = 'https://github.com/Waffleslop/POTACAT/releases/download/' + TAG;
const FIRST_MACOS_13_MAJOR = 2; // POTACAT 2.0
const DARWIN_OF_MACOS_13 = 22; // os.release() gives the Darwin version

const major = (v) => parseInt(String(v), 10);

/** Is this a Mac that cannot run POTACAT 2.0 or later? */
function isMacos12Line(platform, osRelease) {
  return platform === 'darwin' && major(osRelease) < DARWIN_OF_MACOS_13;
}

/** Does this POTACAT version run on macOS 12? An unreadable version does not. */
function runsOnMacos12(version) {
  return major(version) < FIRST_MACOS_13_MAJOR;
}

/**
 * The newest version on the "macos-12" release, from GitHub's answer about it
 * (its tag is not a version, so the installers' names are read).
 * @returns {{version: string, url: string, name: string} | null}
 */
function newestOnLine(body) {
  let data;
  try { data = JSON.parse(body); } catch { return null; }
  let best = '';
  for (const a of (data && Array.isArray(data.assets) ? data.assets : [])) {
    const m = /^POTACAT-(\d+\.\d+\.\d+)(?:-arm64)?\.dmg$/.exec(String((a && a.name) || ''));
    if (m && runsOnMacos12(m[1]) && (!best || isNewerVersion(best, m[1]))) best = m[1];
  }
  return best ? { version: best, url: PAGE_URL, name: '' } : null;
}

/**
 * Nothing newer was found on the macos-12 release; `latest` is POTACAT's newest
 * version anywhere (null when it could not be read). What is true for this Mac?
 * @returns {'available' | 'last-planned' | 'up-to-date'}
 */
function verdict(currentVersion, latest) {
  if (!latest) return 'up-to-date';
  if (!runsOnMacos12(latest)) return 'last-planned';
  return isNewerVersion(currentVersion, latest) ? 'available' : 'up-to-date';
}

module.exports = { TAG, PAGE_URL, FEED_URL, isMacos12Line, runsOnMacos12, newestOnLine, verdict };
