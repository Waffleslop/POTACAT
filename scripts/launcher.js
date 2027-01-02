#!/usr/bin/env node
// POTACAT Remote Launcher — standalone HTTPS server for starting/stopping POTACAT remotely.
// Runs as a Windows startup task (Startup folder VBS).
// Zero npm dependencies — uses only Node.js built-ins.
//
// Auth: an ECHOCAT paired-device token (Bearer) from anywhere; your callsign
//       (or launcherPassphrase in settings.json) from the LAN or tailnet only.
//
// Restart from anywhere (docs/remote-launcher-anywhere-scope.md, Casey
// 2026-10-27): when POTACAT writes the Cloud Tunnel's token into
// launcher-config.json, the launcher runs its own cloudflared connector on the
// same tunnel (a "replica"), so <call>.potacat.com/launcher/* still answers
// while POTACAT is down. Through the tunnel only a device token is accepted,
// the HTML page is 404, and rate limits key on cf-connecting-ip.
//
// Usage:  node scripts/launcher.js [--port PORT] [--no-tls]
// Config: %APPDATA%/potacat/launcher-config.json (port, https)
// Auth:   %APPDATA%/potacat/settings.json (myCallsign or launcherPassphrase)

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { execSync, execFile, spawn } = require('child_process');
const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');

// --- Config ---
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

function getConfigDir() {
  if (process.env.POTACAT_LAUNCHER_DIR) return process.env.POTACAT_LAUNCHER_DIR; // tests
  if (IS_WIN) return path.join(process.env.APPDATA || '', 'potacat');
  if (IS_MAC) return path.join(os.homedir(), 'Library', 'Application Support', 'potacat');
  // Linux is case-sensitive, and app.setName('POTACAT') puts the real
  // settings in ~/.config/POTACAT. Reading only 'potacat' found no callsign
  // and exited (it worked only where a pre-1.7.4 lowercase folder was left
  // behind — KB2UXB's laptop yes, desktop no). Prefer the folder that
  // actually holds settings.json.
  const upper = path.join(os.homedir(), '.config', 'POTACAT');
  const lower = path.join(os.homedir(), '.config', 'potacat');
  if (fs.existsSync(path.join(upper, 'settings.json'))) return upper;
  if (fs.existsSync(path.join(lower, 'settings.json'))) return lower;
  return upper;
}

const CONFIG_DIR = getConfigDir();
const CONFIG_PATH = path.join(CONFIG_DIR, 'launcher-config.json');
const SETTINGS_PATH = path.join(CONFIG_DIR, 'settings.json');
const DEFAULT_PORT = 7301;
const ECHOCAT_PORT = 7300;
const PROCESS_NAME = IS_WIN ? 'POTACAT.exe' : 'POTACAT';
// Linux: the packaged binary is lowercase 'potacat', renamed 'potacat.bin'
// behind the sandbox wrapper since 1.8.9 — pgrep -x "POTACAT" never matched.
const LINUX_PROCESS_NAMES = ['potacat.bin', 'potacat', 'POTACAT'];
const RATE_LIMIT_WINDOW = 60000;
const RATE_LIMIT_MAX = 20;
// Authed status polls only (see checkRateLimit buckets): the page polls
// every 5s = 12/min per tab; 60 leaves headroom for several open tabs.
const STATUS_RATE_LIMIT_MAX = 60;

// https defaults to false: the launcher's self-signed cert is rejected by
// iOS fetch (and Android's underlying URLConnection) even with
// NSAllowsArbitraryLoads set, so ECHOCAT mobile can't reach an HTTPS
// launcher without cert-pinning support — that's still on the mobile-side
// roadmap. The launcher stays auth'd by callsign-as-Bearer-token over HTTP,
// which is acceptable for LAN / Tailscale surfaces. Flip back to true for a
// packaged-cert future or for browser-only usage; users who prefer HTTPS
// today can still set "https": true in launcher-config.json explicitly.
// (Mobile dev report 2026-05-04.)
let config = { port: DEFAULT_PORT, potacatPath: 'auto', https: false };
let startedAt = null;

// --- Installer handshake (launcher.pid) ---
// When this launcher runs as the packaged Electron binary (POTACAT.exe with
// ELECTRON_RUN_AS_NODE) it holds an image lock on <INSTDIR>\POTACAT.exe,
// which used to wedge upgrades/uninstalls. The NSIS installer used to sweep
// for us with a PowerShell CIM query — which Sophos/EDR lockdown policies
// kill outright when the installer was launched from a browser
// ("BrowserAncestorPowershell", Sophos report 2026-07-19). So instead we
// advertise our PID here and the installer terminates exactly this process
// with in-process WinAPI calls (build/installer.nsh _KillLauncher) — no
// shell, nothing for an EDR to flag. node.exe launchers never lock INSTDIR,
// so they don't write the file. Removed on clean exit; the installer
// validates the PID still maps to a POTACAT.exe image before killing, so a
// stale file after a crash is harmless.
const PID_PATH = path.join(CONFIG_DIR, 'launcher.pid');
function writePidFile() {
  if (!process.versions.electron) return;
  try { fs.writeFileSync(PID_PATH, String(process.pid)); } catch { /* non-fatal */ }
}
function removePidFile() {
  // Only remove our own advertisement — an EADDRINUSE loser exiting must not
  // delete the winning launcher's file.
  try {
    if (fs.readFileSync(PID_PATH, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PID_PATH);
  } catch { /* non-fatal */ }
}

// --- Load config ---
function loadConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    config = { ...config, cloud: null, ...JSON.parse(raw) };
  } catch {
    // Config is optional — defaults are fine
    console.log(`[Launcher] No launcher-config.json found, using defaults (port ${DEFAULT_PORT})`);
  }
}

// --- Get passphrase from POTACAT settings ---
//
// POTACAT v1.8 split its settings into a global file + per-operator
// profile files (multi-op support). `launcherPassphrase` stays in the
// global file (machine-scoped), but `myCallsign` moved into the per-
// operator profile file pointed at by `activeProfile`. We try both
// layouts so a fresh install AND an upgraded install both work, and
// legacy single-file installs that never ran a multi-op migration
// keep working too.
function getPassphrase() {
  let globalSettings = {};
  try {
    globalSettings = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  } catch {}

  // 1. Explicit override always wins, regardless of layout.
  if (globalSettings.launcherPassphrase) return globalSettings.launcherPassphrase.trim();

  // 2. Legacy / pre-multi-op: callsign lived in the global file.
  if (globalSettings.myCallsign) return globalSettings.myCallsign.trim();

  // 3. Multi-op layout (v1.8+): follow activeProfile → per-operator file.
  if (globalSettings.activeProfile) {
    const profilePath = path.join(CONFIG_DIR, 'profiles', globalSettings.activeProfile, 'settings.json');
    try {
      const profileSettings = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
      if (profileSettings.launcherPassphrase) return profileSettings.launcherPassphrase.trim();
      if (profileSettings.myCallsign) return profileSettings.myCallsign.trim();
    } catch {}
  }
  return null;
}

// --- CLI args override ---
function parseArgs() {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) config.port = parseInt(args[++i], 10);
    if (args[i] === '--no-tls') config.https = false;
  }
}

// --- Process detection ---
const MY_PID = process.pid;

// A launcher that runs as full Electron (POTACAT.exe --launcher) has GPU and
// utility children that are ALSO POTACAT.exe, and a launcher run as
// Electron-as-Node is POTACAT.exe running launcher.js. Counting those as
// "POTACAT is running" made Start a no-op ("already running") after a reboot
// with no window anywhere, and Stop/Restart killed the launcher's own
// children (officiallor #84). With the process table's parent PIDs and
// command lines, keep only the real app: not us, not our children, not
// another launcher, not a launcher's child.
let _pidCache = null;
function getWindowsAppPids() {
  if (_pidCache && Date.now() - _pidCache.at < 4000) return _pidCache.pids; // one CIM query costs ~1 s
  const script = "Get-CimInstance Win32_Process -Filter \"Name='" + PROCESS_NAME + "'\" | " +
    'Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress';
  const out = execSync('powershell -NoProfile -NonInteractive -Command -', {
    input: script, encoding: 'utf8', timeout: 8000, windowsHide: true,
  }).trim();
  let rows = out ? JSON.parse(out) : [];
  if (!Array.isArray(rows)) rows = [rows];
  const pids = appPidsFromProcessTable(rows, MY_PID);
  const mains = appMainPidsFromProcessTable(rows, MY_PID);
  _pidCache = { at: Date.now(), pids, mains };
  return pids;
}

/** The app's MAIN processes (no --type=) from the last process-table read. */
function getWindowsAppMainPids() {
  getWindowsAppPids();
  return (_pidCache && _pidCache.mains) || [];
}

/** Pure: which rows are the POTACAT app (not a launcher, not a launcher's child). */
function appPidsFromProcessTable(rows, myPid) {
  const isLauncher = (r) => r.ProcessId === myPid || /--launcher\b|launcher\.js/i.test(r.CommandLine || '');
  const launcherPids = new Set(rows.filter(isLauncher).map(r => r.ProcessId));
  launcherPids.add(myPid);
  // The app's main process first (no --type=), so /status names it rather
  // than a GPU or renderer child.
  const isChild = (r) => /--type=/.test(r.CommandLine || '') ? 1 : 0;
  // A launcher's child is excluded only when it is one of the launcher's own
  // Electron helpers (--type=gpu-process, --type=utility, ...). A plain
  // POTACAT.exe whose parent is the launcher is the APP the launcher
  // started: excluding it (1.10.23) made Stop kill only the app's renderer
  // and GPU children — the window vanished, the app kept running, and Stop
  // reported success (officiallor #84, 1.10.24).
  const isLauncherHelper = (r) => launcherPids.has(r.ParentProcessId) && isChild(r) === 1;
  return rows
    .filter(r => r && r.ProcessId && !launcherPids.has(r.ProcessId) && !isLauncherHelper(r))
    .sort((a, b) => isChild(a) - isChild(b))
    .map(r => r.ProcessId);
}

/**
 * Pure: the POTACAT app's PIDs from the text of ps -eww -o pid=,ppid=,args= on
 * Linux or macOS. Keeps only rows that are the POTACAT binary (Linux:
 * potacat.bin / potacat / POTACAT; macOS: the main MacOS/POTACAT, not
 * "POTACAT Helper"), then applies the same launcher filter as Windows, so a
 * tray launcher (potacat.bin --launcher) and its zygote/gpu/utility helpers
 * are not "POTACAT is running" and are never killed by Restart.
 */
function unixAppPidsFromPs(text, myPid, isMac, knownExe) {
  const nameRe = isMac
    // Anchored to the executable at the start of the command line, with
    // space-free path segments: an editor, debugger or shell with the binary
    // as an ARGUMENT is never the app (and is never killed). A path with a
    // space fails the safe way: the app is not found, nothing is killed.
    ? /^(?:\/[^\s\/]+)*\/MacOS\/POTACAT(?:\s|$)|^POTACAT(?:\s|$)/
    : /^(?:\S*\/)?(?:potacat\.bin|potacat|POTACAT)(?:\s|$)/;
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const cmd = m[3];
    const pid = Number(m[1]);
    // Keep our own row and any launcher row so appPidsFromProcessTable can
    // recognise them (and their children), whatever the binary is called.
    const known = knownExe && (cmd === knownExe || cmd.startsWith(knownExe + ' ')); // a path with a space
    if (!known && !nameRe.test(cmd) && pid !== myPid && !/--launcher\b|launcher\.js/i.test(cmd)) continue;
    rows.push({ ProcessId: pid, ParentProcessId: Number(m[2]), CommandLine: cmd });
  }
  // On Linux a launcher's gpu/utility helper can hang off its zygote rather
  // than the launcher itself, so follow --type= helpers down the whole tree
  // before the (direct-parent) shared filter runs.
  const tree = new Set([myPid]);
  for (const r of rows) if (/--launcher\b|launcher\.js/i.test(r.CommandLine)) tree.add(r.ProcessId);
  for (let grew = true; grew;) {
    grew = false;
    for (const r of rows) {
      if (!tree.has(r.ProcessId) && tree.has(r.ParentProcessId) && /--type=/.test(r.CommandLine)) { tree.add(r.ProcessId); grew = true; }
    }
  }
  return appPidsFromProcessTable(rows.filter(r => !tree.has(r.ProcessId) || r.ProcessId === myPid), myPid);
}

/** Pure: the app's main processes (the ones a graceful close is sent to). */
function appMainPidsFromProcessTable(rows, myPid) {
  const app = new Set(appPidsFromProcessTable(rows, myPid));
  return rows.filter(r => r && app.has(r.ProcessId) && !/--type=/.test(r.CommandLine || '')).map(r => r.ProcessId);
}

// --- Stopping the app without stopping ourselves (#819) ---
// POTACAT's Install / Start now buttons spawn the launcher, so the launcher
// can be a child in POTACAT's process tree. `taskkill /T` walks parent PIDs
// (detached: true does not break that link on Windows), so the forced stop
// of a restart killed the launcher too and the start step never ran: the
// remote operator was stranded until someone at home started POTACAT. The
// stop now reads the whole process table, plans the kill itself and leaves
// out this launcher and everything under it (its own cloudflared connector).
// Everything else POTACAT started (rigctld, Dire Wolf, ardopcf, Pat,
// cloudflared, Mercury, the Yaesu scope helper, ...) is still killed, so the
// restarted app can bind its ports and serial devices again.

/** Pure: "pid ppid createdMs" lines (the PowerShell query below) -> rows. */
function parseProcessTable(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)(?:\s+(\d+))?\s*$/.exec(line);
    if (!m) continue;
    const created = m[3] ? Number(m[3]) : 0;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), created: created > 0 ? created : null });
  }
  return rows;
}

/**
 * Pure: which PIDs a stop kills. rows: [{ pid, ppid, created }] (created in
 * ms, or null when unknown). roots: the app's PIDs. keepPid: this launcher.
 * Returns { kill, spared, launcherInTree }: kill lists every process under
 * the roots, parents before children (a parent killed first cannot start a
 * new child), except keepPid and its descendants.
 */
function treeKillPlan(rows, roots, keepPid) {
  const byPid = new Map();
  for (const r of rows || []) if (r && r.pid) byPid.set(r.pid, r);
  const kids = new Map();
  for (const r of byPid.values()) {
    if (r.ppid === r.pid) continue;
    const parent = byPid.get(r.ppid);
    // Windows keeps a dead parent's PID in ParentProcessId; once that PID is
    // reused, an unrelated older process looks like the new one's child. A
    // real child is never older than its parent.
    if (parent && parent.created != null && r.created != null && r.created < parent.created) continue;
    if (!kids.has(r.ppid)) kids.set(r.ppid, []);
    kids.get(r.ppid).push(r.pid);
  }
  // Spared: this launcher and its own children. The walk stops at the app:
  // the POTACAT the launcher started is the launcher's child, and it is
  // exactly what a stop is for.
  const rootSet = new Set(roots || []);
  const spared = new Set();
  const walk = [keepPid];
  while (walk.length) {
    const pid = walk.shift();
    if (spared.has(pid) || (pid !== keepPid && rootSet.has(pid))) continue;
    spared.add(pid);
    walk.push(...(kids.get(pid) || []));
  }
  const kill = [];
  const seen = new Set();
  let launcherInTree = false;
  const queue = [...(roots || [])];
  while (queue.length) {
    const pid = queue.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    if (spared.has(pid)) { launcherInTree = true; continue; }
    if (!byPid.has(pid)) continue; // already gone
    kill.push(pid);
    queue.push(...(kids.get(pid) || []));
  }
  return { kill, spared: [...spared], launcherInTree };
}

/** Pure: the PIDs of a plan that are still the same processes (same start time). */
function stillAlive(pids, before, now) {
  const was = new Map((before || []).map(r => [r.pid, r]));
  const is = new Map((now || []).map(r => [r.pid, r]));
  return (pids || []).filter((pid) => {
    const a = was.get(pid), b = is.get(pid);
    return !!(a && b && (a.created == null || b.created == null || a.created === b.created));
  });
}

/** Every process on the machine: pid, parent pid, start time (ms). */
function readWindowsProcessTable() {
  const script = 'Get-CimInstance Win32_Process | ForEach-Object { ' +
    '$c = 0; if ($_.CreationDate) { $c = [long]($_.CreationDate.ToFileTimeUtc() / 10000) }; ' +
    '"$($_.ProcessId) $($_.ParentProcessId) $c" }';
  const out = execSync('powershell -NoProfile -NonInteractive -Command -', {
    input: script, encoding: 'utf8', timeout: 15000, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  });
  const rows = parseProcessTable(out);
  if (!rows.length) throw new Error('empty process table');
  return rows;
}

/** taskkill a list of PIDs in one call (each one alone, never /T). */
function taskkillEach(pids, force) {
  if (!pids.length) return '';
  const args = pids.map(pid => `/PID ${Number(pid)}`).join(' ');
  try {
    execSync(`taskkill ${force ? '/F ' : ''}${args}`, { timeout: 15000, windowsHide: true, stdio: 'pipe' });
    return '';
  } catch (err) {
    // Non-zero when any one PID failed (already gone, or a window-less
    // process asked to close); the others were still handled.
    return String((err && err.message) || '').split('\n')[0];
  }
}

/** Get all PIDs of POTACAT.exe except our own launcher process */
function getOtherPids() {
  if (IS_WIN) {
    try { return getWindowsAppPids(); } catch (err) { /* no PowerShell/CIM: the tasklist fallback below */ }
  }
  try {
    if (IS_WIN) {
      const out = execSync(`tasklist /FI "IMAGENAME eq ${PROCESS_NAME}" /FO CSV /NH`, {
        encoding: 'utf8', timeout: 5000, windowsHide: true,
      });
      // Parse line-by-line, anchored to the first two CSV fields
      // ("IMAGE","PID",...). The old global regex /"[^"]*","(\d+)"/g
      // also matched later quoted-number fields like the session column
      // ("Console","1") and returned bogus PID 1 — which made isRunning()
      // permanently true so "start" became a silent no-op. K3SBP 2026-05-28.
      const pids = [];
      for (const line of out.trim().split(/\r?\n/)) {
        const m = line.match(/^"[^"]*","(\d+)"/);
        if (!m) continue;
        const pid = parseInt(m[1], 10);
        if (pid && pid !== MY_PID) pids.push(pid);
      }
      return pids;
    } else {
      // Same filter as Windows: one process-table read, then drop this launcher,
      // anything running --launcher / launcher.js, and a launcher's own helpers.
      const out = execSync('ps -eww -o pid=,ppid=,args=', { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024 });
      return unixAppPidsFromPs(out, MY_PID, IS_MAC, _macExe);
    }
  } catch {
    return [];
  }
}

function isRunning() {
  return getOtherPids().length > 0;
}

function getPid() {
  const pids = getOtherPids();
  return pids.length > 0 ? pids[0] : null;
}

// --- ECHOCAT port probe ---
function isEchocatListening() {
  return new Promise(resolve => {
    const sock = new net.Socket();
    sock.setTimeout(2000);
    sock.on('connect', () => { sock.destroy(); resolve(true); });
    sock.on('error', () => resolve(false));
    sock.on('timeout', () => { sock.destroy(); resolve(false); });
    sock.connect(ECHOCAT_PORT, '127.0.0.1');
  });
}

// --- Find POTACAT exe ---
// Gather EVERY plausible install and launch the newest (by exe mtime - the
// updater rewrites the binary, so newest mtime = newest version). The old
// first-match ladder launched a stale 1.10.0 from a leftover install dir
// (or a path frozen into launcher-config at install time) even though the
// auto-updated current version sat one candidate further down - the user
// rebooted into the old app + an update prompt every time (2026-08-26).
function findPotacatPath() {
  const candidates = [];
  if (config.potacatPath && config.potacatPath !== 'auto') {
    if (fs.existsSync(config.potacatPath)) candidates.push(config.potacatPath);
    else console.warn(`[Launcher] Configured path not found: ${config.potacatPath}`);
  }

  if (IS_WIN) {
    try {
      const out = execSync('reg query "HKCU\\Software\\Classes\\potacat\\shell\\open\\command" /ve', {
        encoding: 'utf8', timeout: 5000, windowsHide: true,
      });
      const match = out.match(/"([^"]+POTACAT\.exe)"/i);
      if (match && fs.existsSync(match[1])) candidates.push(match[1]);
    } catch {}
    candidates.push(path.join(process.env.LOCALAPPDATA || '', 'Programs', 'POTACAT', 'POTACAT.exe'));
    candidates.push(path.join(process.env.PROGRAMFILES || '', 'POTACAT', 'POTACAT.exe'));
  } else if (IS_MAC) {
    // The copy that was just running comes back, wherever it is installed.
    const last = macLastRun();
    if (last && fs.existsSync(last.exePath)) return (_macExe = last.exePath);
    candidates.push('/Applications/POTACAT.app/Contents/MacOS/POTACAT');
    candidates.push(path.join(os.homedir(), 'Applications', 'POTACAT.app', 'Contents', 'MacOS', 'POTACAT'));
  } else {
    // deb/rpm install lowercase names; keep the old guesses too.
    candidates.push('/usr/bin/potacat');
    candidates.push('/opt/POTACAT/potacat');
    candidates.push('/usr/bin/POTACAT');
    candidates.push(path.join(os.homedir(), 'POTACAT.AppImage'));
    if (process.env.APPIMAGE) candidates.push(process.env.APPIMAGE);
  }

  let best = null, bestM = -1;
  const seen = new Set();
  for (const p of candidates) {
    if (!p || seen.has(p)) continue;
    seen.add(p);
    try {
      const m = fs.statSync(p).mtimeMs;
      if (m > bestM) { best = p; bestM = m; }
    } catch { /* candidate absent */ }
  }
  if (best && candidates[0] && best !== candidates[0] && fs.existsSync(candidates[0])) {
    console.warn(`[Launcher] ${candidates[0]} is older than ${best} - launching the newest install (uninstall the old copy or update launcher-config.json to silence this).`);
  }
  if (IS_MAC) _macExe = best;
  return best;
}

// --- Start / Stop / Restart ---
// How long a started POTACAT must stay up before Start reports success.
const START_CONFIRM_MS = 4000;

/** The environment for the app: never ours as Electron-as-Node. */
function appEnv(env) {
  const out = { ...env };
  // A launcher run as Electron-as-Node has ELECTRON_RUN_AS_NODE=1; inherited,
  // it made POTACAT.exe start as bare Node and exit at once while Start said
  // "started" — "cursor briefly shows loading ... it does not launch"
  // (KB2UXB 2026-06-25, officiallor #84).
  delete out.ELECTRON_RUN_AS_NODE;
  delete out.ELECTRON_NO_ATTACH_CONSOLE;
  return out;
}

// --- macOS: open the app, do not run its program (#1434) ---
// macOS decides microphone access by the process it holds responsible, and a
// child program usually counts as its parent's. A POTACAT this launcher ran
// directly came back with the microphone refused and no radio audio on the
// phone; opened from Applications it was allowed. `open` hands the start to
// macOS, the way Applications does.

/** Pure: '/Applications/POTACAT.app' from the program inside it, or null. */
function macBundleOf(exePath) {
  const m = /^(\/.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(String(exePath || ''));
  return m ? m[1] : null;
}

/**
 * Pure: the copy that is running and the options it was started with, from its
 * ps command line. Only --options are kept: a potacat:// link was for that one
 * start. ps does not show where a value with a space ends, so such an option is
 * left out rather than handed back cut short. A download macOS runs from a
 * temporary folder has no lasting path.
 */
function macRunningCopy(args, knownExe) {
  const cmd = String(args || '').trim();
  const known = knownExe && (cmd === knownExe || cmd.startsWith(knownExe + ' ')) ? knownExe : null;
  const exePath = known || (/^(?:\/[^\s/]+)*\/MacOS\/POTACAT(?=\s|$)/.exec(cmd) || [])[0];
  if (!exePath || /\/AppTranslocation\//.test(exePath)) return null;
  const options = [];
  for (const a of cmd.slice(exePath.length).split(/\s+/).filter(Boolean)) {
    if (/^--[a-z]/i.test(a)) options.push(a);
    else if (!/^potacat:/i.test(a) && options.length && options[options.length - 1].includes('=')) options.pop();
  }
  return { exePath, options };
}

/** Pure: the arguments for `open`. -n because a launcher that runs as POTACAT --launcher is the same app to macOS. */
function macOpenArgs(bundle, options) {
  return ['-n', bundle, ...(options && options.length ? ['--args', ...options] : [])];
}

// What Stop or Restart just closed, so it comes back the same. Kept a short
// while only: by then someone at the Mac may have run POTACAT another way.
let _macLastRun = null;
const MAC_LAST_RUN_MS = 10 * 60 * 1000;
let _macExe = null;       // the installed program, for a path with a space in it
function noteMacRunning(pid) {
  if (!IS_MAC) return;
  _macLastRun = null;
  try {
    const run = macRunningCopy(execSync(`ps -ww -o args= -p ${pid}`, { encoding: 'utf8', timeout: 5000 }), _macExe);
    if (run) _macLastRun = { ...run, at: Date.now() };
  } catch { /* the installed copy is started */ }
}
function macLastRun() {
  return _macLastRun && Date.now() - _macLastRun.at < MAC_LAST_RUN_MS ? _macLastRun : null;
}

/**
 * Open the app and say whether it is really running. The app is not our child
 * here, so its process is looked for instead of waited on. ECHOCAT gives a
 * start 8 seconds, so a good one answers in about START_CONFIRM_MS.
 * @param {{bundle: string, options: string[], env: object, run: Function, findPid: Function, sleep: Function, now: Function}} o
 *   run(args, env) resolves to '' or the error `open` gave
 */
async function openMacApp(o) {
  const began = o.now();
  const failed = await o.run(macOpenArgs(o.bundle, o.options), o.env);
  // An `open` that was only slow has still opened it.
  if (failed && !o.findPid()) return { ok: false, openFailed: true, error: `macOS could not open ${o.bundle}: ${failed}` };
  let pid = null, seenAt = 0;
  for (;;) {
    const p = o.findPid();
    const t = o.now();
    if (p && !pid) { pid = p; seenAt = t; }
    if (!p && pid) return { ok: false, error: 'POTACAT started and exited immediately.' };
    if (!p && t - began >= MAC_APPEAR_MS) return { ok: false, error: `macOS was asked to open ${o.bundle}, but POTACAT did not start.` };
    if (p && t - began >= START_CONFIRM_MS && t - seenAt >= MAC_STAY_MS) return { ok: true, pid };
    await o.sleep(300);
  }
}
const MAC_APPEAR_MS = 6000;
const MAC_STAY_MS = 1500;

function runOpen(args, env) {
  return new Promise((resolve) => {
    execFile('/usr/bin/open', args, { env, timeout: 5000 }, (err, _out, stderr) => {
      resolve(err ? (String(stderr || '').trim().split('\n')[0] || err.message) : '');
    });
  });
}

async function startMacApp(bundle) {
  const options = (macLastRun() || {}).options || [];
  const r = await openMacApp({
    bundle, options, env: appEnv(process.env), run: runOpen, findPid: getPid,
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)), now: Date.now,
  });
  if (r.ok) { startedAt = Date.now(); console.log(`[Launcher] Opened POTACAT (PID ${r.pid}) from ${bundle}${options.length ? ' with ' + options.join(' ') : ''}`); }
  else console.error(`[Launcher] ${r.error}`);
  return { ...r, options };
}

let _macStarting = null;  // on a Mac two requests at once open one POTACAT
async function startPotacat() {
  if (!IS_MAC) return startOnce();
  if (!_macStarting) _macStarting = startOnce().then((r) => { if (!r.already) _macLastRun = null; return r; }).finally(() => { _macStarting = null; });
  return _macStarting;
}

async function startOnce() {
  const exePath = findPotacatPath();
  if (!exePath) return { ok: false, error: 'POTACAT executable not found. Set potacatPath in launcher-config.json.' };
  _pidCache = null;
  if (isRunning()) return { ok: true, already: true, pid: getPid() };
  const bundle = IS_MAC ? macBundleOf(exePath) : null;
  let args = [];
  if (bundle) {
    const { openFailed, options, ...result } = await startMacApp(bundle);
    if (!openFailed) return result;
    // Better a POTACAT that may lack the microphone than none at all.
    console.warn('[Launcher] Running the program directly instead; macOS may refuse it the microphone');
    args = options;
  }

  let child;
  try {
    child = spawn(exePath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      env: appEnv(process.env),
    });
  } catch (err) {
    console.error(`[Launcher] Failed to start: ${err.message}`);
    return { ok: false, error: err.message };
  }
  // Report success only if it is still running a few seconds later — a
  // process that exits at once is a failed start, not a started app.
  const exited = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), START_CONFIRM_MS);
    child.once('exit', (code, signal) => { clearTimeout(t); resolve({ code, signal }); });
    child.once('error', (err) => { clearTimeout(t); resolve({ code: null, signal: null, error: err.message }); });
  });
  child.unref();
  if (exited && bundle && isRunning()) return { ok: true, pid: getPid() }; // `open` was only late
  if (exited) {
    const why = exited.error || `exit code ${exited.code}${exited.signal ? ', ' + exited.signal : ''}`;
    console.error(`[Launcher] POTACAT exited right after starting (${why}) from ${exePath}`);
    return { ok: false, error: `POTACAT started and exited immediately (${why}).` };
  }
  startedAt = Date.now();
  _pidCache = null;
  console.log(`[Launcher] Started POTACAT (PID ${child.pid}) from ${exePath}`);
  return { ok: true, pid: child.pid };
}

// Longer than the app's own 5 s before-quit watchdog, so a quit that is
// cleaning up is never cut short.
const GRACEFUL_STOP_MS = 6500;

async function stopPotacat() {
  _pidCache = null;
  const pids = getOtherPids();
  if (pids.length === 0) return { ok: true, already: true };
  noteMacRunning(pids[0]);
  // Electron is multi-process: renderers/GPU are ALSO POTACAT.exe. Killing a
  // child just makes the main process respawn it ("Stop restarts the service",
  // #71) — so kill each PID's TREE, tolerate per-PID failures (children die
  // when their parent's tree goes; a second taskkill on them reports 128),
  // and only report an error if something is genuinely still alive after.
  // Ask first: a plain taskkill (no /F) closes the app's window, and closing
  // the main window quits POTACAT through its normal path — settings and
  // window positions saved, the radio released. Only what is still alive
  // after GRACEFUL_STOP_MS is killed outright.
  // Windows: never `taskkill /T` while the table can be read; that walks into
  // this launcher when POTACAT started it (#819). The plan covers the same
  // processes /T would, minus us and our own children.
  let table = null, plan = null;
  if (IS_WIN) {
    try {
      table = readWindowsProcessTable();
      plan = treeKillPlan(table, pids, MY_PID);
      if (plan.launcherInTree) console.log('[Launcher] This launcher runs inside POTACAT\'s process tree; stopping the app around it');
    } catch (err) {
      console.warn(`[Launcher] Could not read the process table (${err.message}); falling back to taskkill /T`);
      table = null; plan = null;
    }
  }
  if (IS_WIN) {
    let mains = [];
    try { mains = getWindowsAppMainPids(); } catch {}
    if (plan) {
      if (mains.length) taskkillEach(plan.kill, false);
    } else {
      for (const pid of mains) {
        try { execSync(`taskkill /PID ${pid} /T`, { timeout: 10000, windowsHide: true }); } catch {}
      }
    }
    if (mains.length) {
      const until = Date.now() + GRACEFUL_STOP_MS;
      let left = pids;
      while (left.length && Date.now() < until) {
        await new Promise(r => setTimeout(r, 300));
        _pidCache = null;
        left = getOtherPids();
      }
      if (!left.length) {
        startedAt = null;
        console.log('[Launcher] Stopped POTACAT (closed; PIDs:', pids.join(', ') + ')');
        return { ok: true };
      }
    }
    _pidCache = null;
  }
  const errors = [];
  let forced = null;
  if (IS_WIN && plan) {
    try {
      const now = readWindowsProcessTable();
      // Roots: what still looks like the app, plus everything the first plan
      // found that is still the same process. A helper whose POTACAT already
      // exited has a dead parent, so only the earlier snapshot still knows it
      // was POTACAT's (it would hold its COM port or TCP port otherwise).
      const roots = [...new Set([...getOtherPids(), ...stillAlive(plan.kill, table, now)])];
      forced = treeKillPlan(now, roots, MY_PID);
    } catch (err) {
      console.warn(`[Launcher] Could not re-read the process table (${err.message}); falling back to taskkill /T`);
    }
  }
  if (forced) {
    const e = taskkillEach(forced.kill, true);
    if (e) errors.push(e);
  } else {
    for (const pid of (IS_WIN ? getOtherPids() : pids)) {
      try {
        if (IS_WIN) {
          execSync(`taskkill /PID ${pid} /T /F`, { timeout: 10000, windowsHide: true });
        } else {
          execSync(`kill ${pid}`, { timeout: 10000 });
        }
      } catch (err) { errors.push(`${pid}: ${err.message.split('\n')[0]}`); }
    }
  }
  // taskkill /F returns when the kill is DISPATCHED, not when the process
  // has exited — an immediate tasklist still shows the PIDs mid-death, so
  // the old instant survivor check reported "still running" (HTTP 500) on a
  // Stop that in fact worked (#80). Poll until they're gone, up to 5s.
  let survivors = getOtherPids();
  const deadline = Date.now() + 5000;
  while (survivors.length && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 300));
    _pidCache = null;
    survivors = getOtherPids();
  }
  if (survivors.length === 0) {
    startedAt = null;
    console.log('[Launcher] Stopped POTACAT (PIDs:', pids.join(', ') + ')');
    return { ok: true };
  }
  return { ok: false, error: `still running after 5s: ${survivors.join(', ')} (${errors.join('; ') || 'kill reported success'})` };
}

const SLOW_CLOSE_MS = 20000;
async function restartPotacat() {
  const stopped = await stopPotacat();
  // Closing can take longer than Stop waits (a radio still transmitting is
  // released first). Starting now would only find the old copy, which then
  // closes and leaves nothing running.
  if (!stopped.ok && !IS_WIN) {
    const until = Date.now() + SLOW_CLOSE_MS;
    while (isRunning() && Date.now() < until) await new Promise(r => setTimeout(r, 500));
    if (isRunning()) return stopped;
  }
  // The phone waits 8 seconds in all, and on a Mac a program that is gone has let go of the radio.
  await new Promise(r => setTimeout(r, IS_MAC ? 500 : 3000));
  return startPotacat();
}

// --- Rate limiting ---
// TWO buckets per IP (#70 round 2, officiallor): the page's own 5s status
// poll eats 12 req/min, so a single shared 20/min budget meant a few button
// clicks starved the POLL — the board then froze on stale data with "rate
// limited" toasts until the window reset. The AUTHED status poll now has its
// own generous bucket; the strict bucket still covers everything that
// matters for abuse (auth attempts, actions, page loads — and UNAUTHED
// /status probes, so passphrase brute-force is exactly as limited as before).
const rateLimitMap = new Map();

function checkRateLimit(ip, bucket, max) {
  const key = (bucket || 'action') + ':' + ip;
  const now = Date.now();
  let hits = rateLimitMap.get(key) || [];
  hits = hits.filter(t => now - t < RATE_LIMIT_WINDOW);
  if (hits.length >= (max || RATE_LIMIT_MAX)) return false;
  hits.push(now);
  rateLimitMap.set(key, hits);
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, hits] of rateLimitMap) {
    const filtered = hits.filter(t => now - t < RATE_LIMIT_WINDOW);
    if (filtered.length === 0) rateLimitMap.delete(ip);
    else rateLimitMap.set(ip, filtered);
  }
}, 300000).unref();

// --- Who is asking ---
// Through the Cloud Tunnel every request arrives from 127.0.0.1 (cloudflared),
// so the socket address says nothing. Cloudflare stamps cf-connecting-ip on
// every proxied request, and the tunnel's hostname is <call>.potacat.com;
// either one marks a request as coming from the internet.
function isTunnelRequest(headers) {
  if (headers['cf-connecting-ip'] || headers['cf-ray']) return true;
  const host = String(headers.host || '').toLowerCase().replace(/:\d+$/, '');
  return host === 'potacat.com' || host.endsWith('.potacat.com');
}

/** The rate-limit key: the caller's real address. */
function clientKey(req, tunnel) {
  if (tunnel) return 'cf:' + String(req.headers['cf-connecting-ip'] || 'unknown').trim();
  return req.socket.remoteAddress || '';
}

/** /launcher/status → /status. The cloud routes <call>.potacat.com/launcher/*
 *  here and cloudflared does not rewrite paths. */
function routeOf(pathname) {
  if (pathname === '/launcher' || pathname === '/launcher/') return '/';
  if (pathname.startsWith('/launcher/')) return pathname.slice('/launcher'.length);
  return pathname;
}

/** Every ECHOCAT paired device, from the global settings file and every
 *  operator profile (main.js loadAllProfilePairedDevices reads the same set:
 *  a device paired under another operator is still the station's). */
function readPairedDevices(configDir) {
  const out = [];
  const seen = new Set();
  // A device revoked in POTACAT is refused even if a settings file still has it (lib/revoked-pairings.js).
  const revoked = new Set();
  for (const ext of ['', '.bak']) {
    try { for (const id of JSON.parse(fs.readFileSync(path.join(configDir, 'profiles', '_revoked-pairings.json' + ext), 'utf8')).ids) revoked.add(id); } catch { /* none */ }
  }
  const take = (file) => {
    let s;
    try { s = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; }
    for (const d of (Array.isArray(s && s.pairedDevices) ? s.pairedDevices : [])) {
      if (!d || typeof d.token !== 'string' || !d.token || seen.has(d.token) || revoked.has(d.id)) continue;
      seen.add(d.token);
      out.push(d);
    }
  };
  take(path.join(configDir, 'settings.json'));
  let profiles = [];
  try { profiles = fs.readdirSync(path.join(configDir, 'profiles')); } catch {}
  for (const p of profiles) take(path.join(configDir, 'profiles', p, 'settings.json'));
  return out;
}

/** Constant-time comparison of two secrets of any length. */
function sameSecret(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** A live paired device with this token (expiry honoured as ECHOCAT does). */
function deviceForToken(token, devices, now) {
  if (!token) return null;
  let found = null;
  for (const d of devices) { if (sameSecret(token, d.token)) found = d; }
  if (!found) return null;
  if (found.expiresAt != null && Number(found.expiresAt) <= now) return null;
  return found;
}

/**
 * Pure: may this request act? 'device' (a paired ECHOCAT device, from
 * anywhere), 'callsign' (the passphrase, LAN/tailnet only) or null.
 */
function authorize({ bearer, query, tunnel, devices, passphrase, now }) {
  if (bearer && deviceForToken(bearer, devices, now)) return 'device';
  if (tunnel || !passphrase) return null;
  const pass = String(passphrase).toUpperCase();
  if (bearer && String(bearer).toUpperCase() === pass) return 'callsign';
  if (query && String(query).toUpperCase() === pass) return 'callsign';
  return null;
}

function checkAuth(req, tunnel) {
  const authHeader = req.headers['authorization'] || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  let query = '';
  try { query = new URL(req.url, 'http://launcher.local').searchParams.get('p') || ''; } catch {}
  return authorize({ bearer, query, tunnel, devices: readPairedDevices(CONFIG_DIR), passphrase: getPassphrase(), now: Date.now() });
}

// --- The Cloud Tunnel replica ---
// POTACAT writes { cloud: { tunnelToken, cloudHost, cloudflaredPath } } into
// launcher-config.json when the tunnel is provisioned and "Restart from
// anywhere" is on, and removes it otherwise. The launcher runs one more
// cloudflared connector on that tunnel; Cloudflare balances requests across
// connectors and the ingress rules belong to the tunnel, so with POTACAT up
// nothing changes and with POTACAT down /launcher/* still reaches us.
const REPLICA_BACKOFF_MS = [2000, 5000, 15000, 30000, 60000];
class CloudReplica {
  constructor(opts = {}) {
    this._spawn = opts.spawn || spawn;
    this._log = opts.log || ((m) => console.log(m));
    this._backoff = opts.backoffMs || REPLICA_BACKOFF_MS;
    this._want = null;        // { tunnelToken, cloudflaredPath } or null
    this._child = null;
    this._tries = 0;
    this._timer = null;
    this.state = 'replica-off';
    this.lastError = '';
  }
  /** Apply a config's cloud block (null = off). Restarts only on a change. */
  apply(cloud) {
    const next = cloud && cloud.tunnelToken && cloud.enabled !== false
      ? { tunnelToken: String(cloud.tunnelToken), cloudflaredPath: cloud.cloudflaredPath || 'cloudflared' }
      : null;
    if (!next) {
      // Off: no tunnel token, or turned off in POTACAT's Settings.
      const was = !!this._want;
      this._want = null;
      this._stopChild();
      this.state = cloud && cloud.enabled === false ? 'disabled' : 'replica-off';
      if (was) this._log('[Launcher] Cloud Tunnel replica off');
      return;
    }
    const w = this._want;
    if (w && w.tunnelToken === next.tunnelToken && w.cloudflaredPath === next.cloudflaredPath) return;
    this._want = next;
    this._tries = 0;
    this._stopChild();
    this._start();
  }
  _start() {
    if (!this._want || this._child) return;
    const { tunnelToken, cloudflaredPath } = this._want;
    this.state = 'replica-starting';
    let child;
    try {
      // The token travels in the environment, never on the command line
      // (a process list would show it). cloudflared reads TUNNEL_TOKEN.
      child = this._spawn(cloudflaredPath, ['tunnel', '--no-autoupdate', 'run', '--protocol', 'http2'], {
        stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
        env: { ...process.env, TUNNEL_TOKEN: tunnelToken },
      });
    } catch (err) {
      return this._failed(err && err.code === 'ENOENT' ? 'no-cloudflared' : 'spawn', err && err.message);
    }
    this._child = child;
    this._log(`[Launcher] Cloud Tunnel replica starting (${path.basename(cloudflaredPath)})`);
    if (child.stderr) {
      child.stderr.on('data', (buf) => {
        const s = String(buf);
        if (/Registered tunnel connection|Connection [0-9a-f-]+ registered/i.test(s) && this._child === child) {
          if (this.state !== 'replica-up') this._log('[Launcher] Cloud Tunnel replica up: restart from anywhere works');
          this.state = 'replica-up';
          this._tries = 0;
        }
      });
    }
    child.on('error', (err) => {
      if (this._child !== child) return;
      this._child = null;
      this._failed(err && err.code === 'ENOENT' ? 'no-cloudflared' : 'spawn', err && err.message);
    });
    child.on('exit', (code) => {
      if (this._child !== child) return;
      this._child = null;
      this._failed('exit', `cloudflared exited (${code})`);
    });
  }
  _failed(kind, msg) {
    this.lastError = msg || kind;
    this.state = kind === 'no-cloudflared' ? 'no-cloudflared' : 'replica-starting';
    if (!this._want) { this.state = 'replica-off'; return; }
    const wait = this._backoff[Math.min(this._tries, this._backoff.length - 1)];
    this._tries++;
    if (this._tries === 1 || this._tries % 5 === 0) this._log(`[Launcher] Cloud Tunnel replica: ${this.lastError}; retrying in ${Math.round(wait / 1000)} s`);
    clearTimeout(this._timer);
    this._timer = setTimeout(() => { this._timer = null; this._start(); }, wait);
    if (this._timer.unref) this._timer.unref();
  }
  _stopChild() {
    clearTimeout(this._timer); this._timer = null;
    const c = this._child; this._child = null;
    if (c) { try { c.kill(); } catch {} }
  }
  stop() { this._want = null; this._stopChild(); this.state = 'replica-off'; }
}
const cloudReplica = new CloudReplica();

// --- Local IPs ---
function getLocalIPs() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const addrs of Object.values(interfaces)) {
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal) {
        ips.push(addr.address);
      }
    }
  }
  return ips;
}

// --- TLS cert (same pure-Node approach as ECHOCAT) ---
function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  if (len < 0x100) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}
function derSeq(bufs) { const b = Buffer.concat(bufs); return Buffer.concat([Buffer.from([0x30]), derLen(b.length), b]); }
function derSet(bufs) { const b = Buffer.concat(bufs); return Buffer.concat([Buffer.from([0x31]), derLen(b.length), b]); }
function derOid(h) { const b = Buffer.from(h, 'hex'); return Buffer.concat([Buffer.from([0x06, b.length]), b]); }
function derUtf8(s) { const b = Buffer.from(s, 'utf8'); return Buffer.concat([Buffer.from([0x0c]), derLen(b.length), b]); }
function derBitString(b) { return Buffer.concat([Buffer.from([0x03]), derLen(b.length + 1), Buffer.from([0x00]), b]); }
// Minimal DER: drop leading zero bytes, then one 0x00 if the high bit is set.
// A random serial starting 0x00 0x00-0x7f (about 1 in 512) made a certificate
// OpenSSL rejects ("illegal padding"); same fix as lib/remote-server.js (#260).
function derInt(b) {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0x00) i++;
  b = b.subarray(i);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0x00]), b]);
  return Buffer.concat([Buffer.from([0x02]), derLen(b.length), b]);
}
function derExplicit(tag, c) { return Buffer.concat([Buffer.from([0xa0 | tag]), derLen(c.length), c]); }
function derOctetString(b) { return Buffer.concat([Buffer.from([0x04]), derLen(b.length), b]); }
function derGeneralizedTime(d) { const s = d.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z'; const b = Buffer.from(s, 'ascii'); return Buffer.concat([Buffer.from([0x18]), derLen(b.length), b]); }

// Prefer the Tailscale-issued Let's Encrypt cert that ECHOCAT already
// serves on :7300. iOS trusts it natively (no pinning), so the phone can
// reach the launcher over HTTPS — which it must, since App Transport
// Security blocks the plaintext-HTTP launcher and iOS rejects our own
// self-signed cert. Same files, same CONFIG_DIR as ECHOCAT writes them.
// Cert covers the Tailscale MagicDNS hostname, so the phone must address
// the launcher as https://<that-hostname>:7301. K3SBP 2026-05-28.
function loadTailscaleCert() {
  try {
    const certPath = path.join(CONFIG_DIR, 'tailscale-cert.pem');
    const keyPath = path.join(CONFIG_DIR, 'tailscale-cert.key');
    if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
      const cert = fs.readFileSync(certPath, 'utf8');
      const key = fs.readFileSync(keyPath, 'utf8');
      if (cert.includes('BEGIN CERTIFICATE') && /PRIVATE KEY/.test(key)) {
        return { cert, key };
      }
    }
  } catch {}
  return null;
}

function generateTlsCert() {
  const certPath = path.join(CONFIG_DIR, 'launcher-cert.pem');
  const keyPath = path.join(CONFIG_DIR, 'launcher-key.pem');

  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    try {
      const stat = fs.statSync(certPath);
      if (Date.now() - stat.mtimeMs < 365 * 24 * 60 * 60 * 1000) {
        const cert = fs.readFileSync(certPath, 'utf8');
        // A certificate saved by a version with the DER serial bug may not
        // parse; it would have been reused for a year. Regenerate it instead.
        new crypto.X509Certificate(cert);
        return { cert, key: fs.readFileSync(keyPath, 'utf8') };
      }
    } catch {}
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const sha256WithRsa = derSeq([derOid('2a864886f70d01010b'), Buffer.from([0x05, 0x00])]);
  const cn = derSeq([derOid('550403'), derUtf8('POTACAT Launcher')]);
  const org = derSeq([derOid('55040a'), derUtf8('POTACAT')]);
  const issuer = derSeq([derSet([cn]), derSet([org])]);
  const notBefore = new Date();
  const notAfter = new Date(notBefore.getTime() + 365 * 24 * 60 * 60 * 1000);
  const validity = derSeq([derGeneralizedTime(notBefore), derGeneralizedTime(notAfter)]);

  const ipAddresses = ['127.0.0.1', ...getLocalIPs()];
  const sanEntries = ipAddresses.map(ip => {
    const parts = ip.split('.').map(Number);
    return Buffer.concat([Buffer.from([0x87, 4]), Buffer.from(parts)]);
  });
  const sanExt = derSeq([derOid('551d11'), derOctetString(derSeq(sanEntries))]);
  const basicConstraints = derSeq([derOid('551d13'), Buffer.from([0x01, 0x01, 0xff]), derOctetString(derSeq([]))]);
  const keyUsage = derSeq([derOid('551d0f'), Buffer.from([0x01, 0x01, 0xff]), derOctetString(Buffer.concat([Buffer.from([0x03, 0x02, 0x05, 0x80])]))]);
  const extKeyUsage = derSeq([derOid('551d25'), derOctetString(derSeq([derOid('2b06010505070301')]))]);
  const extensions = derExplicit(3, derSeq([basicConstraints, keyUsage, extKeyUsage, sanExt]));

  const version = derExplicit(0, derInt(Buffer.from([0x02])));
  const tbsCert = derSeq([version, derInt(crypto.randomBytes(8)), sha256WithRsa, issuer, validity, issuer, publicKey, extensions]);
  const signer = crypto.createSign('SHA256');
  signer.update(tbsCert);
  const cert = derSeq([tbsCert, sha256WithRsa, derBitString(signer.sign(privateKey))]);
  const certPem = '-----BEGIN CERTIFICATE-----\n' + cert.toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END CERTIFICATE-----\n';

  fs.writeFileSync(certPath, certPem);
  fs.writeFileSync(keyPath, privateKey);
  console.log(`[Launcher] Generated TLS cert (SAN: ${ipAddresses.join(', ')})`);
  return { cert: certPem, key: privateKey };
}

// --- One port, both protocols ---
// The Cloud Tunnel reaches the launcher over plain HTTP on 7301 (cloudflared
// cannot know which a station runs), while a launcher that found the
// Tailscale certificate serves HTTPS there for iOS. A TLS connection opens
// with a handshake record (first byte 0x16); anything else is HTTP. So the
// port answers both, and neither path depends on how the other is set up.
function createDualServer(tls, handler) {
  const httpsServer = https.createServer(tls, handler);
  const httpServer = http.createServer(handler);
  const server = net.createServer((socket) => {
    socket.once('data', (buf) => {
      socket.pause();
      socket.unshift(buf);
      (buf[0] === 0x16 ? httpsServer : httpServer).emit('connection', socket);
      process.nextTick(() => socket.resume());
    });
    socket.on('error', () => {});
  });
  server.on('close', () => { httpsServer.close(); httpServer.close(); });
  return server;
}

// --- Format uptime ---
function formatUptime(ms) {
  if (ms < 60000) return Math.floor(ms / 1000) + 's';
  if (ms < 3600000) return Math.floor(ms / 60000) + 'm';
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

// --- Status page HTML ---
function statusPageHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>POTACAT Launcher</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, system-ui, sans-serif; background: #1a1a2e; color: #e0e0e0; min-height: 100vh; display: flex; flex-direction: column; align-items: center; padding: 24px 16px; }
  h1 { font-size: 20px; color: #4ecca3; margin-bottom: 20px; letter-spacing: 1px; }
  .card { background: #16213e; border-radius: 8px; padding: 20px; width: 100%; max-width: 360px; margin-bottom: 16px; }
  .status-row { display: flex; justify-content: space-between; align-items: center; padding: 8px 0; font-size: 14px; }
  .status-row + .status-row { border-top: 1px solid #1a1a2e; }
  .label { color: #999; }
  .badge { padding: 3px 10px; border-radius: 12px; font-size: 12px; font-weight: 600; }
  .badge.running { background: #2a6e4e; color: #4ecca3; }
  .badge.stopped { background: #5a2030; color: #e94560; }
  .badge.listening { background: #2a6e4e; color: #4ecca3; }
  .badge.closed { background: #444; color: #999; }
  .buttons { display: flex; gap: 8px; width: 100%; max-width: 360px; }
  .btn { flex: 1; padding: 12px; border: none; border-radius: 6px; font-size: 14px; font-weight: 600; cursor: pointer; transition: opacity 0.15s; }
  .btn:hover { opacity: 0.85; }
  .btn:disabled { opacity: 0.4; cursor: not-allowed; }
  .btn-start { background: #4ecca3; color: #1a1a2e; }
  .btn-restart { background: #f0a500; color: #1a1a2e; }
  .btn-stop { background: #e94560; color: #fff; }
  .toast { position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%); background: #16213e; border: 1px solid #4ecca3; color: #4ecca3; padding: 8px 20px; border-radius: 6px; font-size: 13px; opacity: 0; transition: opacity 0.3s; pointer-events: none; }
  .toast.show { opacity: 1; }
  #login { text-align: center; }
  #login input { background: #1a1a2e; border: 1px solid #333; color: #e0e0e0; padding: 10px; border-radius: 6px; width: 100%; max-width: 280px; font-size: 16px; margin: 12px 0; text-align: center; text-transform: uppercase; letter-spacing: 1px; }
  #login button { background: #4ecca3; color: #1a1a2e; border: none; padding: 10px 28px; border-radius: 6px; font-size: 14px; font-weight: 600; cursor: pointer; }
  .note { color: #666; font-size: 11px; margin-top: 16px; text-align: center; max-width: 360px; }
</style>
</head>
<body>
<h1>POTACAT LAUNCHER</h1>

<div id="login" class="card">
  <p style="color:#999;margin-bottom:8px;">Enter your callsign</p>
  <input type="text" id="pass-input" placeholder="W1AW" autocomplete="new-password" autocapitalize="characters" spellcheck="false">
  <br><button onclick="doLogin()">Connect</button>
  <p id="login-err" style="color:#e94560;font-size:12px;margin-top:8px;display:none;"></p>
</div>

<div id="app" style="display:none;width:100%;max-width:360px;">
  <div class="card">
    <div class="status-row">
      <span class="label">POTACAT</span>
      <span id="s-app" class="badge stopped">--</span>
    </div>
    <div class="status-row">
      <span class="label">ECHOCAT</span>
      <span id="s-echo" class="badge closed">--</span>
    </div>
    <div class="status-row">
      <span class="label">PID</span>
      <span id="s-pid">--</span>
    </div>
    <div class="status-row">
      <span class="label">Uptime</span>
      <span id="s-uptime">--</span>
    </div>
  </div>
  <div class="buttons">
    <button class="btn btn-start" id="b-start" onclick="doAction('start')">Start</button>
    <button class="btn btn-restart" id="b-restart" onclick="doAction('restart')">Restart</button>
    <button class="btn btn-stop" id="b-stop" onclick="doAction('stop')">Stop</button>
  </div>
</div>

<div id="toast" class="toast"></div>
<p class="note">POTACAT Remote Launcher</p>

<script>
let passphrase = localStorage.getItem('launcher-pass') || '';

if (passphrase) { tryLogin(passphrase, true); }

function doLogin() {
  const val = document.getElementById('pass-input').value.trim().toUpperCase();
  if (!val) return;
  tryLogin(val, false);
}

document.getElementById('pass-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') doLogin();
});

async function tryLogin(pass, silent) {
  try {
    const r = await fetch('/status', { headers: { 'Authorization': 'Bearer ' + pass } });
    if (r.status === 401) {
      localStorage.removeItem('launcher-pass');
      if (!silent) {
        const err = document.getElementById('login-err');
        err.textContent = 'Wrong callsign';
        err.style.display = '';
      }
      document.getElementById('login').style.display = '';
      return;
    }
    passphrase = pass;
    localStorage.setItem('launcher-pass', pass);
    showApp();
  } catch {
    if (!silent) {
      const err = document.getElementById('login-err');
      err.textContent = 'Connection failed';
      err.style.display = '';
    }
  }
}

function showApp() {
  document.getElementById('login').style.display = 'none';
  document.getElementById('app').style.display = '';
  refresh();
  setInterval(refresh, 5000);
}

async function apiFetch(path, method) {
  try {
    const r = await fetch(path, { method: method || 'GET', headers: { 'Authorization': 'Bearer ' + passphrase } });
    if (r.status === 401) { localStorage.removeItem('launcher-pass'); location.reload(); return null; }
    return await r.json();
  } catch { return null; }
}

async function refresh() {
  const d = await apiFetch('/status');
  if (!d) return;
  // A 429 body parses as JSON too — without this it rendered "STOPPED" while
  // the service was fine (#70). Rate-limited = keep showing the LAST truth.
  if (d.error) { toast('Rate limited — status paused, retrying'); return; }
  const sApp = document.getElementById('s-app');
  sApp.textContent = d.running ? 'RUNNING' : 'STOPPED';
  sApp.className = 'badge ' + (d.running ? 'running' : 'stopped');
  const sEcho = document.getElementById('s-echo');
  sEcho.textContent = d.echocat ? 'LISTENING' : 'CLOSED';
  sEcho.className = 'badge ' + (d.echocat ? 'listening' : 'closed');
  document.getElementById('s-pid').textContent = d.pid || '--';
  document.getElementById('s-uptime').textContent = d.uptime || '--';
}

async function doAction(action) {
  const btns = document.querySelectorAll('.btn');
  btns.forEach(b => b.disabled = true);
  toast(action === 'start' ? 'Starting...' : action === 'restart' ? 'Restarting...' : 'Stopping...');
  const d = await apiFetch('/' + action, 'POST');
  if (d && d.ok) toast(action === 'stop' ? 'Stopped' : 'Started (PID ' + (d.pid || '?') + ')');
  else if (d && /rate limit/i.test(d.error || '')) toast('Rate limited — the action was NOT run. Wait a few seconds and click once.', true);
  else toast('Error: ' + (d ? d.error : 'no response'), true);
  setTimeout(async () => { await refresh(); btns.forEach(b => b.disabled = false); }, action === 'restart' ? 4000 : 2000);
}

function toast(msg, err) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.style.borderColor = err ? '#e94560' : '#4ecca3';
  el.style.color = err ? '#e94560' : '#4ecca3';
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 3000);
}
</script>
</body>
</html>`;
}

// --- HTTP handler ---
async function handleRequest(req, res) {
  const tunnel = isTunnelRequest(req.headers);
  const ip = clientKey(req, tunnel);
  let pathname;
  try { pathname = routeOf(new URL(req.url, 'http://launcher.local').pathname); } catch { pathname = '/'; }
  const isStatusGet = pathname === '/status' && req.method === 'GET';

  const rateLimited = () => {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Rate limit exceeded' }));
  };

  // Strict bucket for everything EXCEPT /status — the status poll's budget
  // is decided below, after auth, so an authed page can poll freely while
  // an unauthed prober burns the strict budget exactly as before.
  if (!isStatusGet && !checkRateLimit(ip, 'action', RATE_LIMIT_MAX)) {
    rateLimited();
    return;
  }

  // Through the tunnel nothing anonymous answers: no page (it is a LAN
  // convenience), and the same constant 401 for every API path below.
  if (tunnel && pathname === '/') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
    return;
  }

  // Status page — serves HTML, auth handled client-side
  if (pathname === '/' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(statusPageHtml());
    return;
  }

  // All API endpoints require auth
  const who = checkAuth(req, tunnel);
  if (!who) {
    // An unauthed /status attempt consumes the STRICT bucket — this is the
    // passphrase brute-force surface, and it stays as limited as it ever was.
    if (isStatusGet && !checkRateLimit(ip, 'action', RATE_LIMIT_MAX)) {
      rateLimited();
      return;
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  if (isStatusGet && !checkRateLimit(ip, 'status', STATUS_RATE_LIMIT_MAX)) {
    rateLimited();
    return;
  }

  if (pathname === '/status' && req.method === 'GET') {
    const running = isRunning();
    const pid = running ? getPid() : null;
    const echocat = await isEchocatListening();
    let uptime = null;
    if (running && startedAt) uptime = formatUptime(Date.now() - startedAt);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ running, pid, echocat, uptime, cloud: cloudReplica.state }));
    return;
  }

  if (req.method === 'POST' && ['/start', '/restart', '/stop'].includes(pathname)) {
    console.log(`[Launcher] ${pathname.slice(1)} requested by ${who === 'device' ? 'a paired device' : 'callsign'} via ${tunnel ? 'the Cloud Tunnel' : 'the local network'}`);
  }

  if (pathname === '/start' && req.method === 'POST') {
    const result = await startPotacat();
    res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  if (pathname === '/restart' && req.method === 'POST') {
    const result = await restartPotacat();
    res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  if (pathname === '/stop' && req.method === 'POST') {
    const result = await stopPotacat();
    res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
}

// --- Main ---
// The launcher runs when executed; required (tests), it only exports.
function main() {
  loadConfig();
  parseArgs();

  const passphrase = getPassphrase();
  if (!passphrase) {
    console.error('[Launcher] No callsign found in POTACAT settings.');
    console.error('[Launcher] Set your callsign in POTACAT Settings > General, or add "launcherPassphrase" to settings.json.');
    process.exit(1);
  }

  // The Cloud Tunnel replica follows the config POTACAT writes. Polled rather
  // than fs.watch: an atomic replace (write + rename) is missed by fs.watch on
  // some platforms, and a five-second delay is nothing here.
  cloudReplica.apply(config.cloud || null);
  fs.watchFile(CONFIG_PATH, { interval: 5000 }, () => {
    loadConfig();
    cloudReplica.apply(config.cloud || null);
  });

  let server;
  let _usingHttps = false;
  const _tsCert = loadTailscaleCert();
  if (_tsCert) {
    // Trusted Tailscale cert available — always prefer it. This is the only
    // HTTPS mode iOS can actually reach (self-signed is rejected, plaintext
    // HTTP is blocked by ATS).
    server = createDualServer({ cert: _tsCert.cert, key: _tsCert.key }, handleRequest);
    _usingHttps = true;
    console.log('[Launcher] Serving HTTPS with the Tailscale cert (iOS-trusted), and HTTP on the same port for the Cloud Tunnel');
  } else if (config.https) {
    const tls = generateTlsCert();
    if (tls) {
      server = createDualServer({ cert: tls.cert, key: tls.key }, handleRequest);
      _usingHttps = true;
      console.log('[Launcher] No Tailscale cert — serving HTTPS with a self-signed cert (browser-only; iOS will reject)');
    } else {
      console.warn('[Launcher] TLS cert generation failed, falling back to HTTP');
      server = http.createServer(handleRequest);
    }
  } else {
    console.log('[Launcher] No Tailscale cert and https=false — serving plaintext HTTP (LAN/browser only; iOS ATS will block)');
    server = http.createServer(handleRequest);
  }

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`[Launcher] Port ${config.port} already in use — another launcher is running. Exiting.`);
      process.exit(0); // exit cleanly, not a crash
    } else {
      console.error('[Launcher] Server error:', err.message);
      process.exit(1);
    }
  });

  server.listen(config.port, '0.0.0.0', () => {
    writePidFile(); // only the instance that won the port advertises itself
    const proto = _usingHttps ? 'https' : 'http';
    const ips = getLocalIPs();
    console.log(`[Launcher] POTACAT Remote Launcher running on port ${config.port}`);
    console.log(`[Launcher] Passphrase: your callsign (${passphrase})`);
    console.log(`[Launcher] Local:     ${proto}://127.0.0.1:${config.port}/`);
    for (const ip of ips) {
      const label = ip.startsWith('100.') ? ' (Tailscale)' : '';
      console.log(`[Launcher] Network:   ${proto}://${ip}:${config.port}/${label}`);
    }
    const exePath = findPotacatPath();
    console.log(`[Launcher] POTACAT:   ${exePath || 'NOT FOUND — set potacatPath in config'}`);
    console.log(`[Launcher] Running:   ${isRunning() ? 'YES' : 'NO'}`);
  });

  process.on('exit', () => { removePidFile(); cloudReplica.stop(); });
  process.on('SIGINT', () => { console.log('\n[Launcher] Shutting down'); server.close(); process.exit(0); });
  process.on('SIGTERM', () => { server.close(); process.exit(0); });
}

// Run directly (node launcher.js, the extracted copy) it starts at once;
// POTACAT.exe --launcher requires it and calls main(); tests only require it.
if (require.main === module) main();
module.exports = { main, macBundleOf, macRunningCopy, macOpenArgs, openMacApp, unixAppPidsFromPs, parseProcessTable, treeKillPlan, stillAlive, readWindowsProcessTable, taskkillEach, createDualServer, generateTlsCert, _derInt: derInt, isTunnelRequest, clientKey, routeOf, readPairedDevices, deviceForToken, authorize, sameSecret, CloudReplica, handleRequest };
