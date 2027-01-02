const fs = require('fs');
const path = require('path');
const { resolveCloudflaredPath } = require('../lib/cloudflared');

module.exports = function startLauncher({ ipcMain, settingsOwner, tunnelOwner, saveSettings, appRoot, app, sendCatLog }) {
let settings = null;
let cloudTunnel = null;
settingsOwner.watch((s) => { settings = s; });
tunnelOwner.watch((t) => { cloudTunnel = t; });

// --- Remote Launcher install / uninstall / status ---
// The launcher (scripts/launcher.js) is a standalone Node script that runs
// on port 7301 outside POTACAT so the mobile app can restart POTACAT after
// a crash. These helpers expose install/uninstall as buttons in the
// renderer instead of requiring the user to run `node scripts/launcher-
// install.js` from a terminal. Logic ported from scripts/launcher-install.js
// (which still works as the CLI install path).
const _launcherOs = require('os');
function _launcherPaths() {
  const os = _launcherOs;
  const userData = app.getPath('userData');
  const launcherDest = path.join(userData, 'launcher.js');
  const platform = process.platform;
  let autostartPath;
  if (platform === 'win32') {
    autostartPath = path.join(
      process.env.APPDATA || '',
      'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup',
      'POTACAT-Launcher.vbs',
    );
  } else if (platform === 'darwin') {
    autostartPath = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.potacat.launcher.plist');
  } else {
    autostartPath = path.join(os.homedir(), '.config', 'autostart', 'potacat-launcher.desktop');
  }
  // The launcher hardcodes %APPDATA%/potacat (lowercase) as its config dir
  // regardless of how the Electron app is named. Match that here so the
  // pre-seeded config lands where the launcher will look for it.
  let launcherCfgDir;
  if (platform === 'win32') launcherCfgDir = path.join(process.env.APPDATA || '', 'potacat');
  else if (platform === 'darwin') launcherCfgDir = path.join(os.homedir(), 'Library', 'Application Support', 'potacat');
  // Linux is case-sensitive: settings live in userData (~/.config/POTACAT),
  // which is where scripts/launcher.js now looks too (getConfigDir).
  else launcherCfgDir = userData;
  return { userData, launcherDest, autostartPath, launcherCfgDir, platform };
}

function _resolveNodeExe() {
  // Prefer system Node when present — smaller process, no Electron
  // baggage. Fall back to this Electron binary with ELECTRON_RUN_AS_NODE=1
  // so users without Node still get a working launcher.
  try {
    const { execSync } = require('child_process');
    execSync('node --version', { stdio: 'pipe', timeout: 3000 });
    return { exe: 'node', useElectron: false };
  } catch {
    return { exe: process.execPath, useElectron: true };
  }
}

function _writeAutostartWindows(vbsPath, exe, useElectron, launcherScript) {
  const envLine = useElectron
    ? 'WshShell.Environment("Process").Item("ELECTRON_RUN_AS_NODE") = "1"\r\n'
    : '';
  const vbs =
    'Set WshShell = CreateObject("WScript.Shell")\r\n' +
    envLine +
    `WshShell.Run """${exe}"" ""${launcherScript}""", 0, False\r\n`;
  fs.mkdirSync(path.dirname(vbsPath), { recursive: true });
  fs.writeFileSync(vbsPath, vbs);
}

function _writeAutostartMac(plistPath, exe, useElectron, launcherScript, logDir) {
  const envBlock = useElectron
    ? '  <key>EnvironmentVariables</key>\n  <dict><key>ELECTRON_RUN_AS_NODE</key><string>1</string></dict>\n'
    : '';
  const plist =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0"><dict>\n' +
    '  <key>Label</key><string>com.potacat.launcher</string>\n' +
    '  <key>ProgramArguments</key>\n' +
    `  <array><string>${exe}</string><string>${launcherScript}</string></array>\n` +
    '  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n' +
    envBlock +
    `  <key>StandardOutPath</key><string>${path.join(logDir, 'launcher.log')}</string>\n` +
    `  <key>StandardErrorPath</key><string>${path.join(logDir, 'launcher.log')}</string>\n` +
    '</dict></plist>\n';
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.writeFileSync(plistPath, plist);
  try { require('child_process').execSync(`launchctl load "${plistPath}"`, { stdio: 'pipe' }); } catch {}
}

function _writeAutostartLinux(desktopPath, exe, useElectron, launcherScript) {
  const envPrefix = useElectron ? 'env ELECTRON_RUN_AS_NODE=1 ' : '';
  const entry =
    '[Desktop Entry]\nType=Application\nName=POTACAT Launcher\n' +
    `Exec=${envPrefix}${exe} ${launcherScript}\n` +
    'Hidden=false\nNoDisplay=true\nX-GNOME-Autostart-enabled=true\n';
  fs.mkdirSync(path.dirname(desktopPath), { recursive: true });
  fs.writeFileSync(desktopPath, entry);
}

// Spawn the launcher subprocess. Idempotent — if a launcher is already
// bound to port 7301, the new spawn fails to bind and exits, leaving
// the existing one in place. Used by both _installLauncher (after
// extracting the script + writing autostart) and _startLauncher (when
// the autostart entry exists but no process is currently running).
//
// stdout/stderr are appended to launcher.log in the launcher config
// dir so when the spawn dies immediately (missing settings, port
// collision with stale process, TLS cert mismatch, etc.), the error
// message survives instead of vanishing into stdio:'ignore'. Casey
// 2026-06-09 spent the better part of an hour staring at "spawned PID
// X" with no clue why each PID was dying — that's exactly what this
// log file is for.
function _spawnLauncherProc(launcherDest) {
  const { exe, useElectron } = _resolveNodeExe();
  const { spawn } = require('child_process');
  const env = { ...process.env };
  if (useElectron) env.ELECTRON_RUN_AS_NODE = '1';
  // Open the log fd before spawn so the child inherits it. Append mode
  // keeps history across spawns (you can see all the failed attempts
  // back to back).
  const { launcherCfgDir } = _launcherPaths();
  /** @type {number | 'ignore'} */
  let logFd = 'ignore';
  try {
    fs.mkdirSync(launcherCfgDir, { recursive: true });
    const logPath = path.join(launcherCfgDir, 'launcher.log');
    logFd = fs.openSync(logPath, 'a');
    fs.writeSync(logFd, `\n--- spawn @ ${new Date().toISOString()} pid-parent=${process.pid} ---\n`);
  } catch (e) {
    // If we can't open the log, fall back to ignored stdio — spawning
    // is more important than logging.
    logFd = 'ignore';
  }
  const child = spawn(exe, [launcherDest], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env, windowsHide: true,
  });
  child.unref();
  // Close our parent-side fd reference; the child kept its own copy via
  // dup2 at spawn time.
  if (typeof logFd === 'number') {
    try { fs.closeSync(logFd); } catch {}
  }
  return { pid: child.pid, useElectron };
}

// Extract launcher.js from the bundled source (app.asar in packaged
// installs, the source tree in dev) to its on-disk destination.
// Factored out of _installLauncher so _startLauncher can auto-recover
// when the script has gone missing between sessions (POTACAT upgrade
// wiped appdata, user manually cleaned, etc.) without making the user
// do a manual Uninstall + Install round-trip.
// The bundled launcher script. A packaged build carries it twice: inside
// app.asar (files) and beside it as Resources/scripts/launcher.js
// (extraResources — the copy `--launcher` mode runs). W0EGR's 1.13.0 Mac
// build had only the second, and Install read only the first: "ENOENT,
// scripts/launcher.js not found in .../app.asar" on every click. Read
// whichever exists, the on-disk copy first.
function _bundledLauncherSource() {
  const candidates = [
    ...(app.isPackaged ? [path.join(process.resourcesPath, 'scripts', 'launcher.js')] : []),
    path.join(appRoot, 'scripts', 'launcher.js'),
  ];
  for (const p of candidates) {
    try { return fs.readFileSync(p, 'utf8'); } catch {}
  }
  throw new Error(`the launcher script is missing from this install (looked in ${candidates.join(' and ')}) — reinstall POTACAT`);
}
function _extractLauncherScript(launcherDest) {
  const srcContent = _bundledLauncherSource();
  fs.mkdirSync(path.dirname(launcherDest), { recursive: true });
  fs.writeFileSync(launcherDest, srcContent);
}

async function _installLauncher() {
  try {
    const { launcherDest, autostartPath, launcherCfgDir, platform } = _launcherPaths();
    // Extract launcher.js to a stable on-disk path (works for packaged
    // installs where the source is inside app.asar — Electron's fs
    // honors asar transparently).
    _extractLauncherScript(launcherDest);

    // Pre-seed launcher-config.json (port 7301 + HTTP; matches what the
    // mobile LauncherService expects by default).
    fs.mkdirSync(launcherCfgDir, { recursive: true });
    const cfgPath = path.join(launcherCfgDir, 'launcher-config.json');
    if (!fs.existsSync(cfgPath)) {
      fs.writeFileSync(cfgPath, JSON.stringify({ port: 7301, potacatPath: 'auto', https: false }, null, 2));
    }

    if (platform === 'win32') {
      const { exe, useElectron } = _resolveNodeExe();
      _writeAutostartWindows(autostartPath, exe, useElectron, launcherDest);
    } else if (platform === 'darwin') {
      const { exe, useElectron } = _resolveNodeExe();
      _writeAutostartMac(autostartPath, exe, useElectron, launcherDest, launcherCfgDir);
    } else {
      const { exe, useElectron } = _resolveNodeExe();
      _writeAutostartLinux(autostartPath, exe, useElectron, launcherDest);
    }

    // Spawn the launcher now so the user doesn't have to log out and back
    // in. _spawnLauncherProc is idempotent.
    const { pid, useElectron } = _spawnLauncherProc(launcherDest);
    sendCatLog(`[Launcher] Installed at ${autostartPath} (using ${useElectron ? 'Electron' : 'node'} → spawned PID ${pid})`);
    return { ok: true, autostartPath, launcherDest, pid, useElectron };
  } catch (err) {
    sendCatLog(`[Launcher] Install failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

// Start the launcher without touching the autostart entry. Used by the
// "Start now" button when state is "installed, not running" — the user
// has an autostart entry but no process is bound to 7301 (machine
// hasn't logged out/in since install, the launcher crashed, or the
// script went missing from appdata between sessions). Auto-re-extracts
// launcher.js if it's missing so the user doesn't have to do a manual
// Uninstall + Install round-trip — Casey 2026-06-09 hit exactly that
// when an autostart entry survived from a prior install but the script
// file had been wiped.
async function _startLauncher() {
  try {
    const { launcherDest } = _launcherPaths();
    let reExtracted = false;
    if (!fs.existsSync(launcherDest)) {
      try {
        _extractLauncherScript(launcherDest);
        reExtracted = true;
        sendCatLog(`[Launcher] launcher.js was missing at ${launcherDest} — re-extracted from bundled source`);
      } catch (extractErr) {
        // Only fails when scripts/launcher.js isn't in the bundle —
        // typically a packaged install built before scripts/launcher.js
        // was added to the electron-builder files allowlist. Surface
        // the path so the user knows what's missing.
        const msg = `Could not re-extract launcher script: ${extractErr.message}. Try updating POTACAT to the latest release.`;
        sendCatLog(`[Launcher] Start failed: ${msg}`);
        return { ok: false, error: msg };
      }
    }
    const { pid, useElectron } = _spawnLauncherProc(launcherDest);
    sendCatLog(`[Launcher] Start now → spawned PID ${pid} (using ${useElectron ? 'Electron' : 'node'})${reExtracted ? ' [re-extracted script]' : ''}`);
    return { ok: true, pid, useElectron, reExtracted };
  } catch (err) {
    sendCatLog(`[Launcher] Start failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

// An installed launcher runs a COPY of scripts/launcher.js in userData, made
// at Install and never again — so every launcher fix since (#70/#71/#80 in
// 1.10.5/1.10.8, newest-install in 1.10.12, the #84 fixes) never reached
// anyone who had already installed it; "restart the launcher after
// updating" could not help. At launch: if the copy differs from this
// build's, replace it, and restart a running launcher so it runs the new
// code. A launcher run by system Node writes no PID file; that one picks the
// new copy up at its next start (next login).
async function _refreshInstalledLauncher() {
  try {
    const { launcherDest, launcherCfgDir } = _launcherPaths();
    if (!fs.existsSync(launcherDest)) return; // never installed
    const bundled = _bundledLauncherSource();
    if (fs.readFileSync(launcherDest, 'utf8') === bundled) return;
    fs.writeFileSync(launcherDest, bundled);
    let pid = 0;
    try { pid = parseInt(fs.readFileSync(path.join(launcherCfgDir, 'launcher.pid'), 'utf8').trim(), 10) || 0; } catch {}
    let alive = false;
    if (pid) { try { process.kill(pid, 0); alive = true; } catch {} }
    if (!alive) {
      sendCatLog('[Launcher] Updated the installed launcher to this version (it takes effect the next time it starts)');
      return;
    }
    try { process.kill(pid); } catch {}
    // Wait for its port to free, then start it again on the new code.
    const net = require('net');
    const portFree = () => new Promise((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(false));
      probe.once('listening', () => probe.close(() => resolve(true)));
      probe.listen(7301, '0.0.0.0');
    });
    for (let i = 0; i < 20 && !(await portFree()); i++) await new Promise(r => setTimeout(r, 250));
    const { pid: newPid } = _spawnLauncherProc(launcherDest);
    sendCatLog(`[Launcher] Updated the installed launcher to this version and restarted it (PID ${pid} -> ${newPid})`);
  } catch (err) {
    sendCatLog(`[Launcher] Could not update the installed launcher: ${err.message}`);
  }
}

async function _uninstallLauncher() {
  try {
    const { autostartPath, platform } = _launcherPaths();
    let removed = false;
    if (fs.existsSync(autostartPath)) {
      if (platform === 'darwin') {
        try { require('child_process').execSync(`launchctl unload "${autostartPath}"`, { stdio: 'pipe' }); } catch {}
      }
      fs.unlinkSync(autostartPath);
      removed = true;
    }
    sendCatLog(`[Launcher] Uninstalled — autostart entry ${removed ? 'removed' : 'was already absent'}`);
    return {
      ok: true,
      removed,
      note: 'Any launcher already running keeps running until reboot — restart your computer or kill the process to fully stop it.',
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ── Restart from anywhere (docs/remote-launcher-anywhere-scope.md) ─────────
// The launcher runs its own cloudflared connector on the Cloud Tunnel when
// launcher-config.json carries the tunnel's token (Casey 2026-10-27: option
// A, on by default). This keeps that copy exactly in step: written while the
// launcher is installed, the tunnel is on and launcherViaCloud is not false;
// removed otherwise (tunnel revoked, launcher uninstalled, setting off). The
// file is the launcher's own config, never exported and never in a report.
function launcherCloudSync(reason) {
  let cfgPath, installed;
  try {
    const p = _launcherPaths();
    cfgPath = path.join(p.launcherCfgDir, 'launcher-config.json');
    installed = fs.existsSync(p.autostartPath);
  } catch { return; }
  if (!fs.existsSync(cfgPath)) return;          // never installed here
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { return; }
  const creds = cloudTunnel && typeof cloudTunnel.launcherCredentials === 'function' ? cloudTunnel.launcherCredentials() : null;
  let want = null;
  if (installed && settings.launcherViaCloud === false) want = { enabled: false };
  else if (installed && creds) {
    let cloudflaredPath = '';
    try { cloudflaredPath = resolveCloudflaredPath() || ''; } catch {}
    want = { enabled: true, tunnelToken: creds.tunnelToken, cloudHost: creds.cloudHost, cloudflaredPath };
  }
  if (JSON.stringify(cfg.cloud || null) === JSON.stringify(want)) return;
  if (want) cfg.cloud = want; else delete cfg.cloud;
  try {
    const tmp = cfgPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, cfgPath);
    try { fs.chmodSync(cfgPath, 0o600); } catch {}
  } catch (err) {
    sendCatLog(`[Launcher] could not update the launcher's Cloud Tunnel settings: ${err && err.message || err}`);
    return;
  }
  sendCatLog(want && want.tunnelToken
    ? `[Launcher] Restart from anywhere: on, through ${want.cloudHost} (${reason})`
    : `[Launcher] Restart from anywhere: off (${reason}; ${!installed ? 'launcher not installed' : settings.launcherViaCloud === false ? 'turned off in Settings' : 'no Cloud Tunnel'})`);
}

async function _launcherStatus() {
  const { autostartPath, launcherDest } = _launcherPaths();
  const installed = fs.existsSync(autostartPath);
  // Probe 127.0.0.1:7301 — the launcher may be serving plain HTTP OR
  // HTTPS depending on whether it found a Tailscale cert at startup
  // (scripts/launcher.js:loadTailscaleCert). We probe BOTH in parallel
  // and treat any response as "alive." Pre-2026-06-09 this only probed
  // HTTP, which misreported as "not running" whenever the launcher
  // switched to HTTPS — exactly what Casey hit when his cached
  // Tailscale cert made the launcher pick HTTPS while status kept
  // asking over HTTP. Any HTTP code (incl. 401) means a server bound
  // the port; an actual ECONNREFUSED / timeout / TLS error from BOTH
  // legs means nothing is listening.
  const probe = (mod, opts) => new Promise((resolve) => {
    const req = mod.request(opts, (res) => { res.resume(); resolve(true); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
  const baseOpts = { host: '127.0.0.1', port: 7301, path: '/status', method: 'GET', timeout: 1000 };
  // HTTPS leg accepts self-signed (the launcher's TLS cert is local,
  // not trusted by the system CA store).
  const [httpAlive, httpsAlive] = await Promise.all([
    probe(require('http'), baseOpts),
    probe(require('https'), { ...baseOpts, rejectUnauthorized: false }),
  ]);
  const running = httpAlive || httpsAlive;
  // The replica's state comes from the launcher's own authed /status (the
  // callsign is accepted from this machine).
  let cloud = null;
  if (running) {
    const readJson = (mod, opts) => new Promise((resolve) => {
      const req = mod.request(opts, (res) => {
        let body = ''; res.on('data', (c) => { body += c; });
        res.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.end();
    });
    const authed = { ...baseOpts, timeout: 3000, headers: { Authorization: 'Bearer ' + String(settings.myCallsign || '') } };
    const st = httpAlive ? await readJson(require('http'), authed) : await readJson(require('https'), { ...authed, rejectUnauthorized: false });
    if (st && typeof st.cloud === 'string') cloud = st.cloud;
  }
  const tunnel = cloudTunnel && typeof cloudTunnel.launcherCredentials === 'function' ? cloudTunnel.launcherCredentials() : null;
  return {
    installed, running, autostartPath, launcherDest,
    viaCloud: settings.launcherViaCloud !== false,
    tunnelOn: !!tunnel, cloudHost: tunnel ? tunnel.cloudHost : '',
    cloud,                     // replica state from the launcher; null = an older launcher or not running
  };
}

/** The bug report's **Launcher:** line. */
async function launcherDiagLine() {
  try {
    const s = await _launcherStatus();
    if (!s.installed && !s.running) return 'not installed';
    const parts = [s.installed ? 'installed' : 'running without autostart', s.running ? 'running' : 'not running'];
    if (!s.viaCloud) parts.push('restart from anywhere off');
    else if (!s.tunnelOn) parts.push('no Cloud Tunnel');
    else parts.push('cloud ' + (s.cloud || 'unknown (older launcher?)'));
    return parts.join(', ');
  } catch (err) { return 'unknown (' + (err && err.message || err) + ')'; }
}

// Called by main.js at start, where these handlers have always been registered.
function register() {
  // --- Remote Launcher install / uninstall / status ---
  // Lets the phone start/restart POTACAT when it crashes or the user
  // closes it. The launcher itself (scripts/launcher.js) is a standalone
  // Node script on port 7301 — separate process so it outlives POTACAT.
  // Install logic ported inline from scripts/launcher-install.js so we
  // don't need a shell-out (and `node` doesn't need to be on PATH).
  // Install/Uninstall ARE the opt-in: persist it so boot re-asserts the login
  // item only for operators who chose it (and stops for those who removed it).
  ipcMain.handle('launcher-install', async () => {
    const r = await _installLauncher();
    if (r && r.ok && settings.enableLauncher !== true) { settings.enableLauncher = true; saveSettings(settings); }
    launcherCloudSync('launcher installed');
    return r;
  });
  ipcMain.handle('launcher-uninstall', async () => {
    const r = await _uninstallLauncher();
    if (r && r.ok && settings.enableLauncher !== false) { settings.enableLauncher = false; saveSettings(settings); }
    launcherCloudSync('launcher uninstalled');
    return r;
  });
  // "Restart from anywhere through your Cloud Tunnel" (Settings > ECHOCAT).
  ipcMain.handle('launcher-set-via-cloud', async (_e, on) => {
    settings.launcherViaCloud = !!on;
    saveSettings(settings);
    launcherCloudSync(on ? 'turned on in Settings' : 'turned off in Settings');
    return _launcherStatus();
  });
  ipcMain.handle('launcher-diag', async () => launcherDiagLine());
  ipcMain.handle('launcher-status', async () => _launcherStatus());
  ipcMain.handle('launcher-start', async () => _startLauncher());
}

return { _refreshInstalledLauncher, launcherCloudSync, _installLauncher, _uninstallLauncher, register };
};
