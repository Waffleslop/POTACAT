// Updates: the check, the download, Restart to Upgrade, and a version's release
// notes. Moved out of main.js as it was; lib/update-feedback.js words the
// messages. Started once by main.js; the main window and the Cloud tunnel come
// from their owners (lib/owned-value.js). No 'use strict': main.js has none, and
// a move changes nothing.
const fs = require('fs');
const path = require('path');

module.exports = function startUpdates({ windows, tunnelOwner, app, ipcMain, sendCatLog, txAtQuit }) {
let win = null;
let cloudTunnel = null;
windows.watch('main', (w) => { win = w; });
tunnelOwner.watch((t) => { cloudTunnel = t; });

// electron-updater is about 110 files: 0.1 s warm, close to 3 s from a cold
// hard disk, all before the first window. Nothing needs it until the update
// check 5 s after start (or a Settings click), so getAutoUpdater() loads and
// wires it on first use.
let _autoUpdater = null;

// --- Update check (electron-updater for installed, manual fallback for portable) ---
// Squirrel.Mac's ShipIt replaces the .app bundle at quit — and when it
// can't, it FAILS SILENTLY and relaunches the old version, which reads
// as "I clicked Restart and I'm still on 1.10.3". Detect the three
// bundle-irreplaceable states up front so the user gets the actual fix
// instead of a fake restart.
function macUpdateBlocker() {
  if (process.platform !== 'darwin') return null;
  const execPath = process.execPath;
  if (execPath.includes('/AppTranslocation/')) {
    return 'macOS is running POTACAT from its quarantine sandbox (App Translocation), so the update cannot replace the app. In Finder, move POTACAT.app into Applications, then launch it from there — auto-update will work from then on.';
  }
  if (execPath.startsWith('/Volumes/')) {
    return 'POTACAT is running from the disk image, which is read-only — the update cannot be applied. Drag POTACAT.app into Applications and launch it from there.';
  }
  const appBundle = execPath.replace(/\/Contents\/MacOS\/[^/]+$/, '');
  try {
    fs.accessSync(appBundle, fs.constants.W_OK);
    fs.accessSync(path.dirname(appBundle), fs.constants.W_OK);
  } catch {
    return 'POTACAT.app is not writable by this user (installed by a different account?), so the update cannot replace it. Reinstall the new version from its DMG under this account, or fix ownership of ' + appBundle + '.';
  }
  return null;
}

// --- Manual check feedback (GitHub #186) ---
// A manual check (Settings > Check for Updates, F5) must ALWAYS end in a
// visible message: it used to close Settings and show at most a 2 s toast,
// and the GitHub fallback swallowed every failure. One pending manual check at
// a time; each updater outcome, the fallback, and a watchdog resolve it.
const updateFeedback = require('../lib/update-feedback');
const macLine = require('../lib/mac-update-line');
// A Mac on macOS 12 has its own place for updates and is never offered 2.0.
const onMacos12 = macLine.isMacos12Line(process.platform, require('os').release());
const downloadPage = onMacos12 ? macLine.PAGE_URL : updateFeedback.RELEASES_URL;
const MANUAL_CHECK_TIMEOUT_MS = 45000;
let manualUpdateCheck = null; // { timer, canAutoInstall } while a manual check is pending

function sendUpdateCheckStatus(outcome, info) {
  const msg = updateFeedback.manualCheckMessage(outcome, Object.assign({ currentVersion: app.getVersion(), pageUrl: downloadPage }, info));
  try { sendCatLog('[update] manual check: ' + outcome + ' - ' + msg.text); } catch {}
  if (win && !win.isDestroyed()) win.webContents.send('update-check-status', Object.assign({ outcome }, msg));
}

function sendUpdateError(message) {
  win.webContents.send('update-error', message, updateFeedback.autoUpdateFailedText(message, onMacos12 ? downloadPage : ''));
}

function startManualCheck(canAutoInstall) {
  if (manualUpdateCheck) clearTimeout(manualUpdateCheck.timer);
  const timer = setTimeout(() => {
    reportManualCheck('error', { message: 'No answer from the update server after ' + Math.round(MANUAL_CHECK_TIMEOUT_MS / 1000) + ' seconds.' });
  }, MANUAL_CHECK_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  manualUpdateCheck = { timer, canAutoInstall };
  sendUpdateCheckStatus('checking', {});
}

/** Resolve the pending manual check, if any. Returns true if one was pending. */
function reportManualCheck(outcome, info) {
  if (!manualUpdateCheck) return false;
  clearTimeout(manualUpdateCheck.timer);
  const canAutoInstall = manualUpdateCheck.canAutoInstall;
  manualUpdateCheck = null;
  sendUpdateCheckStatus(outcome, Object.assign({ canAutoInstall }, info));
  return true;
}

// Loaded on first use (see _autoUpdater). The body keeps its top-level
// indentation so each handler still reads as it did.
function getAutoUpdater() {
if (_autoUpdater) return _autoUpdater;
const { autoUpdater } = require('electron-updater');
_autoUpdater = autoUpdater;
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;
if (onMacos12) {
  autoUpdater.setFeedURL({ provider: 'generic', url: macLine.FEED_URL, useMultipleRangeRequest: false });
  // Whatever that place may hold by mistake, 2.0 is refused here too.
  const standard = autoUpdater.isUpdateSupported;
  autoUpdater.isUpdateSupported = (info) => macLine.runsOnMacos12(info && info.version) && standard(info);
}
// Route updater activity through sendCatLog, not just the console — a
// user's "the update didn't apply" report is undiagnosable when the
// updater's own story never reaches session.log (first Mac field test,
// 2026-08-14: still on 1.10.3 after Restart, zero evidence in the log).
autoUpdater.logger = {
  info: (...args) => sendCatLog('[updater] ' + args.join(' ')),
  warn: (...args) => sendCatLog('[updater] WARN: ' + args.join(' ')),
  error: (...args) => sendCatLog('[updater] ERROR: ' + args.join(' ')),
  debug: (...args) => console.log('[updater:debug]', ...args),
};

autoUpdater.on('update-available', (info) => {
  reportManualCheck('available', { latestVersion: info && info.version });
  if (win && !win.isDestroyed()) {
    win.webContents.send('update-available', {
      version: info.version,
      releaseName: info.releaseName || '',
      releaseNotes: info.releaseNotes || '',
    });
  }
});

autoUpdater.on('download-progress', (progress) => {
  if (win && !win.isDestroyed()) {
    win.webContents.send('update-download-progress', { percent: Math.round(progress.percent) });
  }
});

autoUpdater.on('update-downloaded', () => {
  // Log the blocker at download time too, so a bug report shows the
  // problem even if the user never clicks Restart.
  const blocker = macUpdateBlocker();
  if (blocker) sendCatLog('[update] downloaded, but Restart will NOT apply it: ' + blocker);
  if (win && !win.isDestroyed()) {
    win.webContents.send('update-downloaded');
  }
});

autoUpdater.on('update-not-available', (info) => {
  if (onMacos12) { reportNothingNewerOnMacos12({}); return; }
  // A manual check gets the version-naming message; the launch check keeps
  // its short "You're up to date!" toast.
  if (reportManualCheck('up-to-date', { latestVersion: info && info.version })) return;
  if (win && !win.isDestroyed()) {
    win.webContents.send('update-up-to-date');
  }
});

autoUpdater.on('error', (/** @type {Error & { code?: string }} */ err) => {
  console.error('autoUpdater error:', err);
  try { sendCatLog('[update] error: ' + (err && err.message || err)); } catch {}
  if (onMacos12 && err && err.code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND') { reportNothingNewerOnMacos12({ unknown: true }); return; }
  if (reportManualCheck('error', { message: updateFeedback.describeUpdateError(err) })) return;
  if (win && !win.isDestroyed()) {
    sendUpdateError(err?.message || String(err));
  }
});
return autoUpdater;
}

ipcMain.on('start-download', () => { getAutoUpdater().downloadUpdate(); });
ipcMain.on('install-update', async () => {
  // Kill cloudflared and WAIT for it to actually exit before the NSIS installer
  // runs. cloudflared.exe ships inside the install tree; a running .exe holds a
  // Windows image lock until the process fully exits, and if the installer
  // overwrites the folder while that lock is held Windows forces a reboot to
  // finish (reported on 1.10.1). Bounded so a wedged child can't block the
  // update; gracefulCleanup's own kill still runs on the ensuing quit.
  try {
    if (cloudTunnel && typeof cloudTunnel.shutdownAndWait === 'function') {
      sendCatLog('[update] stopping cloudflared before install to avoid a locked-file reboot');
      await cloudTunnel.shutdownAndWait(2500);
    }
  } catch (err) {
    console.error('[update] cloudflared shutdown before install failed:', err && err.message);
  }
  // A blocked Mac bundle makes quitAndInstall a fake restart (ShipIt
  // fails silently and relaunches the OLD version) — refuse with the
  // real fix instead. The renderer's update-error toast shows it.
  const blocker = macUpdateBlocker();
  if (blocker) {
    sendCatLog('[update] REFUSING install: ' + blocker);
    if (win && !win.isDestroyed()) sendUpdateError(blocker);
    return;
  }
  sendCatLog('[update] quitAndInstall — applying the downloaded update now');
  // A keyed radio is let go before the installer starts (#1446).
  txAtQuit.before(() => {
    // "Restart to Upgrade doesn't do anything" (two machines, two OSes, from
    // 1.11.3): quitAndInstall can return without quitting — Squirrel.Mac still
    // finishing its own copy of the download, a Windows installer spawn that
    // failed, an AppImage it could not replace — and the button just sat
    // there. If POTACAT is still running 20 s later, say so and hand the
    // operator the download, instead of leaving them clicking.
    const stall = setTimeout(() => {
      sendCatLog('[update] STALLED: still running 20 s after quitAndInstall — the updater did not restart POTACAT (see the [updater] lines above). Offered the manual download.');
      if (win && !win.isDestroyed()) sendUpdateError('The update downloaded but did not start. Install it by hand this once — the download page is opening — and automatic updates carry on from there.');
      try { require('electron').shell.openExternal(downloadPage); } catch {}
    }, 20000);
    if (typeof stall.unref === 'function') stall.unref();
    try {
      getAutoUpdater().quitAndInstall();
    } catch (err) {
      clearTimeout(stall);
      sendCatLog('[update] quitAndInstall threw: ' + (err && err.message || err));
      if (win && !win.isDestroyed()) sendUpdateError('The update could not be applied: ' + (err && err.message || err));
    }
  });
});
ipcMain.on('check-for-updates', () => { checkForUpdates({ manual: true }); });

// Fallback where electron-updater is not used (unpackaged/dev runs, unsigned
// macOS builds): ask the GitHub API for the latest release and offer the
// download link. Failures used to be silently ignored, and a rate-limited 403
// read as "up to date" (#186); now a manual check always hears the outcome,
// while the launch check stays quiet on errors.
function checkForUpdatesManual() {
  const currentVersion = require('../package.json').version;
  askGitHub(onMacos12 ? 'tags/' + macLine.TAG : 'latest', (err, res) => {
    if (err) {
      sendCatLog('[update] GitHub release check failed: ' + (err && err.message || err));
      reportManualCheck('error', { message: updateFeedback.describeUpdateError(err) });
      return;
    }
    const { body } = res;
    if (onMacos12 && (res.statusCode === 200 || res.statusCode === 404)) {
      const found = res.statusCode === 200 ? macLine.newestOnLine(body) : null;
      if (!found) reportNothingNewerOnMacos12({ unknown: true });
      else if (updateFeedback.isNewerVersion(currentVersion, found.version)) offerDownload(found);
      else reportNothingNewerOnMacos12({});
      return;
    }
    const r = updateFeedback.interpretLatestRelease({ statusCode: res.statusCode, body, currentVersion });
    if (r.outcome === 'available') {
      offerDownload({ version: r.version, url: r.url, name: r.headline });
    } else if (r.outcome === 'up-to-date') {
      if (!reportManualCheck('up-to-date', { latestVersion: r.version }) && win && !win.isDestroyed()) {
        win.webContents.send('update-up-to-date');
      }
    } else {
      sendCatLog('[update] GitHub release check failed: HTTP ' + res.statusCode + ' - ' + r.message);
      reportManualCheck('error', { message: r.message });
    }
  });
}

/** One question to GitHub about a release: done(err) or done(null, { statusCode, body }). */
function askGitHub(what, done) {
  const options = {
    hostname: 'api.github.com',
    path: '/repos/Waffleslop/POTACAT/releases/' + what,
    headers: { 'User-Agent': 'POTACAT/' + require('../package.json').version },
    timeout: 10000,
  };
  const req = require('https').get(options, (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => done(null, { statusCode: res.statusCode, body }));
  });
  req.on('timeout', () => { req.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })); });
  req.on('error', done);
}

/** The green bar with a Download link, and the answer to a manual check. */
function offerDownload({ version, url, name }) {
  reportManualCheck('available', { latestVersion: version, canAutoInstall: false });
  if (win && !win.isDestroyed()) win.webContents.send('update-available', { version, url, headline: name });
}

// macOS 12, and its own place has nothing newer. "You're up to date" is not the
// whole truth once 2.0 is out, so ask what the newest POTACAT is. If that
// question fails, the plain answer still holds for this Mac.
// `unknown`: its own place could not be read, so nothing is claimed about it; a
// 1.x version is still offered from the main release page.
/** @param {{ unknown?: boolean }} why */
function reportNothingNewerOnMacos12({ unknown }) {
  const currentVersion = app.getVersion();
  askGitHub('latest', (err, res) => {
    const r = err ? { outcome: 'error' } : updateFeedback.interpretLatestRelease({ ...res, currentVersion });
    const verdict = macLine.verdict(currentVersion, r.version || null);
    sendCatLog('[update] macOS 12: nothing newer for this Mac; newest POTACAT is ' + (r.version || 'not known') + ' - ' + verdict);
    if (verdict === 'available') { offerDownload({ version: r.version, url: r.url, name: r.headline }); return; }
    if (unknown && (verdict === 'last-planned' || !r.version)) {
      reportManualCheck('error', { message: 'The updates for macOS 12 could not be read.' });
      return;
    }
    if (reportManualCheck(verdict, { latestVersion: r.version })) return;
    if (!win || win.isDestroyed()) return;
    // At launch the longer message comes once for each version, not every day.
    if (verdict === 'last-planned' && firstLastPlannedNotice(currentVersion)) sendUpdateCheckStatus('last-planned', {});
    else win.webContents.send('update-up-to-date');
  });
}

function firstLastPlannedNotice(version) {
  const file = path.join(app.getPath('userData'), 'last-planned-notice.txt');
  try { if (fs.readFileSync(file, 'utf8') === version) return false; } catch { /* not shown yet */ }
  try { fs.writeFileSync(file, version); } catch (err) { sendCatLog('[update] could not note the message as shown: ' + (err && err.message)); }
  return true;
}

function isNewerVersion(current, latest) {
  const a = current.split('.').map(Number);
  const b = latest.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const av = a[i] || 0;
    const bv = b[i] || 0;
    if (bv > av) return true;
    if (bv < av) return false;
  }
  return false;
}

let _macSignedCache = null;
/**
 * Is this macOS build signed with a Developer ID (and thus notarized)?
 * Squirrel.Mac refuses to apply an update unless the running app carries a
 * valid Developer ID signature, so an ad-hoc/unsigned build must NOT offer
 * auto-updates (they'd download and then fail at the swap). Self-detecting so
 * the feature turns on the instant a signed build ships and stays off for
 * unsigned dev/ad-hoc builds — no manual flag to flip, no risk to existing
 * users. VERDICTS are cached; a check that could not run (codesign spawn
 * failure/timeout) is deliberately not — caching a boot-storm hiccup as
 * "unsigned" parked the whole session on the manual download link with no
 * way back but a relaunch (W3DFX on 1.10.11, 2026-08-28). Only ever runs
 * on macOS. Non-mac returns true (irrelevant).
 */
function macBuildIsSigned() {
  if (process.platform !== 'darwin') return true;
  if (_macSignedCache !== null) return _macSignedCache;
  try {
    const { spawnSync } = require('child_process');
    // /Applications/POTACAT.app/Contents/MacOS/POTACAT → the .app bundle.
    const appPath = process.execPath.replace(/\/Contents\/MacOS\/[^/]+$/, '');
    const r = spawnSync('codesign', ['-dv', '--verbose=2', appPath],
      { encoding: 'utf8', timeout: 5000 });
    if (r.error) {
      // codesign COULD NOT RUN - that is not a verdict on the signature.
      // Fail safe for THIS check (no fake auto-update offer) but leave the
      // cache empty so the next check retries instead of pinning the
      // session to the manual download link.
      sendCatLog('[update] codesign check could not run (' + r.error.message + ') - treating as unsigned for this check only');
      return false;
    }
    const out = (r.stderr || '') + (r.stdout || ''); // codesign writes to stderr
    _macSignedCache = /Authority=Developer ID Application/.test(out);
    if (!_macSignedCache) {
      sendCatLog('[update] codesign verdict: NOT a Developer ID build (status=' + r.status + '): ' + out.trim().split('\n').slice(0, 3).join(' | '));
    }
  } catch (err) {
    sendCatLog('[update] codesign check threw (' + (err && err.message) + ') - treating as unsigned for this check only');
    return false;
  }
  return _macSignedCache;
}

function checkForUpdates(opts) {
  const manual = !!(opts && opts.manual);
  // macOS auto-update requires a Developer ID signature + notarization —
  // Squirrel.Mac rejects the update swap otherwise (an ad-hoc DMG gave a
  // "Downloading… → Upgrade" flash with no actual update; WZ1H v1.5.23,
  // K3SBP 2026-05-15). So gate on the running build ACTUALLY being signed:
  // signed → electron-updater; ad-hoc/unsigned → the manual GitHub-notify
  // fallback, exactly as before. Windows/Linux are unaffected.
  const macOsAutoUpdateUnsupported = process.platform === 'darwin' && !macBuildIsSigned();
  const autoUpdater = getAutoUpdater();
  if (autoUpdater.isUpdaterActive() && !macOsAutoUpdateUnsupported) {
    // Installed build — use electron-updater
    sendCatLog('[update] checking via electron-updater (installed, Developer ID-signed build)' + (manual ? ' - manual' : ''));
    if (manual) startManualCheck(true);
    // Rejections also emit 'error', which reports the manual check; the
    // .catch only keeps an unhandled rejection out of the log.
    autoUpdater.checkForUpdates().catch(() => {});
    if (win && !win.isDestroyed()) {
      win.webContents.send('updater-active', true);
    }
  } else {
    // Portable build (or macOS) — manual GitHub release check
    // Say WHY, in the log a bug report carries - the branch choice was
    // invisible when W3DFX's Mac started offering the download link
    // instead of auto-updating (2026-08-28).
    sendCatLog('[update] checking via manual GitHub notify - reason: ' +
      (!autoUpdater.isUpdaterActive() ? 'updater inactive (portable/dev build)'
        : 'macOS build not verified as Developer ID signed'));
    if (win && !win.isDestroyed()) {
      win.webContents.send('updater-active', false);
    }
    if (manual) startManualCheck(false);
    checkForUpdatesManual();
  }
}

// --- Fetch release notes for a specific version ---
ipcMain.handle('get-release-notes', async (_event, version) => {
  const https = require('https');
  const tag = version.startsWith('v') ? version : `v${version}`;
  return new Promise((resolve) => {
    const options = {
      hostname: 'api.github.com',
      path: `/repos/Waffleslop/POTACAT/releases/tags/${tag}`,
      headers: { 'User-Agent': 'POTACAT/' + require('../package.json').version },
      timeout: 10000,
    };
    const req = https.get(options, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          resolve({ name: data.name || '', body: data.body || '' });
        } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
});

return { checkForUpdates };
};
