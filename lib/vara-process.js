// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// VARA HF / VARA FM — the operator's OWN copy of EA5HVK's closed-source
// modems: on Windows, under Wine on Linux or macOS, or on another PC (#287).
// Nothing of VARA ships with POTACAT, is downloaded by it, or is licensed
// through it (docs/vara-integration-plan.md; Casey 2026-10-22: open modems
// first, VARA only as something the operator already has). POTACAT starts it
// only on Windows for a copy on this PC; everywhere else it only connects.
//
// What POTACAT does with it: finds the program (or takes a path), probes its
// command port (VARA answers `VERSION` on its TCP command port, the same
// protocol Mercury speaks), starts it detached when a session needs it and it
// is not running — and never stops it: it is a window the operator is looking
// at — then points Pat's varahf / varafm transport at the port.
// ONE exception (#697, Casey 2026-11-21): a VARA POTACAT itself started for a
// session begun from ECHOCAT (phone or web) is closed when that session is
// over and the link is fully down — a window close first, then a kill of the
// exact process POTACAT spawned, never by name (shouldCloseVara,
// closeVaraWeOpened below). A VARA the operator started, one already running,
// and one opened for a desktop session are never stopped. PTT comes back
// through Pat and POTACAT's rigctld shim like every other mode, so VARA's own
// PTT must be set to None (the copy says so everywhere VARA is mentioned).
//
// Audio: VARA can only open a Windows sound device. The recommended route is a
// virtual audio cable (two of them, one each way), which POTACAT's modem audio
// bridge joins to the radio exactly as it carries ARDOP (`rig.modemCable`,
// main.js); the fallback is VARA opening the radio's own sound card.
//
// Pure apart from probeVaraPort and waitForPortAccept (loopback TCP connects). Tests:
// test/winlink-vara-test.js.

'use strict';

const net = require('net');

const VARA_DEFAULTS = Object.freeze({
  hfPort: 8300,
  fmPort: 8310,          // VARA FM ships on 8300 too; the help text tells the operator to set 8310
  probeTimeoutMs: 2000,
  launchWaitMs: 15000,
  // After POTACAT's own last connection to VARA's port closes, VARA is left alone this long before the
  // port is handed to Pat (#1040): VARA is not listening again at once, and Pat's first call sends its
  // whole setup and CONNECT in one burst. One second, once, on the first VARA call after a start.
  settleMinMs: 1000,
});
const KINDS = Object.freeze(['hf', 'fm']);

function varaName(kind) { return kind === 'fm' ? 'VARA FM' : 'VARA HF'; }
function varaModeId(kind) { return kind === 'fm' ? 'varafm' : 'vara'; }
function kindOfMode(mode) { return mode === 'varafm' ? 'fm' : mode === 'vara' ? 'hf' : null; }
function varaBinaryName(kind) { return kind === 'fm' ? 'VARAFM.exe' : 'VARA.exe'; }

/**
 * Where VARA installs itself (its installer offers C:\VARA and C:\VARA FM), after the operator's own path.
 * @param {{ settings?: any, kind?: string, env?: NodeJS.ProcessEnv }} [o]
 */
function varaPathCandidates({ settings, kind, env = process.env } = {}) {
  const out = [];
  const own = settings && (kind === 'fm' ? settings.winlinkVaraFmPath : settings.winlinkVaraHfPath);
  if (own) out.push(String(own));
  const dir = kind === 'fm' ? 'VARA FM' : 'VARA';
  const bin = varaBinaryName(kind);
  out.push(`C:\\${dir}\\${bin}`);
  for (const root of [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA]) {
    if (root) out.push(`${root}\\${dir}\\${bin}`);
  }
  return out;
}

function varaPortFor(settings, kind) {
  const raw = settings && (kind === 'fm' ? settings.winlinkVaraFmPort : settings.winlinkVaraPort);
  const n = parseInt(raw, 10);
  return n > 0 && n < 65536 ? n : (kind === 'fm' ? VARA_DEFAULTS.fmPort : VARA_DEFAULTS.hfPort);
}

// Where VARA runs (#287, Casey 2026-11-11: "I want mac, Linux and windows to
// have all available modems"). On Windows it is usually this PC; on Linux and
// macOS it is VARA under Wine on this computer, or a Windows PC on the LAN.
// POTACAT only ever talks to its TCP ports, so the host is all that changes.
const DEFAULT_HOST = '127.0.0.1';

/** A host the operator typed → a clean one, '' → 127.0.0.1, anything unsafe → null. */
function normalizeVaraHost(raw) {
  let h = String(raw == null ? '' : raw).trim();
  if (!h) return DEFAULT_HOST;
  if (/^\[.*\]$/.test(h)) h = h.slice(1, -1);
  // A name, an IPv4 or an IPv6 address: letters, digits, dots, dashes, colons.
  if (h.length > 253 || !/^[A-Za-z0-9.:-]+$/.test(h)) return null;
  // One colon is "host:port", not an address (IPv6 has two or more): the port
  // has its own box, and "[192.168.1.5:8300]:8300" would reach Pat otherwise.
  if (h.split(':').length === 2) return null;
  // A name starts and ends with a letter or digit.
  if (!h.includes(':') && !/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(h)) return null;
  return h;
}

/** Why a typed host was refused, in the operator's words. */
function varaHostProblem(raw) {
  const h = String(raw == null ? '' : raw).trim().slice(0, 60);
  if (/^[^:\s]+:\d+$/.test(h)) return `"${h}" has a port in it. Type only the computer's name or address in Host; the port goes in the Port box`;
  return `"${h}" is not a computer name or address`;
}

/** This computer? (Only then can POTACAT start VARA, and only on Windows.) */
function isLocalVaraHost(host) {
  // 127.x.x.x as an address only: "127.example.com" is a name on the network.
  const h = String(host || '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}

function varaHostFor(settings, kind) {
  const raw = settings && (kind === 'fm' ? settings.winlinkVaraFmHost : settings.winlinkVaraHost);
  return normalizeVaraHost(raw) || DEFAULT_HOST;
}

/** host:port for Pat (IPv6 in brackets). */
function varaAddr(host, port) {
  const h = normalizeVaraHost(host) || DEFAULT_HOST;
  return (h.includes(':') ? `[${h}]` : h) + ':' + port;
}

/** POTACAT starts VARA only for a copy on this Windows PC; anywhere else it only connects. */
function canLaunchVara({ platform, host } = {}) {
  return platform === 'win32' && isLocalVaraHost(host);
}

/**
 * "Where": words for the log and for the operator. A remote host carries the
 * audio note: VARA's audio then runs on that PC, not through this one.
 */
function varaWhere(host, port) {
  return isLocalVaraHost(host) ? `127.0.0.1:${port}` : `${host}:${port} (another computer: VARA's audio runs there)`;
}

/** `VERSION VARA HF v4.8.7` → 'VARA HF v4.8.7'; anything else → null. */
function parseVaraVersion(line) {
  const m = /^\s*VERSION\s+(.+?)\s*$/i.exec(String(line || ''));
  return m ? m[1] : null;
}

/**
 * Launch options: detached, its own window, nothing piped. POTACAT never
 * kills what it started this way (JS8Call rule) — a session end leaves the
 * modem for the next one.
 */
function varaSpawnOptions() {
  return { detached: true, stdio: 'ignore', windowsHide: false };
}

/**
 * Is a VARA answering on 127.0.0.1:<port>? Connects, asks VERSION, waits up
 * to timeoutMs for the reply. A port that accepts the connection but says
 * nothing is still reported `ok` (`silent: true`): some builds answer only
 * after a command they recognise, and an open port is the thing a session
 * needs. Connection refused is the one certain "not running".
 * @param {number} port
 * @param {{ host?: string, timeoutMs?: number }} [o]
 * @returns {Promise<{ok:boolean, version?:string, silent?:boolean, error?:string}>}
 */
function probeVaraPort(port, { host = '127.0.0.1', timeoutMs = VARA_DEFAULTS.probeTimeoutMs } = {}) {
  return new Promise((resolve) => {
    let done = false;
    let buf = '';
    const sock = net.connect({ port, host });
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); try { sock.destroy(); } catch {} resolve(r); };
    const timer = setTimeout(() => finish(sock.connecting ? { ok: false, error: 'timeout' } : { ok: true, version: '', silent: true }), timeoutMs);
    sock.setNoDelay(true);
    sock.on('connect', () => { try { sock.write('VERSION\r'); } catch {} });
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      for (const line of buf.split(/\r?\n|\r/)) {
        const v = parseVaraVersion(line);
        if (v) return finish({ ok: true, version: v });
      }
      if (buf.length > 4096) buf = buf.slice(-1024);
    });
    sock.on('error', (e) => finish({ ok: false, error: e && e.code === 'ECONNREFUSED' ? 'refused' : (e && e.code) || 'error' }));
    sock.on('close', () => { if (!done) finish(buf ? { ok: true, version: '', silent: true } : { ok: false, error: 'closed' }); });
  });
}

/**
 * Wait until a TCP port accepts a NEW connection again: a plain connect and
 * close, no command sent (nothing that could change VARA's state). VARA takes
 * one command client at a time, and under Wine it is not listening again for
 * a moment after a client leaves: probeVaraPort's own connection closed, Pat
 * dialled 4 ms later and was refused, four sessions in a row (K8MRD, VARA HF
 * v4.9.1 under Wine on macOS, 2026-11-16). Tries every intervalMs up to
 * timeoutMs. Our own check leaves the port the same way, so after it accepts
 * this waits as long again as VARA took to come back (at least settleMinMs,
 * one second, and at most settleMaxMs) before the port is handed on.
 * @returns {Promise<{ok:boolean, tries:number, waitedMs:number, settleMs:number, error?:string}>}
 */
async function waitForPortAccept(port, {
  host = '127.0.0.1', intervalMs = 150, timeoutMs = 3000, connectTimeoutMs = 500, settleMinMs = VARA_DEFAULTS.settleMinMs, settleMaxMs = 1500, now = Date.now,
} = {}) {
  const start = now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const tryOnce = () => new Promise((resolve) => {
    let done = false;
    const sock = net.connect({ port, host });
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); try { sock.destroy(); } catch {} resolve(r); };
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), connectTimeoutMs);
    sock.on('connect', () => { try { sock.end(); } catch {} finish({ ok: true }); });
    sock.on('error', (e) => finish({ ok: false, error: e && e.code === 'ECONNREFUSED' ? 'refused' : (e && e.code) || 'error' }));
  });
  let tries = 0, last = { ok: false, error: 'timeout' };
  for (;;) {
    tries++;
    last = await tryOnce();
    const waitedMs = now() - start;
    if (last.ok) {
      const settleMs = Math.min(settleMaxMs, Math.max(intervalMs, settleMinMs, waitedMs));
      await sleep(settleMs);
      return { ok: true, tries, waitedMs, settleMs };
    }
    if (waitedMs + intervalMs > timeoutMs) return { ok: false, tries, waitedMs, settleMs: 0, error: last.error };
    await sleep(intervalMs);
  }
}

/**
 * Pat's own line when it could not open VARA's command port, or the data
 * port one above it
 * ("vara initialization failed: couldn't connect to VARA command port: ...").
 * Pat then does NOT hold the port, whatever POTACAT recorded before the dial.
 */
function patLineSaysVaraRefused(line) {
  return /couldn'?t connect to VARA (command|data) port/i.test(String(line || ''));
}

// ── the one exception to "never stopped" (#697, Casey 2026-11-21: "close VARA
// we opened") ─────────────────────────────────────────────────────────────
// A VARA POTACAT started itself for a Winlink session begun from ECHOCAT (the
// phone or ECHOCAT Web) is closed again once that session is over: nobody is
// at the shack PC to close the window. Everything else keeps the old rule.

/** The `origin` winlinkStartSession is given for a Connect from an ECHOCAT device (phone or web). */
const ECHOCAT_SESSION_ORIGIN = 'ECHOCAT device';
function isEchocatOrigin(origin) { return origin === ECHOCAT_SESSION_ORIGIN; }

/**
 * May POTACAT close the VARA it launched now?
 *   launchedByUs        POTACAT spawned this VARA and still tracks that exact process (not exited).
 *   startedFromEchocat  it was launched for an ECHOCAT session and no desktop session has used it since.
 *   sessionActive       a Winlink session is running.
 *   retryPending        the automatic retry after a drop is waiting (it would dial through this VARA).
 *   connected           Pat or the modem still reports a link (a call that has not fully disconnected).
 *   transmitting        anything POTACAT knows of is keyed.
 * Returns { close, wait, why }: `wait` is true when the answer may become yes
 * on its own (the link still closing, the transmitter still keyed), so the
 * caller looks again shortly.
 */
function shouldCloseVara({ launchedByUs, startedFromEchocat, sessionActive, retryPending, connected, transmitting } = {}) {
  if (!launchedByUs) return { close: false, wait: false, why: 'not a VARA POTACAT started (or it has already closed)' };
  if (!startedFromEchocat) return { close: false, wait: false, why: 'opened for a session at the desktop: it stays open' };
  if (sessionActive) return { close: false, wait: false, why: 'a Winlink session is running' };
  if (retryPending) return { close: false, wait: false, why: 'the automatic retry is waiting' };
  if (transmitting) return { close: false, wait: true, why: 'the radio is transmitting' };
  if (connected) return { close: false, wait: true, why: 'the link has not fully disconnected' };
  return { close: true, wait: false, why: '' };
}

/**
 * Close the VARA POTACAT spawned, by the exact process it spawned: first a
 * window close (`taskkill /PID <pid>` without /F posts WM_CLOSE, so VARA can
 * save its settings and go), then, if it is still there after `graceMs`, a
 * kill of that same process. Never by program name.
 * Every side effect is passed in (tests use fakes):
 *   run(cmd, args) → Promise   the graceful close
 *   kill()                     ends the spawned child itself (ChildProcess.kill)
 *   hasExited() → boolean      the spawned child has gone
 *   stillOurs() → boolean      POTACAT still tracks this child (checked before each step)
 * @returns {Promise<{closed:boolean, how:'window'|'killed'|'gone'|'not-ours'|'failed'}>}
 */
async function closeVaraWeOpened({ pid, run, kill, hasExited, stillOurs = () => true, graceMs = 8000, pollMs = 250, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return { closed: false, how: 'not-ours' };
  if (hasExited()) return { closed: true, how: 'gone' };
  if (!stillOurs()) return { closed: false, how: 'not-ours' };
  try { await run('taskkill', ['/PID', String(n)]); } catch { /* no window to close, or it asked a question: the wait below decides */ }
  for (let waited = 0; waited < graceMs; waited += pollMs) {
    if (hasExited()) return { closed: true, how: 'window' };
    await sleep(pollMs);
  }
  if (hasExited()) return { closed: true, how: 'window' };
  if (!stillOurs()) return { closed: false, how: 'not-ours' };
  try { kill(); } catch { return { closed: false, how: 'failed' }; }
  for (let waited = 0; waited < 3000; waited += pollMs) {
    if (hasExited()) return { closed: true, how: 'killed' };
    await sleep(pollMs);
  }
  return { closed: hasExited(), how: hasExited() ? 'killed' : 'failed' };
}

/**
 * What the Settings "Test" button says for a VARA that POTACAT does not start
 * (Linux, macOS, or another computer): whether it answered, and if not, the
 * one thing to check.
 */
function varaTestText(kind, { probe, host, port } = {}) {
  const name = varaName(kind);
  const h = host || DEFAULT_HOST;
  const at = `${h.includes(':') ? '[' + h + ']' : h}:${port}`;
  const there = isLocalVaraHost(h) ? '' : ' on that computer';
  if (probe && probe.ok && probe.version) return `${name} answered at ${at} (${probe.version}).`;
  if (probe && probe.ok) return `A program answered at ${at} but did not give a VARA version. If it is ${name}, it is ready.`;
  const err = (probe && probe.error) || '';
  if (err === 'ENOTFOUND' || err === 'EAI_AGAIN') return `No computer named "${h}" was found on your network. Check the name, or type its address.`;
  if (err === 'refused') return `${name} did not answer at ${at}. Start ${name}${there} and check that its TCP port is ${port}.`;
  if (isLocalVaraHost(h)) return `No answer at ${at}. Start ${name} and check that its TCP port is ${port}.`;
  return `No answer at ${at}. Check that the computer is on, that ${name} is running there with its TCP port set to ${port}, and that its firewall lets this computer in.`;
}

/**
 * One line for the log / bug report. `launches` false (Linux, macOS, or a
 * VARA on another computer): POTACAT never looks for the program there, so
 * the line names where it connects instead.
 */
function describeVara(kind, { enabled, found, path, probe, host, port, launches = true } = {}) {
  const name = varaName(kind);
  if (!enabled) return `${name} off`;
  const where = !launches
    ? `at ${varaWhere(host || DEFAULT_HOST, port || (kind === 'fm' ? VARA_DEFAULTS.fmPort : VARA_DEFAULTS.hfPort))}, started by you`
    : (found ? `found${path ? ' at ' + path : ''}` : 'program not found');
  const run = probe ? (probe.ok ? `running${probe.version ? ' (' + probe.version + ')' : ''}` : `not running (${probe.error || 'no answer'})`) : 'not probed';
  return `${name} on, ${where}, ${run}`;
}

module.exports = {
  VARA_DEFAULTS,
  KINDS,
  varaName,
  varaModeId,
  kindOfMode,
  varaBinaryName,
  varaPathCandidates,
  varaPortFor,
  DEFAULT_HOST,
  normalizeVaraHost,
  varaHostProblem,
  isLocalVaraHost,
  varaHostFor,
  varaAddr,
  canLaunchVara,
  varaWhere,
  parseVaraVersion,
  varaSpawnOptions,
  probeVaraPort,
  waitForPortAccept,
  patLineSaysVaraRefused,
  ECHOCAT_SESSION_ORIGIN,
  isEchocatOrigin,
  shouldCloseVara,
  closeVaraWeOpened,
  describeVara,
  varaTestText,
};
