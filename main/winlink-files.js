// Winlink's folders, where its helper programs are (Pat, ardopcf, Dire Wolf), and a free local port.
const fs = require('fs');
const path = require('path');
const _wlNet = require('net');
const WinlinkPat = require('../lib/winlink-pat');
const DirewolfProcess = require('../lib/direwolf-process');
const ArdopProcess = require('../lib/ardop-process');

module.exports = function startWinlinkFiles({
  settingsOwner, app, appRoot, profileDir,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

function winlinkDir() {
  const call = String(settings.activeProfile || settings.myCallsign || '').trim();
  return call ? path.join(profileDir(call), 'winlink') : path.join(app.getPath('userData'), 'winlink');
}

function winlinkPaths() {
  const dir = winlinkDir();
  return {
    dir,
    config: path.join(dir, 'pat-config.json'),
    mbox: path.join(dir, 'mailbox'),
    log: path.join(dir, 'pat.log'),
    eventLog: path.join(dir, 'pat-events.json'),
    forms: path.join(dir, 'forms'),
    downloads: path.join(dir, 'downloads'),
    ardopLogs: path.join(dir, 'ardop-logs'),
  };
}

function _findBinary(candidates, bareName) {
  for (const p of candidates) {
    try { fs.accessSync(p, fs.constants.X_OK); return { path: p, found: true }; } catch { /* next */ }
  }
  return { path: bareName, found: false };
}

function findPat() {
  return _findBinary(WinlinkPat.patPathCandidates({
    settings, isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, appDir: appRoot, platform: process.platform,
  }), WinlinkPat.patBinaryName(process.platform));
}

let _direwolfSkipLogged = '';
function findDirewolf() {
  // #1031: say so once when a configured path is ignored (this also runs on status polls).
  const skipMsg = DirewolfProcess.skippedConfiguredPathMessage(settings, fs.statSync, (p) => fs.accessSync(p, fs.constants.X_OK));
  if (skipMsg !== _direwolfSkipLogged) {
    _direwolfSkipLogged = skipMsg;
    if (skipMsg) console.log('[Winlink] ' + skipMsg);
  }
  return _findBinary(DirewolfProcess.direwolfPathCandidates({
    settings, isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, appDir: appRoot, platform: process.platform,
  }), DirewolfProcess.direwolfBinaryName(process.platform));
}

function _winlinkAgwPort() {
  const n = parseInt(settings.winlinkAgwPort, 10);
  return n > 0 && n < 65536 ? n : DirewolfProcess.DIREWOLF_DEFAULTS.agwPort;
}

function findArdop() {
  return _findBinary(ArdopProcess.ardopPathCandidates({
    settings, isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, appDir: appRoot, platform: process.platform,
  }), ArdopProcess.ardopBinaryName(process.platform));
}

/** First port in [lo, hi] that 127.0.0.1 can bind right now. */
function winlinkFreePort([lo, hi]) {
  return new Promise((resolve) => {
    const tryPort = (p) => {
      if (p > hi) return resolve(0);
      const probe = _wlNet.createServer();
      probe.once('error', () => tryPort(p + 1));
      probe.once('listening', () => probe.close(() => resolve(p)));
      probe.listen(p, '127.0.0.1');
    };
    tryPort(lo);
  });
}

return {
  winlinkDir, winlinkPaths, _findBinary, findPat, findDirewolf, _winlinkAgwPort, findArdop, winlinkFreePort,
};
};
