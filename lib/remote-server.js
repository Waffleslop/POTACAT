// ECHOCAT server — HTTPS + WebSocket for phone-based remote radio control
// Serves mobile web UI, relays spots/tune/PTT commands, and WebRTC signaling
// Uses self-signed TLS certificate so getUserMedia() works on mobile browsers
// (navigator.mediaDevices requires a secure context: https or localhost)
const http = require('http');
const https = require('https');
const tls = require('tls');
const path = require('path');
const fs = require('fs');
const StationClock = require('./station-clock');
const os = require('os');
const SecretFile = require('./secret-file'); // private keys are written 0600
const CertSanPolicy = require('./cert-san-policy'); // Phase 1: regenerate only for served/advertised identities
const crypto = require('crypto');
const EchocatToken = require('./echocat-token');
const PassWording = require('./pass-wording');
const PassState = require('./pass-state');
const QsoIdentity = require('./qso-identity'); // Logbook edit/delete identity (#988)
const OwnerControls = require('./pass-owner-controls');
const OwnerActivity = require('./pass-owner-activity');
const GuestActivity = require('./pass-guest-activity');
const ClientsList = require('./clients-list');
const PttClientId = require('./ptt-client-id'); // #941: a reconnecting client releases PTT its own dead socket holds
const PASS_CHECK_FAILED_TEXT = PassWording.CHECK_FAILED; // never the word "revoked": older phones read that as a dead pass (#541)
// A Guest Pass auth-fail: `reason` stays the human text older phones read;
// `code`, `state`, `stateReason` and `text` say which case it is (#541,
// docs/echocat-protocol.md auth-fail).
function passAuthFail(reason, code, extra) {
  const fail = { type: 'auth-fail', reason, code, ...(extra || {}) };
  const f = PassWording.authFailFields({ code, by: fail.by, reason: fail.passReason, at: fail.passAt, owner: fail._owner });
  delete fail._owner;
  if (f) Object.assign(fail, f);
  return fail;
}
// execSync no longer needed — TLS certs generated with pure Node.js crypto
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const ScopeAxis = require('./scope-axis');
const { chunkQsosBySize, DEFAULT_CHUNK_BYTES } = require('./qso-chunker');
const AprsEchocat = require('./aprs-echocat'); // APRS phase 6: the requests, cleaned
// ECHOCAT Web over POTACAT Cloud: the ONE HTTP/WS auth-mode decision +
// cookie helpers + the anonymous connect page. Pure; see the module.
const WebGate = require('./echocat-web-gate');
const PttApiGate = require('./ptt-api-gate');
const DeviceSettings = require('./device-settings');
// Frame and picture size limits (maxPayload, before sign-in, sstv-photo).
const WsLimits = require('./ws-limits');

// all-qsos payload policy (all-qsos-chunking desktop ask). Capable clients
// (hello capability 'chunked-all-qsos') get N byte-bounded chunks; legacy
// clients get a single frame capped to the most-recent N so a large log can't
// 1009-kill an old phone in a permanent reconnect loop.
const ALL_QSOS_CHUNK_BYTES = DEFAULT_CHUNK_BYTES;
const ALL_QSOS_LEGACY_MAX = 2000;
// Byte ceiling for the legacy single frame. The record cap alone wasn't
// enough: 2000 verbose records serialized to ~9.6MB and 1009-killed iOS
// (BUG-N3VD-20260701-E442B8). 256KB matches the worked-qsos cap, which is
// empirically safe on iOS RN WebSocket.
const ALL_QSOS_LEGACY_MAX_BYTES = 256_000;
// Club Station Mode removed 2026-06-02 — paired-device tokens + Guest
// Passes cover the same use cases (per-member auth + per-session
// privilege caps) without the CSV-of-credentials baggage.
const { IambicKeyer } = require('./keyer');
const { CwKeyPlayout } = require('./cw-key-playout');
const cwKeyerTimingDiag = require('./cw-keyer-timing-diag');
const protocol = require('./echocat-protocol');
const PairingSession = require('./pairing-session'); // simpler pairing: code, LAN rules, advert keys
const PairVerify = require('./cloud-pair-verify'); // Cloud's message + hint when it refuses a pairing code
const PairConfirm = require('./pair-confirm'); // /api/pair with confirm: hold the code until the phone checked the fingerprint
// The ONE group-vs-DM predicate (guest privacy gates below must never
// reimplement it — the store defines what a group thread is).
const { isGroupTarget: js8IsGroupTarget } = require('./js8call-threads');
const { onAirCallFor } = require('./pass-enforcement');
// What a Guest Pass may ask for — default deny (adversarial review 2026-11-03).
const { isGuestAllowed, isForGuest, isGuestRigAction, guestRefusedText } = require('./guest-pass-authority');
const GuestSdr = require('./guest-sdr');
// #146: an activation start from a device asks before the radio moves.
const ActivationTuneAsk = require('./activation-tune-ask');
// What a Guest Pass sees of the station's settings: no secret, no SDR password.
const { stripForGuest } = require('./settings-secrets');
const PayloadFieldSizes = require('./payload-field-sizes'); // #776: the connect push line names the big fields
const JtcatQsoView = require('./jtcat-qso-view'); // #807: an older phone sees the RR73 step only once logged
const KickedBy = require('./kicked-by'); // kicked.byName / byHost: who took the rig

// Pairing token TTL: mobile-app pairing tokens expire 5 minutes after
// the desktop generates them. The QR code only shows for as long as
// this window; the user has to regenerate if they take longer.
const PAIRING_TOKEN_TTL_MS = 5 * 60 * 1000;

// Sliding TTL applied to long-lived deviceTokens minted via the
// per-device pair flow. Each successful auth refreshes expiresAt to
// now + this. Devices marked trusted (operator-flagged) or accountLinked
// (Cloud-attested) get expiresAt:null at mint time and are skipped by
// the refresh — see docs/remote-desktop-plan.md. The 180-day window is
// long enough that an active user never sees a re-pair prompt; a phone
// that's been off for half a year prompts the owner to refresh.
const DEVICE_TOKEN_SLIDING_TTL_MS = 180 * 24 * 60 * 60 * 1000;

// Operator-chosen TTL bounds for persistent share-links. Lower bound
// is a sanity guard (zero/negative TTLs would mint already-expired
// links). Upper bound is a deliberate security policy: sharing access
// must stay time-bounded. "Forever" requires pairing your own device
// and toggling "Trusted device" — see docs/remote-desktop-plan.md.
const MIN_PAIR_LINK_TTL_MS = 60 * 1000;
const MAX_PAIR_LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// "YYYYMMDD" UTC stamp. Matches the iOS workedToday store's date
// key so today-membership comparisons line up across both ends.
function utcYyyymmdd(ms) {
  const d = new Date(ms);
  return (
    String(d.getUTCFullYear()) +
    String(d.getUTCMonth() + 1).padStart(2, '0') +
    String(d.getUTCDate()).padStart(2, '0')
  );
}

// --- ASN.1 DER helpers for self-signed cert generation (no openssl needed) ---
function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  if (len < 0x100) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}

function derSeq(bufs) {
  const body = Buffer.concat(bufs);
  return Buffer.concat([Buffer.from([0x30]), derLen(body.length), body]);
}

function derSet(bufs) {
  const body = Buffer.concat(bufs);
  return Buffer.concat([Buffer.from([0x31]), derLen(body.length), body]);
}

function derOid(oidHex) {
  const bytes = Buffer.from(oidHex, 'hex');
  return Buffer.concat([Buffer.from([0x06, bytes.length]), bytes]);
}

function derUtf8(str) {
  const buf = Buffer.from(str, 'utf8');
  return Buffer.concat([Buffer.from([0x0c]), derLen(buf.length), buf]);
}

function derBitString(buf) {
  return Buffer.concat([Buffer.from([0x03]), derLen(buf.length + 1), Buffer.from([0x00]), buf]);
}

function derInt(buf) {
  // DER wants the shortest form: drop leading zero bytes (a random serial
  // starting 0x00 0x00-0x7f made a certificate OpenSSL rejects with "illegal
  // padding", about 1 in 512), then prepend one 0x00 if the high bit is set
  // so the integer stays positive.
  let i = 0;
  while (i < buf.length - 1 && buf[i] === 0x00) i++;
  buf = buf.subarray(i);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return Buffer.concat([Buffer.from([0x02]), derLen(buf.length), buf]);
}

function derExplicit(tag, content) {
  return Buffer.concat([Buffer.from([0xa0 | tag]), derLen(content.length), content]);
}

function derOctetString(buf) {
  return Buffer.concat([Buffer.from([0x04]), derLen(buf.length), buf]);
}

function derGeneralizedTime(date) {
  const s = date.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z';
  const buf = Buffer.from(s, 'ascii');
  return Buffer.concat([Buffer.from([0x18]), derLen(buf.length), buf]);
}

/**
 * Collect every name + IP the cert should cover so the iOS client's
 * SAN check passes regardless of whether it connected by IP or by
 * Tailscale MagicDNS hostname. Probes Tailscale once per call.
 */
function gatherCertSanTargets() {
  const ipAddresses = new Set(['127.0.0.1']);
  const dnsNames = new Set();
  try {
    const interfaces = os.networkInterfaces();
    for (const addrs of Object.values(interfaces)) {
      for (const addr of addrs) {
        if (addr.family === 'IPv4' && !addr.internal) {
          ipAddresses.add(addr.address);
        }
      }
    }
  } catch {}
  try {
    const hostname = os.hostname();
    if (hostname) {
      dnsNames.add(hostname);
      // .local hostname for mDNS discovery — common on macOS / iOS
      if (!/\.local$/i.test(hostname)) dnsNames.add(`${hostname}.local`);
    }
  } catch {}
  // Tailscale MagicDNS hostname: phone connecting via Tailnet uses
  // this name, and iOS validates it against SAN before letting the
  // app's URLSession delegate near the connection. K3SBP 2026-05-05:
  // "network request failed" was iOS rejecting the hostname/SAN
  // mismatch before any app code ran.
  const ts = tailscaleStatus();
  if (ts && ts.hostname) dnsNames.add(ts.hostname);
  return { ipAddresses: Array.from(ipAddresses), dnsNames: Array.from(dnsNames) };
}

/**
 * Generate a self-signed TLS certificate using pure Node.js crypto.
 * No openssl CLI dependency. Caches cert/key in certDir.
 * Includes all local IPv4 addresses + system hostname + Tailscale
 * MagicDNS hostname in SAN. Regenerates if the cached cert's SAN
 * doesn't already cover all current names/IPs (interfaces or
 * Tailscale identity changed since last run).
 */
/**
 * Where the tailscale command can live, per platform. Pure: platform, env
 * and the fs probes are injected so the macOS order is testable anywhere.
 * Only paths that exist are returned, de-duplicated by realpath ("Install
 * Tailscale CLI" in the macOS app puts a symlink in /usr/local/bin that
 * points into the app bundle — one binary, not two).
 *
 * macOS: the APP BUNDLE FIRST. Its binary talks to the daemon the menu bar
 * app runs, which is the one the operator signed in to. Until GitHub #132
 * the order was PATH, Homebrew, bundle, and the first binary that answered
 * `version` was cached for the process lifetime — so a leftover Homebrew
 * CLI (its own tailscaled, never logged in) reported NeedsLogin while the
 * app was Running, and POTACAT said "installed but not signed in".
 * Harmless for Homebrew-only Macs: there is no bundle to find.
 *
 * Linux: PATH, then apt/rpm, tarball, snap (Ubuntu) and a per-user install.
 * An AppImage or a launcher started from a desktop file can carry a PATH
 * without any of these (a Linux + iPhone shack 2026-10-21: Tailscale
 * running, POTACAT saying "not detected", every pairing QR LAN-only).
 */
function tailscaleCandidates(platform, env, existsFn, realpathFn) {
  const exists = existsFn || ((p) => { try { return fs.existsSync(p); } catch { return false; } });
  const realpath = realpathFn || ((p) => { try { return fs.realpathSync(p); } catch { return p; } });
  const e = env || process.env;
  const win = platform === 'win32';
  const P = win ? path.win32 : path.posix;
  const name = win ? 'tailscale.exe' : 'tailscale';
  const fromPath = String(e.PATH || e.Path || '')
    .split(win ? ';' : ':')
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
    .map((d) => P.join(d, name));
  let ordered;
  if (platform === 'darwin') {
    const home = e.HOME || '';
    ordered = [
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale', // the menu bar app's own CLI
      // The same app dragged into the per-user Applications folder (#313).
      ...(home ? [home + '/Applications/Tailscale.app/Contents/MacOS/Tailscale'] : []),
      '/usr/local/bin/tailscale',                             // "Install Tailscale CLI" symlink, or Homebrew Intel
      '/opt/homebrew/bin/tailscale',                          // Homebrew Apple Silicon
      ...fromPath,
    ];
  } else if (platform === 'linux') {
    const home = e.HOME || '';
    ordered = [...fromPath, '/usr/bin/tailscale', '/usr/local/bin/tailscale', '/snap/bin/tailscale',
      '/var/lib/snapd/snap/bin/tailscale', '/usr/sbin/tailscale'];
    if (home) ordered.push(home + '/.local/bin/tailscale');
  } else if (win) {
    ordered = [...fromPath, 'C:\\Program Files\\Tailscale\\tailscale.exe'];
  } else {
    ordered = [...fromPath];
  }
  const out = [];
  const seen = new Set();
  for (const p of ordered) {
    if (!exists(p)) continue;
    const key = realpath(p) || p;
    if (seen.has(key) || seen.has(p)) continue;
    seen.add(key); seen.add(p);
    out.push(p);
  }
  return out;
}

// BackendState as tailscaled reports it -> the state POTACAT names. Until
// #132 everything but Running read as "not signed in"; Stopped is the VPN
// toggled off while signed in, NeedsMachineAuth is a signed-in device the
// tailnet admin has not approved, Starting is a daemon on its way up.
const TAILSCALE_STATES = {
  Running: 'running', Starting: 'starting', Stopped: 'stopped',
  NeedsMachineAuth: 'needs-approval', NeedsLogin: 'needs-login', NoState: 'no-state',
};
// Higher = closer to signed in; decides between candidates when none is.
const TAILSCALE_STATE_RANK = { running: 6, starting: 5, 'needs-approval': 3, stopped: 2, 'needs-login': 1, 'no-state': 0, unknown: 0 };

/**
 * Pure: the parsed `tailscale status --json` -> POTACAT's view of it.
 *   - loggedIn: Running, Starting, or Self.Online true.
 *   - state: 'running' | 'starting' | 'stopped' | 'needs-approval' |
 *     'needs-login' | 'no-state' | 'unknown'.
 *   - magicDNS / hostname / ip4 only while signed in (as before).
 */
function classifyTailscaleStatus(status) {
  const s = status && typeof status === 'object' ? status : {};
  const backendState = typeof s.BackendState === 'string' ? s.BackendState : '';
  const self = s.Self && typeof s.Self === 'object' ? s.Self : {};
  const online = self.Online === true;
  const state = TAILSCALE_STATES[backendState] || 'unknown';
  const loggedIn = state === 'running' || state === 'starting' || online;
  if (!loggedIn) return { installed: true, loggedIn: false, state, backendState, online };
  // MagicDNS: explicit signal in CurrentTailnet, fall back to
  // "Self.DNSName looks like a real tailnet hostname".
  let magicDNS = false;
  if (s.CurrentTailnet && typeof s.CurrentTailnet.MagicDNSEnabled === 'boolean') {
    magicDNS = s.CurrentTailnet.MagicDNSEnabled;
  } else if (self.DNSName) {
    magicDNS = /\.[a-z0-9-]+\.ts\.net\.?$/i.test(self.DNSName);
  }
  const hostname = self.DNSName ? String(self.DNSName).replace(/\.$/, '') : null;
  // First IPv4 of this node on the tailnet (100.64.0.0/10). The
  // MagicDNS hostname above is useless to a phone that isn't taking
  // DNS from Tailscale — this address is what still works there, and
  // it is what the mobile pairing chain dials as its tsIp leg.
  let ip4 = null;
  if (Array.isArray(self.TailscaleIPs)) {
    ip4 = self.TailscaleIPs.find((ip) => typeof ip === 'string' && ip.includes('.')) || null;
  }
  return { installed: true, loggedIn: true, state, backendState, online, magicDNS, hostname, ip4 };
}

/**
 * Plain words for a daemon that is not ready, for every card and dialog
 * that used to say "installed but not signed in" whatever the state.
 * '' when it is ready (Running). Callers add their own "then try again".
 */
function describeTailscaleNotReady(ts) {
  if (!ts) return 'Tailscale not detected. Install Tailscale and sign in.';
  switch (ts.state) {
    case 'running': return '';
    case 'starting': return 'Tailscale is still connecting. Wait a moment.';
    case 'stopped': return 'Tailscale is signed in but turned off. Turn it on from the Tailscale icon in your menu bar or system tray (or run: tailscale up).';
    case 'needs-approval': return 'Tailscale is signed in, but this computer has not been approved on your tailnet yet. Approve it at https://login.tailscale.com/admin/machines.';
    default: return 'Tailscale is installed but not signed in. Open the Tailscale app and sign in to your tailnet.';
  }
}

const TAILSCALE_PROBE_TIMEOUT_MS = 3000;
// A candidate that timed out is asked once more with this much longer
// deadline (#313). The macOS app's binary, started from a launched app
// rather than a terminal, can take longer than 3 s on its first answer;
// one miss used to read as "not detected" for the next 30 s, and then again.
const TAILSCALE_RETRY_TIMEOUT_MS = 10000;

/**
 * Pure: the execFile options for one tailscale call.
 *   - killSignal SIGKILL: a binary that ignores SIGTERM (a GUI app started
 *     as a command) would otherwise hold the promise past its deadline.
 *   - the menu bar app's binary (…/Tailscale.app/Contents/MacOS/Tailscale)
 *     gets TAILSCALE_BE_CLI=1: that binary is both the app and the command,
 *     and the variable asks it for the command. The "Install CLI" wrapper
 *     a Terminal user runs does the same; any other build ignores it.
 */
function tailscaleExecOptions(bin, timeoutMs, env) {
  const opts = { timeout: timeoutMs, killSignal: 'SIGKILL', encoding: 'utf-8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 };
  if (/\.app\/Contents\/MacOS\/Tailscale$/.test(String(bin || ''))) {
    opts.env = Object.assign({}, env || process.env, { TAILSCALE_BE_CLI: '1' });
  }
  return opts;
}

function defaultTailscaleExec() {
  const { execFile } = require('child_process');
  const run = require('util').promisify(execFile);
  return (file, args, opts) => run(file, args, opts);
}

function firstLine(s) {
  return String(s || '').trim().split('\n')[0].trim().slice(0, 160);
}

async function probeOneTailscale(bin, exec, timeoutMs) {
  let stdout = '', stderr = '', err = null;
  try {
    const out = await exec(bin, ['status', '--json'], tailscaleExecOptions(bin, timeoutMs));
    stdout = String((out && out.stdout) || ''); stderr = String((out && out.stderr) || '');
  } catch (e) {
    // A non-zero exit that still printed JSON (a logged-out daemon does
    // this) used to be thrown away with the error. Read it.
    err = e; stdout = String((e && e.stdout) || ''); stderr = String((e && e.stderr) || '');
  }
  if (stdout.trim()) {
    let json = null;
    try { json = JSON.parse(stdout); } catch {}
    if (json && typeof json === 'object') {
      const status = classifyTailscaleStatus(json);
      return { path: bin, status, backendState: status.backendState || null, error: '', attempts: 1 };
    }
  }
  const timedOut = !!(err && (err.killed || err.signal === 'SIGKILL' || err.code === 'ETIMEDOUT'));
  const error = (timedOut ? `timed out after ${secondsText(timeoutMs)}` : '')
    || firstLine(stderr)
    || (err && err.code === 'ENOENT' ? 'not found' : '')
    || (err && err.message ? firstLine(err.message) : '')
    || 'no status output';
  return { path: bin, status: null, backendState: null, error, attempts: 1, timedOut };
}

function secondsText(ms) {
  const s = Math.round((Number(ms) || 0) / 100) / 10;
  return `${s} s`;
}

/**
 * Ask every candidate binary `status --json` IN PARALLEL (one shared
 * deadline), and choose by what the daemon behind it says: the first
 * signed-in answer in candidate order wins; with none signed in, the
 * most-signed-in state (Stopped beats NeedsLogin, so the UI can say
 * "turned off"). Pure given `exec` (promisified execFile shape: resolves
 * {stdout, stderr}, rejects with err.stdout/err.stderr/err.code).
 * Returns { binary, status, results[] }; status null = nothing answered.
 *
 * #313: when nobody signed in answered, every candidate that TIMED OUT is
 * asked once more (in parallel) with retryTimeoutMs; its result replaces
 * the first one, attempts: 2, and a second timeout reads "timed out after
 * 3 s, then 10 s". A candidate that answered NeedsLogin is never retried,
 * so the #132 rule (the signed-in daemon wins) is untouched.
 */
async function probeTailscale({ candidates, exec, timeoutMs = TAILSCALE_PROBE_TIMEOUT_MS, retryTimeoutMs = TAILSCALE_RETRY_TIMEOUT_MS }) {
  const list = Array.isArray(candidates) ? candidates : [];
  const results = await Promise.all(list.map((bin) => probeOneTailscale(bin, exec, timeoutMs)));
  const signedIn = results.some((r) => r.status && r.status.loggedIn);
  if (!signedIn && retryTimeoutMs > 0) {
    const again = results.map((r, i) => (r.timedOut ? i : -1)).filter((i) => i >= 0);
    const retried = await Promise.all(again.map((i) => probeOneTailscale(results[i].path, exec, retryTimeoutMs)));
    again.forEach((i, k) => {
      const r = retried[k];
      r.attempts = 2;
      if (r.timedOut) r.error = `timed out after ${secondsText(timeoutMs)}, then ${secondsText(retryTimeoutMs)}`;
      else if (r.error) r.error = `timed out after ${secondsText(timeoutMs)}, then ${r.error}`;
      results[i] = r;
    });
  }
  let best = results.find((r) => r.status && r.status.loggedIn) || null;
  if (!best) {
    for (const r of results) {
      if (!r.status) continue;
      if (!best || TAILSCALE_STATE_RANK[r.status.state] > TAILSCALE_STATE_RANK[best.status.state]) best = r;
    }
  }
  return { binary: best ? best.path : null, status: best ? best.status : null, results };
}

// The probe is ASYNCHRONOUS (#132). Up to four binaries at 3 s each would
// freeze the main process for 12 s if probed synchronously, so nothing here
// runs a synchronous child process (a source guard in
// test/tailscale-detect-test.js holds that). Callers that can await call
// refreshTailscaleStatus(); the
// synchronous ones (cert SAN gathering, getLocalIPs, start()) read the
// cache through tailscaleStatus(), which starts a refresh in the
// background when the cache is cold or older than TAILSCALE_STATUS_MAX_AGE_MS.
const TAILSCALE_STATUS_MAX_AGE_MS = 30 * 1000;
const TAILSCALE_SHELL_LOOKUP_MAX_AGE_MS = 5 * 60 * 1000;
let _tsCache = { status: undefined, at: 0 }; // undefined = never probed
let _tsInflight = null;
// The ONLY binary ever cached is one whose daemon was signed in; every
// other answer re-probes every candidate next time, so a sign-in in the
// menu bar app is seen within one refresh.
let _cachedTailscaleBinary = null;
let _tsShellLookup = { at: 0, path: null };
let _tsOverrides = null; // tests: { exec, candidates, platform }

// Why the last probe came back empty, for the log, the Settings card and
// the bug report: the CLI is missing, or it is there and `status` failed
// (a permission error on tailscaled's socket, a timeout), plus what every
// candidate answered.
let _tailscaleProbe = { binary: null, error: '', candidates: [] };
function tailscaleProbeState() { return { ..._tailscaleProbe, candidates: _tailscaleProbe.candidates.map((c) => ({ ...c })) }; }

function _applyTailscaleProbe(probe) {
  const results = probe.results || [];
  _tsCache = { status: probe.status, at: Date.now() };
  _cachedTailscaleBinary = probe.status && probe.status.loggedIn ? probe.binary : null;
  let error = '';
  if (!probe.status) {
    if (!results.length) error = 'tailscale command not found';
    else error = (results.find((r) => r.error && r.error !== 'not found') || results[0]).error || 'status failed';
  }
  _tailscaleProbe = {
    binary: probe.binary,
    error,
    candidates: results.map((r) => ({ path: r.path, backendState: r.backendState, error: r.error, attempts: r.attempts || 1 })),
  };
}

// '/Applications/Tailscale.app/Contents/MacOS/Tailscale' -> '/Applications/Tailscale.app'
function shortTailscalePath(p) {
  return String(p || '?').replace(/\/Contents\/MacOS\/Tailscale$/, '');
}

/**
 * Pure: one line naming what every candidate answered, for the status line
 * and the log (#313): "/Applications/Tailscale.app: timed out after 3 s,
 * then 10 s; /opt/homebrew/bin/tailscale: NeedsLogin". '' with nothing tried.
 */
function summarizeTailscaleProbe(probe) {
  const list = (probe && Array.isArray(probe.candidates)) ? probe.candidates : [];
  return list.map((c) => `${shortTailscalePath(c.path)}: ${c.error || c.backendState || 'no answer'}`).join('; ');
}

/**
 * Pure: the status line for a computer that HAS a tailnet address on its
 * network interfaces (ifIp, from tailnetIpFromInterfaces) while the
 * tailscale command gave POTACAT no signed-in answer. '' when the command
 * did answer signed in, or when there is no interface address. The
 * address alone carries phones and browsers; the name and a certificate
 * without a warning need the command.
 */
function describeTailscaleFallback(ts, probe, ifIp) {
  if (!ifIp || (ts && ts.loggedIn)) return '';
  const tried = summarizeTailscaleProbe(probe);
  const why = ts
    ? `the tailscale command reports ${ts.backendState || 'it is not running'}`
    : `POTACAT could not run the tailscale command (${tried || (probe && probe.error) || 'not found'})`;
  return `This computer is on Tailscale at ${ifIp}, but ${why}. Phones and browsers can reach it at that address; `
    + 'the Tailscale name and a link without a certificate warning need the command to answer.';
}

// Last resort on Linux/macOS: the login shell's PATH, which a desktop
// launcher often does not pass on. A login shell is not free, so the
// answer is kept for a while.
//
// Pure: which login shell to ask. macOS: the operator's own ($SHELL, zsh
// since 10.15), because `/bin/sh -l` reads ~/.profile and never the
// ~/.zprofile where Homebrew and most installers put PATH (#313). Only a
// plain absolute path to a known shell is used; anything else is /bin/sh.
function loginShellFor(platform, env) {
  const sh = String((env && env.SHELL) || '');
  if (platform === 'darwin' && /^\/[\w./-]*\/(zsh|bash|sh)$/.test(sh)) return sh;
  return '/bin/sh';
}

async function tailscaleShellLookup(exec, timeoutMs, shell) {
  if (Date.now() - _tsShellLookup.at < TAILSCALE_SHELL_LOOKUP_MAX_AGE_MS) return _tsShellLookup.path;
  let found = null;
  try {
    const out = await exec(shell || '/bin/sh', ['-lc', 'command -v tailscale'], { timeout: timeoutMs, killSignal: 'SIGKILL', encoding: 'utf-8' });
    found = parseCommandV(out && out.stdout);
  } catch {}
  _tsShellLookup = { at: Date.now(), path: found };
  return found;
}

// Pure: what `command -v tailscale` printed -> an absolute path, or null.
// zsh prints an alias as "alias tailscale=/Applications/…/Tailscale" (or
// quoted); Tailscale's own macOS docs suggest exactly that alias.
function parseCommandV(stdout) {
  let s = firstLine(stdout);
  const alias = /^alias\s+tailscale=(.*)$/.exec(s);
  if (alias) s = alias[1].trim().replace(/^(['"])(.*)\1$/, '$2');
  return /^\/\S.*$/.test(s) && !/\s-/.test(s) ? s : null;
}

/**
 * Probe now and resolve with the status (null = not installed / nothing
 * answered); concurrent calls share one probe. The result is what
 * tailscaleStatus() returns from then on.
 */
function refreshTailscaleStatus(opts = {}) {
  if (_tsInflight) return _tsInflight;
  const o = Object.assign({}, _tsOverrides || {}, opts);
  const exec = o.exec || defaultTailscaleExec();
  const platform = o.platform || process.platform;
  const timeoutMs = o.timeoutMs || TAILSCALE_PROBE_TIMEOUT_MS;
  const retryTimeoutMs = o.retryTimeoutMs !== undefined ? o.retryTimeoutMs : TAILSCALE_RETRY_TIMEOUT_MS;
  const run = (async () => {
    let probe = null;
    try {
      if (_cachedTailscaleBinary) {
        // No retry here: a miss falls through to every candidate, which retries.
        probe = await probeTailscale({ candidates: [_cachedTailscaleBinary], exec, timeoutMs, retryTimeoutMs: 0 });
        // Signed out since: forget it and ask everyone, in this same refresh.
        if (!(probe.status && probe.status.loggedIn)) probe = null;
      }
      if (!probe) {
        const candidates = Array.isArray(o.candidates) ? o.candidates.slice() : tailscaleCandidates(platform, process.env);
        probe = await probeTailscale({ candidates, exec, timeoutMs, retryTimeoutMs });
        if (!probe.status && platform !== 'win32') {
          // A login shell reads the operator's profile, which can take longer
          // than 3 s (#313); it runs only when nothing else answered.
          const found = await tailscaleShellLookup(exec, Math.max(timeoutMs, retryTimeoutMs || 0), o.shell || loginShellFor(platform, process.env));
          if (found && !candidates.includes(found)) {
            const more = await probeTailscale({ candidates: [found], exec, timeoutMs, retryTimeoutMs });
            probe = { binary: more.binary, status: more.status, results: probe.results.concat(more.results) };
          }
        }
      }
    } catch (err) {
      probe = { binary: null, status: null, results: [{ path: null, backendState: null, error: firstLine(err && err.message) || 'probe failed' }] };
    }
    _applyTailscaleProbe(probe);
    return _tsCache.status;
  })();
  let p;
  p = run.finally(() => { if (_tsInflight === p) _tsInflight = null; });
  _tsInflight = p;
  return p;
}

// Tests only: forget everything and make the real probe use fakes.
function _resetTailscaleProbeForTests(overrides) {
  _tsCache = { status: undefined, at: 0 };
  _tsInflight = null;
  _cachedTailscaleBinary = null;
  _tsShellLookup = { at: 0, path: null };
  _tailscaleProbe = { binary: null, error: '', candidates: [] };
  _tsOverrides = overrides || null;
}

/**
 * This machine's own tailnet address from its network interfaces alone:
 * the first non-internal IPv4 in Tailscale's 100.64.0.0/10. Needs no CLI,
 * so a shack whose `tailscale` command POTACAT cannot run still gives a
 * phone a tailnet leg to dial (pinned dials need no name). Pure.
 */
function tailnetIpFromInterfaces(interfaces) {
  const all = interfaces || os.networkInterfaces();
  for (const addrs of Object.values(all)) {
    for (const a of addrs || []) {
      if (!a || a.family !== 'IPv4' || a.internal) continue;
      const m = /^100\.(\d+)\.\d+\.\d+$/.exec(a.address);
      if (m && Number(m[1]) >= 64 && Number(m[1]) <= 127) return a.address;
    }
  }
  return null;
}

/**
 * Tailscale status for a caller that cannot await: the LAST PROBE'S answer,
 * at once, never a child process. A cold or stale cache starts a refresh in
 * the background; until the first probe lands this reads as null (not
 * detected), the same as a missing CLI. Shapes (see classifyTailscaleStatus):
 *   - null:                                 not installed / nothing answered
 *   - {installed:true,loggedIn:false,state}: installed, daemon not signed in
 *     (state names it: 'stopped', 'needs-approval', 'needs-login', ...)
 *   - {installed:true,loggedIn:true,magicDNS:false}:  signed in,
 *     MagicDNS off (admin must enable)
 *   - {installed:true,loggedIn:true,magicDNS:true,hostname:"…"}:
 *     ready (state 'running'; 'starting' is signed in but certs need Running)
 */
function tailscaleStatus() {
  const cold = _tsCache.status === undefined;
  if (cold || Date.now() - _tsCache.at > TAILSCALE_STATUS_MAX_AGE_MS) refreshTailscaleStatus().catch(() => {});
  return cold ? null : _tsCache.status;
}

/**
 * Issue (or refresh) a Tailscale-managed Let's Encrypt cert for the
 * given hostname. Writes <certDir>/tailscale-cert.pem and .key.
 * Returns true on success. Throws on failure with a useful message
 * — the IPC layer will surface that to the UI so users know whether
 * to enable HTTPS in their admin console.
 */
async function issueTailscaleCert(certDir, hostname, opts = {}) {
  // The signed-in daemon's own binary (#132): a stray Homebrew CLI cannot
  // issue a cert for the app's tailnet. Asynchronous, like the probe —
  // `tailscale cert` can take a minute the first time.
  let bin = _cachedTailscaleBinary;
  if (!bin) {
    await refreshTailscaleStatus(opts.exec ? { exec: opts.exec } : {});
    bin = _cachedTailscaleBinary || _tailscaleProbe.binary;
  }
  if (!bin) {
    throw new Error('Tailscale CLI not found. Install Tailscale and sign in, then try again.');
  }
  const certPath = path.join(certDir, 'tailscale-cert.pem');
  const keyPath = path.join(certDir, 'tailscale-cert.key');
  const exec = opts.exec || defaultTailscaleExec();
  try {
    await exec(
      bin,
      ['cert', `-cert-file=${certPath}`, `-key-file=${keyPath}`, hostname],
      tailscaleExecOptions(bin, 60000)
    );
  } catch (err) {
    throw new Error(describeTailscaleCertError(String((err && err.stderr) || ''), err && err.message));
  }
  SecretFile.tightenSecretFile(keyPath);
  return { certPath, keyPath };
}

/**
 * Pure: should the cached Tailscale-issued cert be reissued? Within the
 * LE renewal window (< 14 days left), or when the machine's tailnet
 * hostname changed out from under it (tailnet/device rename). Only while
 * the daemon is Running: Starting is signed in but cannot issue yet.
 */
function tailscaleCertRenewalDue(cached, ts) {
  if (!cached) return { due: false, why: 'no cached cert' };
  const host = ts && ts.loggedIn && ts.state === 'running' && ts.hostname ? ts.hostname : null;
  if (!host) return { due: false, why: ts ? `Tailscale is ${ts.state || 'not running'}` : 'Tailscale status unknown' };
  if (cached.hostname && cached.hostname.toLowerCase() !== host.toLowerCase()) {
    return { due: true, host, why: `cert is for ${cached.hostname} but this machine is now ${host}` };
  }
  if (cached.daysLeft < 14) return { due: true, host, why: `${Math.floor(cached.daysLeft)} days left` };
  return { due: false, host, why: 'cert is current' };
}

/**
 * Renew the cached Tailscale cert if it is due. Resolves null when there
 * is no cached cert, else { renewed, why, error?, cert?, key?, validTo? }.
 * If the renewal fails (Tailscale logged out, HTTPS toggle disabled since
 * last issue, network blip) the caller keeps serving the cached cert until
 * it actually expires — a soon-to-expire cert beats self-signed.
 */
async function renewTailscaleCertIfDue(certDir, opts = {}) {
  const cached = loadCachedTailscaleCert(certDir);
  if (!cached) return null;
  const ts = opts.status !== undefined ? opts.status : await refreshTailscaleStatus(opts.exec ? { exec: opts.exec } : {});
  const d = tailscaleCertRenewalDue(cached, ts);
  if (!d.due) return { renewed: false, why: d.why };
  try {
    await issueTailscaleCert(certDir, d.host, opts);
    const fresh = loadCachedTailscaleCert(certDir);
    if (!fresh) return { renewed: false, why: d.why, error: 'the reissued cert could not be read back' };
    return { renewed: true, why: d.why, cert: fresh.cert, key: fresh.key, validTo: fresh.validTo };
  } catch (err) {
    return { renewed: false, why: d.why, error: (err && err.message) || String(err) };
  }
}

/**
 * The operator-facing reason `tailscale cert` failed. On Linux tailscaled
 * runs as root and refuses certificates to anyone but its operator, so a
 * normal desktop user gets "Access denied: cert access denied" while every
 * other tailscale command works (KX4MG 2026-10-21: the phone's tailnet leg
 * met the self-signed cert, iOS refused it, and nothing said why).
 */
function describeTailscaleCertError(stderr, fallback) {
  const s = String(stderr || '');
  if (/HTTPS.*not enabled/i.test(s) || /not.*enabled.*HTTPS/i.test(s)) {
    return 'HTTPS Certificates are not enabled in your Tailscale admin console.';
  }
  if (/access denied|permission denied|--operator/i.test(s)) {
    return 'Tailscale only issues certificates to its operator. In a terminal run: sudo tailscale set --operator=$USER  then restart POTACAT and pair again.';
  }
  return `tailscale cert failed: ${s.trim() || fallback || 'unknown error'}`;
}

/**
 * Find an existing Tailscale-issued cert in certDir. Returns null if
 * absent, expired, or — when expectedHost is given — issued for a
 * different hostname. A tailnet rename or device rename leaves a
 * cert that is valid for months but for a name that no longer
 * exists; iOS then rejects every Tailscale-leg connection with
 * certificate_unknown until the cert is reissued (K3SBP hit this
 * when missioncontrol.billfish-noodlefish became casey-main-pc.
 * beaver-salary), so a stale hostname must count as "no cert".
 */
function loadCachedTailscaleCert(certDir, expectedHost) {
  const certPath = path.join(certDir, 'tailscale-cert.pem');
  const keyPath = path.join(certDir, 'tailscale-cert.key');
  if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) return null;
  SecretFile.tightenSecretFile(keyPath);
  try {
    const certPem = fs.readFileSync(certPath, 'utf8');
    const keyPem = fs.readFileSync(keyPath, 'utf8');
    const x509 = new crypto.X509Certificate(certPem);
    const validTo = new Date(x509.validTo);
    const daysLeft = (validTo - Date.now()) / (1000 * 60 * 60 * 24);
    if (daysLeft <= 0) return null;
    // First SAN DNS name (tailscale certs carry exactly one).
    const sanMatch = /DNS:([^,\s]+)/.exec(x509.subjectAltName || '');
    const hostname = sanMatch ? sanMatch[1] : null;
    if (expectedHost && !x509.checkHost(expectedHost)) {
      console.warn(`[Echo CAT] Cached Tailscale cert is for ${hostname || 'unknown'} but this machine is now ${expectedHost} — treating as no cert (reissue needed).`);
      return null;
    }
    return { cert: certPem, key: keyPem, validTo, daysLeft, hostname, certPath, keyPath };
  } catch {
    return null;
  }
}

function getOrCreateTlsCert(certDir, opts = {}) {
  // Caller-provided cert path takes priority. This is the manual
  // path: user supplied an explicit cert/key in settings.
  if (opts.userCertPath && opts.userKeyPath) {
    try {
      const cert = fs.readFileSync(opts.userCertPath, 'utf8');
      const key = fs.readFileSync(opts.userKeyPath, 'utf8');
      console.log(`[Echo CAT] Using user-provided TLS cert from ${opts.userCertPath}`);
      return { cert, key, userProvided: true };
    } catch (err) {
      console.warn(`[Echo CAT] Failed to read user-provided TLS cert (${err.message}) — falling back.`);
    }
  }

  // Tailscale-issued cert (publicly-trusted Let's Encrypt). iOS
  // accepts this natively without any pinning, sidestepping the ATS
  // self-signed rejection. The cert is cached in certDir; the UI's
  // "Set up secure connection via Tailscale" button populates it.
  const cached = loadCachedTailscaleCert(certDir);
  if (cached) {
    // Renewal (< 14 days left, or a tailnet/device rename) used to run
    // right here, synchronously, on `tailscale status` + `tailscale cert`.
    // The Tailscale probe is asynchronous since #132, so it now runs after
    // the listener is up — RemoteServer#_renewTailscaleCertLater swaps the
    // renewed cert into the live server (setSecureContext), no restart.
    console.log(`[Echo CAT] Using cached Tailscale cert (expires ${cached.validTo.toISOString().slice(0,10)}, ${Math.floor(cached.daysLeft)} days left)`);
    return { cert: cached.cert, key: cached.key, tailscaleIssued: true };
  }

  const certPath = path.join(certDir, 'remote-cert.pem');
  const keyPath = path.join(certDir, 'remote-key.pem');
  // A key written before the 0600 rule (any earlier version) is tightened here.
  SecretFile.tightenSecretFile(keyPath);
  const { ipAddresses, dnsNames } = gatherCertSanTargets();

  // Cached cert is acceptable iff it exists, is < 1 year old, AND
  // its SAN already covers every current IP and DNS name. If a new
  // interface came up (Tailscale brought online after first launch)
  // or the machine's hostname changed, the cert won't cover the new
  // identity and iOS will hostname-mismatch reject. Regenerate.
  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    try {
      const stat = fs.statSync(certPath);
      const ageMs = Date.now() - stat.mtimeMs;
      if (ageMs < 365 * 24 * 60 * 60 * 1000) {
        const certPem = fs.readFileSync(certPath, 'utf8');
        const keyPem = fs.readFileSync(keyPath, 'utf8');
        let sanIps = new Set();
        let sanDns = new Set();
        try {
          const x509 = new crypto.X509Certificate(certPem);
          const san = x509.subjectAltName || '';
          // Format: "IP Address:127.0.0.1, DNS:host.local, ..."
          for (const piece of san.split(',')) {
            const t = piece.trim();
            const ipM = t.match(/^IP Address:([\d.]+)$/);
            if (ipM) sanIps.add(ipM[1]);
            const dnsM = t.match(/^DNS:(.+)$/);
            if (dnsM) sanDns.add(dnsM[1]);
          }
        } catch {}
        // Phase 1 (cert-pin-spki-migration): judge the cached cert against
        // what we SERVE OR ADVERTISE, not against every interface the
        // machine happens to have. A Docker bridge or VPN adapter must not
        // invalidate every pairing; a stale Tailscale MagicDNS name (the
        // tailnet-rename case the old eagerness existed for) still must.
        const required = (opts.requiredSan)
          ? opts.requiredSan
          : CertSanPolicy.requiredSanSet({ advertisedIps: ipAddresses, hostname: null, tailscaleHostname: null });
        if (!opts.requiredSan) {
          // No caller-supplied advertise surface: preserve the legacy DNS
          // requirements from the gathered list so hostname/tailscale
          // changes still regenerate even on this fallback path.
          for (const d of dnsNames) required.dns.add(d);
        }
        const gaps = CertSanPolicy.certCoverageGaps({ sanIps, sanDns, required });
        if (!gaps.regen) {
          return { cert: certPem, key: keyPem };
        }
        console.log(`[Echo CAT] Cached TLS cert missing REQUIRED SAN entries (ips=${gaps.missingIps.join(',')||'-'} dns=${gaps.missingDns.join(',')||'-'}) — regenerating.`);
      }
    } catch {}
  }

  try {
    // Phase 2a (cert-pin-spki-migration): the KEYPAIR persists across
    // reissues. A cert regeneration used to mint a fresh keypair, changing
    // the server's cryptographic identity along with its wrapper — once
    // phones pin the SPKI, reusing the key makes cert rotation invisible
    // to every pairing. A new keypair happens only on genuine first run or
    // when the key file is gone (a user-initiated reset).
    let publicKey, privateKey;
    let reusedKey = false;
    try {
      if (fs.existsSync(keyPath)) {
        const keyPem = fs.readFileSync(keyPath, 'utf8');
        const priv = crypto.createPrivateKey(keyPem);
        publicKey = crypto.createPublicKey(priv).export({ type: 'spki', format: 'der' });
        privateKey = keyPem;
        reusedKey = true;
        console.log('[Echo CAT] Reissuing TLS cert with the PERSISTED keypair — SPKI pin unchanged.');
      }
    } catch (e) {
      console.warn('[Echo CAT] Could not reuse persisted key (' + e.message + ') — generating fresh.');
      publicKey = null;
    }
    if (!publicKey) {
      const kp = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'der' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      publicKey = kp.publicKey;
      privateKey = kp.privateKey;
    }

    // Build X.509 v3 self-signed certificate in DER
    const serialNumber = derInt(crypto.randomBytes(8));

    // SHA-256 with RSA OID
    const sha256WithRsa = derSeq([derOid('2a864886f70d01010b'), Buffer.from([0x05, 0x00])]);

    // Issuer/Subject: CN=ECHOCAT, O=POTACAT
    const cn = derSeq([derOid('550403'), derUtf8('ECHOCAT')]);
    const org = derSeq([derOid('55040a'), derUtf8('POTACAT')]);
    const issuer = derSeq([derSet([cn]), derSet([org])]);

    // Validity: now to +1 year
    const notBefore = new Date();
    const notAfter = new Date(notBefore.getTime() + 365 * 24 * 60 * 60 * 1000);
    const validity = derSeq([derGeneralizedTime(notBefore), derGeneralizedTime(notAfter)]);

    // SAN entries: every IPv4 + every hostname iOS might use to
    // reach this server. Reuses the gathered list from above so the
    // cache-coverage check and the freshly-generated cert can never
    // disagree about what's covered.
    const sanEntries = [
      ...ipAddresses.map(ip => {
        const parts = ip.split('.').map(Number);
        // GeneralName [7] iPAddress, 4 bytes
        return Buffer.concat([Buffer.from([0x87, 4]), Buffer.from(parts)]);
      }),
      ...dnsNames.map(name => {
        const buf = Buffer.from(name, 'ascii');
        // GeneralName [2] dNSName, primitive context-specific
        return Buffer.concat([Buffer.from([0x82, buf.length]), buf]);
      }),
    ];
    const sanValue = derSeq(sanEntries);
    // SAN extension OID: 2.5.29.17
    const sanExt = derSeq([
      derOid('551d11'),
      derOctetString(sanValue),
    ]);

    // Basic Constraints: CA=TRUE — required for iOS Certificate Trust Settings
    const basicConstraints = derSeq([
      derOid('551d13'),
      Buffer.from([0x01, 0x01, 0xff]), // critical=true
      derOctetString(derSeq([Buffer.from([0x01, 0x01, 0xff])])), // cA=TRUE
    ]);

    // Key Usage: digitalSignature (bit 0) — required by iOS/Safari
    // Bit string: 0x05 = 5 unused bits, 0x80 = digitalSignature (bit 0 set)
    const keyUsage = derSeq([
      derOid('551d0f'),
      Buffer.from([0x01, 0x01, 0xff]), // critical=true
      derOctetString(Buffer.concat([Buffer.from([0x03, 0x02, 0x05, 0x80])])),
    ]);

    // Extended Key Usage: serverAuth (1.3.6.1.5.5.7.3.1) — required by iOS
    const ekuServerAuth = derOid('2b06010505070301');
    const extKeyUsage = derSeq([
      derOid('551d25'),
      derOctetString(derSeq([ekuServerAuth])),
    ]);

    const extensions = derExplicit(3, derSeq([basicConstraints, keyUsage, extKeyUsage, sanExt]));

    // TBS (to-be-signed) certificate
    const version = derExplicit(0, derInt(Buffer.from([0x02]))); // v3
    const tbsCert = derSeq([
      version,
      serialNumber,
      sha256WithRsa,
      issuer,
      validity,
      issuer, // subject = issuer (self-signed)
      publicKey, // already DER-encoded SubjectPublicKeyInfo
      extensions,
    ]);

    // Sign TBS with private key
    const signer = crypto.createSign('SHA256');
    signer.update(tbsCert);
    const signature = signer.sign(privateKey);

    // Build final certificate
    const cert = derSeq([
      tbsCert,
      sha256WithRsa,
      derBitString(signature),
    ]);

    // PEM encode
    const certPem = '-----BEGIN CERTIFICATE-----\n' +
      cert.toString('base64').match(/.{1,64}/g).join('\n') +
      '\n-----END CERTIFICATE-----\n';

    // Save to disk
    fs.writeFileSync(certPath, certPem);
    SecretFile.writeSecretFile(keyPath, privateKey);

    const sanSummary = [
      ...ipAddresses.map(ip => `IP:${ip}`),
      ...dnsNames.map(d => `DNS:${d}`),
    ].join(', ');
    console.log(`[Echo CAT] Generated self-signed TLS certificate (SAN: ${sanSummary})`);
    return { cert: certPem, key: privateKey };
  } catch (err) {
    // console only reaches a dev terminal. The caller decides what this
    // means (start() refuses plain HTTP behind the Cloud Tunnel) and puts
    // it in the log that bug reports carry — until 2026-09-17 the one line
    // explaining a dead tunnel origin was the one line nobody could see.
    if (typeof opts.onError === 'function') opts.onError(err);
    console.warn('[Echo CAT] Could not generate TLS cert:', err.message);
    return null;
  }
}

const MIME_TYPES = {
  '.html': 'text/html',
  '.js':   'application/javascript',
  '.css':  'text/css',
  '.png':  'image/png',
  '.svg':  'image/svg+xml',
};

// Only serve these files to the phone
const ALLOWED_FILES = new Set([
  'remote.html', 'remote.js', 'remote.css', 'cq-target.js', 'jtcat-parser.js',
]);

// See RemoteServer.PUSH_LOG_EXCLUDED / _sendTo().
const PUSH_LOG_EXCLUDED = new Set([
  'tx-meter', 'smeter', 'swr', 'alc', 'power', 'signal', 'jtcat-spectrum', 'scope-frame',
  'fwd-power', 'swr-ratio', // the Flex TX-bridge meters: gated in main, still a stream
]);

// Messages that mean a device is OPERATING the station (it becomes the actor:
// forwarded QSOs and log errors go to it). Subscriptions, pings and reads are not.
const ACTOR_TYPES = /^(tune|set-|ptt|estop|swap-vfo|switch-rig|rig-control|jtcat-(?!spectrum-subscribe)|cw-|paddle|log-qso|update-qso|delete-qso|sstv-(open|photo|stop|halt-tx)|js8-send|voice-macro-play|freedv-)/;
// Messages that would key the radio (refused while ANOTHER device transmits).
// voice-macro-play-audio: a base64 m4a of about two minutes. Recordings are
// 5–30 s (50–300 KB); this bounds what a device can make the shack decode.
const { VOICE_PLAY_AUDIO_MAX } = WsLimits;
const TX_TYPES = (m) => m && (m.type === 'paddle' && m.state
  || m.type === 'cw-key' && m.down
  || m.type === 'cw-text' || m.type === 'voice-macro-play' || m.type === 'voice-macro-play-audio' || m.type === 'sstv-photo'
  || m.type === 'jtcat-call-cq' || m.type === 'jtcat-reply' || m.type === 'jtcat-tune-toggle'
  || (m.type === 'jtcat-enable-tx' && m.enabled)
  || (m.type === 'ptt' && m.state));
// The actions other connected devices are told about (client-action).
const NOTED_ACTIONS = new Set(['tune', 'set-mode', 'switch-rig', 'jtcat-start', 'jtcat-stop', 'jtcat-call-cq', 'jtcat-reply', 'cw-text', 'sstv-photo']);

class RemoteServer extends EventEmitter {
  /** Message types kept OUT of the per-push connect-window log in _sendTo().
   *  High-rate streams (meters, WebRTC signalling) that are always tiny and
   *  can never be the 1009 offender that log window exists to find — but which
   *  crowd real CAT history out of the 600-line ring. See _sendTo() for the
   *  full rationale. */
  static get PUSH_LOG_EXCLUDED() {
    return PUSH_LOG_EXCLUDED;
  }

  constructor() {
    super();
    this._httpServer = null;
    this._wss = null;
    this._client = null;       // the PRIMARY authenticated WebSocket (most recent)
    // Desktop-to-desktop Phase C (docs/remote-desktop-parity-spec.md): with
    // multi-client on, the owner's own devices (paired / token, never a Guest
    // Pass) stay connected together instead of displacing each other.
    // _clients holds every authenticated socket; _client stays the primary so
    // every single-client path keeps working; broadcasts go to all.
    this._multiClient = false;
    this._clients = new Set();
    this._clientSeq = 0;
    this._pttOwnerWs = null;   // who is holding PTT (only they can release it)
    this._cwOwnerWs = null;    // who keyed CW last (released if they leave)
    this._actorWs = null;      // who last OPERATED (gets forwarded QSOs, log errors)
    this._requestWs = null;    // whose message is being handled (gets the reply)
    this._audioWs = null;      // who has the audio link (last to ask wins)
    this._lastActionNote = new Map(); // ws -> ms, throttles client-action toasts
    this._cwKeyDown = false;   // the shack's CW keyer state (key events)
    this._cwLastKeyAt = 0;     // last key-down, for "is someone mid-CW"
    this._jtcatWs = null;      // who started FT8 here (gets jtcat-owner 'shack')
    this._recentClientDisconnects = []; // ms timestamps, pruned to 1h (bug report)
    this._port = 7300;
    this._token = null;
    // Server version string sent in `hello`. Caller (main.js) populates
    // this from package.json before calling start(); leaving it empty
    // does not break the handshake — the field is optional.
    this._serverVersion = '';
    // Mobile-app pairing state. `_pairingTokens` is the in-memory store
    // of one-time tokens minted via createPairingToken(); each expires
    // PAIRING_TOKEN_TTL_MS after creation. `_pairedDevices` is the
    // long-lived list of devices that have completed pairing — caller
    // (main.js) hydrates from settings.json on start and saves back
    // when the `paired-devices-changed` event fires.
    this._pairingTokens = new Map();
    this._pairedDevices = [];
    // Two-step pairing (lib/pair-confirm.js): devices minted by an /api/pair
    // that asked to confirm, waiting for /api/pair-confirm. Not saved yet.
    this._heldPairs = new PairConfirm.HeldPairs();
    this._heldTokenEntries = new Map(); // pairing token -> entry, while its pairing is held
    // Persistent share-link store (new in v1.9). Unlike _pairingTokens
    // (in-memory, 5-min TTL, intended for in-person QR scans), pair
    // links live on disk so the operator can email a recipient a link
    // and have it work after a desktop restart. Operator picks the
    // TTL (1h / 24h / 7d / 30d) at creation; redemption goes through
    // the same /api/pair endpoint that handles QR tokens. Hydrated by
    // main.js from settings.pendingPairLinks at startup; persisted on
    // 'pending-pair-links-changed'. See docs/remote-desktop-plan.md
    // > "Share-link (QR + URL + email)".
    this._pendingPairLinks = [];
    // Active rig model on the shack (e.g. "Flex 8600M", "FTDX10").
    // main.js calls setRigModel() whenever the user switches rigs in
    // settings. Surfaced over the wire in the server `hello` so POTACAT
    // desktop clients can show which rig each paired shack is wired to
    // in the Remote Radios panel — useful when the operator has two
    // shacks paired and needs to tell them apart.
    this._rigModel = '';
    this._pttSafetyTimer = null;
    this._pttSafetyTimeout = 180; // seconds
    this._pttActive = false;
    this._lastTuneTime = 0;
    this._lastFilterTime = 0;
    this._lastSpots = [];
    this._radioStatus = { freq: 0, mode: '', catConnected: false, txState: false };
    // Match-based freq suppression. After the client tunes, replace freq in
    // outgoing status payloads with the client's own target UNTIL the rig's
    // polled freq matches that target (within 25 Hz) — or a 3 s hard timeout
    // fires as a safety net. A fixed time window wasn't enough (W8IJW v1.7.2
    // re-report 2026-05-24): if the rig hadn't physically caught up by the
    // timer's end the next polled value still landed stale and snapped the
    // dial backwards. The rest of the status snapshot still flows live —
    // only freq is rewritten.
    this._postTuneFreqTarget = 0;    // Hz target (0 = not armed)
    this._postTuneFreqDeadline = 0;  // hard-timeout fallback
    this._sessionContacts = [];
    this._contactNr = 0;
    this._activatorState = null;
    // #146: open questions 'move the radio for this activation?' by id -> {ws, want, rigIds, createdAt}.
    this._tuneAsks = new Map();
    this._tuneAskSeq = 0;
    this._workedParks = null;
    this._workedQsos = null;
    this._remoteSettings = {};
    this._jtcatUltracatState = null; // last ULTRACAT / Full Auto CQ state (replayed on connect)
    this._jtcatChaseTarget = null;   // last chase-target {tag} (replayed on connect)
    this._colorblindMode = false;
    // VFO lock — blocks tune requests from ECHOCAT clients; kept in sync with
    // main.js's _vfoLocked via setVfoLocked() + 'vfo-set-lock' emit.
    this._vfoLocked = false;
    this._directoryData = { nets: [], swl: [] };
    this._donorCallsigns = [];
    // JTCAT state
    this._jtcatState = null;
    this._jtcatQsoState = null;
    this._jtcatQsoShown = null; // { call, phase } held for clients without jtcat-qso-logged (lib/jtcat-qso-view.js)
    this._jtcatTxStatus = null;
    this._jtcatDecodeBuffer = [];
    this._jtcatWsprSpots = null;       // latest WSPR spot batch (replay on reconnect)
    this._jtcatWsprBeaconState = null; // latest authoritative beacon on/off
    this._jtcatPskTail = '';           // rolling PSK31 RX text (replay on reconnect)
    this._jtcatPskMeta = null;         // last {freqHz,snrDb,metric} for the replay
    this._jtcatJttyRecent = [];        // last JTTY message updates by id (replay on reconnect)
    this._jtcatJttyEpoch = 0;          // the engine those rows came from; a new epoch empties them
    this.running = false;
    // CW Keyer
    this._cwKeyer = null;
    this._cwPlayout = null; // replays a client's keyed elements (cw-key), see lib/cw-key-playout.js
    this._cwKeyerOutput = null; // callback: ({ down, timestamp }) => void
    this._cwEnabled = false;
    this._cwWpm = 20;
    this._cwMode = 'iambicB';
    this._cwPaddleWatchdog = null; // safety: force paddle release if keyup lost over WS
    this._cwPaddleHoldAware = false; // client repeats a held contact (see _armCwPaddleWatchdog)
    this._cwPaddleAvailable = true; // false when DTR keying is unavailable AND no fallback (Linux cdc_acm + no pyserial)
    this._cwPaddleUnavailableReason = null;
    this._basePath = null;     // resolved path to renderer/ directory
    this._cachedInlinedHtml = null;
    // Local listener outcome — see serverState(). The tunnel forwards to
    // this port, so main.js needs to know when it is NOT bound or NOT TLS.
    this._bindFailed = false;
    this._tlsFailed = false;
    this._lastServerError = '';
    this._bindRetryTimer = null;
    // POTACAT Cloud Tunnel exposure flag. True means this server is
    // currently reachable from the public internet via
    // <callsign>.potacat.com → cloudflared → us. In that state the
    // LAN-only auto-auth policy is unsafe (the FCC ULS callsign list
    // is public and the subdomain is enumerable), so we force every
    // new connection to present a paired-device token or a Guest
    // Pass code before it can drive the rig. Toggled by main.js via
    // setTunnelExposed() in response to cloud-tunnel.js state changes.
    this._tunnelExposed = false;
    // A connection that has not signed in (or, with no token required, has not
    // said hello) within this long is told auth-fail Timeout and closed.
    this._authTimeoutMs = 10000;
    // Alternate hostnames a paired phone can dial when the primary LAN
    // host stops responding. Source of truth lives in main.js (which
    // owns Tailscale + Cloud-Tunnel state); RemoteServer just stashes
    // the last-known values so they ride the auth-ok payload + every
    // /api/pair* response without main.js having to thread them
    // through each call site. Updated via setAltHosts().
    this._altHosts = { tsHost: '', tsIp: '', cloudHost: '' };
    // save-settings keys a device sent that are not device-writable; each
    // name is logged once per run (lib/device-settings.js).
    this._refusedSettingKeys = new Set();
    // In-flight tap-to-pair request (Part A). Holds the modal/popout
    // state for the single approve-or-deny window currently open, so
    // we can refuse concurrent requests with 503 pair_request_busy.
    this._pendingPairRequest = null;
    // Resolved tap-to-pair outcomes, keyed by requestId, kept ~2 min.
    // iOS retires idle sockets faster than a human clicks Approve, so
    // the held response is often dead by the time the operator acts —
    // the phone re-POSTs with the same requestId and collects the
    // outcome from here instead of opening a brand-new request.
    this._recentPairResults = new Map();
    // Owner-controlled gate. Defaults to allowed; main.js calls
    // setAllowPairRequests(false) when the operator turns the
    // Settings toggle off. Independent of the tunnel-exposed
    // refusal, which is always enforced.
    this._allowPairRequests = true;
    // ECHOCAT Web over POTACAT Cloud (lib/echocat-web-gate.js).
    // _passGateSessions: Guest Pass sessions a browser signed in with
    // through POST /api/pass-gate (sessionId -> {code, expiresAt}); the
    // HTTP gate and the WS cookie branch both consult it. A miss after a
    // desktop restart is re-validated with the cloud (_revalidatePassCookie)
    // and negative answers are remembered briefly (_passGateDenied) so a
    // stale cookie cannot turn every page load into a cloud round trip.
    // _tunnelPostLimiter throttles the tunnel-open POSTs by visitor IP —
    // the cloud only ever sees the DESKTOP's IP on validate-session, so
    // this is the one place a pass-code scanner can be slowed down.
    this._passGateSessions = new Map();
    this._passGateDenied = new Map();
    this._tunnelPostLimiter = new WebGate.FailureRateLimiter();
  }

  /** Owner-controlled gate on /api/pair-request. */
  setAllowPairRequests(enabled) {
    const next = !!enabled;
    if (next === this._allowPairRequests) return;
    this._allowPairRequests = next;
    this._republishMdnsIfRunning();
  }

  /**
   * Simpler pairing: what the mDNS advert says beyond the basics,
   * { pairingOpen, cloudDeviceId }. Republishes only when it changes.
   */
  setAdvertState(next) {
    const n = { pairingOpen: !!(next && next.pairingOpen), cloudDeviceId: String((next && next.cloudDeviceId) || '') };
    const cur = this._advertState || {};
    if (cur.pairingOpen === n.pairingOpen && cur.cloudDeviceId === n.cloudDeviceId) return;
    this._advertState = n;
    this._republishMdnsIfRunning();
  }

  _republishMdnsIfRunning() {
    if (!this.running || !this._mdnsTlsCert) return;
    this._startMdns(this._mdnsTlsCert);
  }

  /**
   * Set the active rig model string advertised in `hello`. Called by
   * main.js whenever the user switches rigs. Empty string clears it
   * (no rig configured / headless / not yet connected).
   */
  setRigModel(model) {
    this._rigModel = String(model || '');
  }

  /**
   * Called by main.js when the operator clicks Approve in the
   * tap-to-pair popout. Mints a deviceToken, appends to
   * _pairedDevices, and resolves the held /api/pair-request HTTP
   * response with the PairResponse shape. Returns the new device
   * record for the audit log, or null if there's no matching
   * pending request (e.g. the user clicked Approve after the 60 s
   * timeout already fired).
   */
  approvePairRequest(requestId) {
    return this._resolvePairRequest(requestId, { approved: true });
  }

  /**
   * Called by main.js when the operator clicks Deny in the popout.
   * Resolves the held HTTP response with 403 pair_denied.
   */
  denyPairRequest(requestId) {
    return this._resolvePairRequest(requestId, { denied: true, reason: 'denied' });
  }

  _resolvePairRequest(requestId, decision) {
    const pending = this._pendingPairRequest;
    if (!pending || pending.requestId !== requestId || pending.resolved) return null;
    pending.resolved = true;
    if (pending.timer) clearTimeout(pending.timer);
    this._pendingPairRequest = null;
    const { res, deviceName, devicePlatform, addr } = pending;
    if (decision.approved) {
      const device = this.mintPairedDevice({ deviceName, devicePlatform });
      let fingerprint = '';
      try {
        if (this._tlsCertPem) {
          const x509 = new crypto.X509Certificate(this._tlsCertPem);
          fingerprint = x509.fingerprint256 || '';
        }
      } catch {}
      const payload = {
        deviceToken: device.token,
        deviceId: device.id,
        fingerprint,
        protocolVersion: protocol.PROTOCOL_VERSION,
        serverVersion: this._serverVersion || '',
        tsHost: this._altHosts.tsHost,
        tsIp: this._altHosts.tsIp,
        cloudHost: this._altHosts.cloudHost,
        tsCertPublic: !!this._tlsCertPublic,
      };
      // The held socket is often DEAD by now (iOS retires idle
      // connections faster than a human clicks Approve; flaky LAN
      // bridges drop the long-poll too — K6RBJ 2026-06-12). The write
      // below silently no-ops in that case, which used to ORPHAN the
      // freshly minted credentials. Keep the outcome retrievable for
      // 2 minutes: a same-requestId re-POST of /api/pair-request
      // collects it instead of opening a new request.
      this._storePairResult(requestId, 200, payload);
      try {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      } catch {} // client may have disconnected
      const fpPreview = fingerprint ? fingerprint.slice(0, 16) + '…' : '(no cert)';
      this.emit('log', `[Pair-Request] APPROVED ${deviceName} (${device.id}) from ${addr} fp=${fpPreview}`);
      this.emit('pair-request-resolved', { requestId, approved: true, deviceId: device.id });
      return device;
    } else {
      const reason = decision.reason || 'denied';
      const body = {
        error: 'pair_denied',
        message: reason === 'timeout'
          ? 'The owner didn\'t respond within 60 seconds. Try again or use the QR pairing flow.'
          : 'The owner denied the pair request.',
        reason,
      };
      this._storePairResult(requestId, 403, body);
      try {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      } catch {}
      this.emit('log', `[Pair-Request] DENIED ${deviceName} from ${addr} reason=${reason}`);
      this.emit('pair-request-resolved', { requestId, approved: false, reason });
      return null;
    }
  }

  _storePairResult(requestId, status, body) {
    // Sweep expired entries while we're here — the map only ever holds
    // a handful of rows (one per Approve/Deny in the last 2 minutes).
    const now = Date.now();
    for (const [id, r] of this._recentPairResults) {
      if (now > r.expiresAt) this._recentPairResults.delete(id);
    }
    this._recentPairResults.set(requestId, {
      status, body: JSON.stringify(body), expiresAt: now + 120_000,
    });
  }

  /** Consume (single-use) a recently resolved pair-request outcome. */
  _takeRecentPairResult(requestId) {
    const r = this._recentPairResults.get(requestId);
    if (!r) return null;
    this._recentPairResults.delete(requestId);
    if (Date.now() > r.expiresAt) return null;
    return r;
  }

  /**
   * Update the optional alternate hostnames advertised in auth-ok,
   * QR payloads, and /api/pair* responses. main.js calls this:
   *   - on startup once the Tailscale + Cloud-Tunnel state is known,
   *   - whenever cloud-tunnel emits 'change',
   *   - on the periodic tailscaleStatus() refresh.
   *
   * Idempotent: a call with the same shape doesn't broadcast. When
   * the values change AND a client is connected, pushes a typed
   * 'alt-hosts' message so already-connected phones pick up the new
   * fallback host without reconnecting.
   */
  setAltHosts({ tsHost, tsIp, cloudHost } = {}) {
    const next = {
      tsHost: String(tsHost || ''),
      tsIp: String(tsIp || ''),
      cloudHost: String(cloudHost || ''),
    };
    if (next.tsHost === this._altHosts.tsHost
      && next.tsIp === this._altHosts.tsIp
      && next.cloudHost === this._altHosts.cloudHost) {
      return;
    }
    this._altHosts = next;
    if (this._client && this._client.readyState === WebSocket.OPEN && this._client._authenticated) {
      // tsCertPublic + fingerprint ride along so a client learning a NEW
      // tsHost mid-session also learns how to trust it (public cert → plain
      // TLS; self-signed → pin this fingerprint). LZ3AW 2026-08-03.
      this._sendToAll({
        type: 'alt-hosts',
        tsHost: next.tsHost,
        tsIp: next.tsIp,
        cloudHost: next.cloudHost,
        tsCertPublic: !!this._tlsCertPublic,
        fingerprint: this._certFingerprint(), spki: this.certSpkiPin(),
      });
    }
  }

  getAltHosts() {
    return {
      tsHost: this._altHosts.tsHost,
      // Raw tailnet address. tsHost is a MagicDNS name and only resolves
      // on a phone whose Tailscale app is serving tailnet DNS; this one
      // needs no DNS at all, and pinned dials skip hostname verification
      // so it validates identically. See the mobile pairingUri.tsIp note.
      tsIp: this._altHosts.tsIp,
      cloudHost: this._altHosts.cloudHost,
      tsCertPublic: !!this._tlsCertPublic,
    };
  }

  /** SHA-256 fingerprint of the cert this server is currently presenting,
   *  colon-hex ('' when serving plain HTTP). Cached — auth-ok is hot. */
  _certFingerprint() {
    if (!this._tlsCertPem) return '';
    if (this._tlsFingerprintCache != null) return this._tlsFingerprintCache;
    try {
      this._tlsFingerprintCache = new crypto.X509Certificate(this._tlsCertPem).fingerprint256 || '';
    } catch {
      this._tlsFingerprintCache = '';
    }
    return this._tlsFingerprintCache;
  }


  /**
   * Mark whether POTACAT Cloud Tunnel is currently publishing this
   * server on the public internet. When true, the LAN-only auto-auth
   * policy is disabled and every new WS connection must present either
   * a paired-device token (minted via /api/pair) or a valid Guest Pass
   * code before being treated as authenticated. The auth message
   * handler at the bottom of _handleMessage already accepts both
   * credentials — this flag only affects the gate in _handleConnection.
   *
   * Idempotent. Currently-connected clients are NOT kicked on a
   * false→true transition (they authenticated under the prior policy
   * and are presumed to be on the local LAN); restart the ECHOCAT
   * server to force a fleet-wide re-auth. A warning is logged so the
   * operator can see the policy change in the log pane.
   *
   * Called by main.js from the cloudTunnel 'change' event and from
   * the post-start sync after connectRemote().
   */
  setTunnelExposed(exposed) {
    const next = !!exposed;
    if (next === this._tunnelExposed) return;
    this._tunnelExposed = next;
    if (next) {
      this.emit('log', '[remote] Cloud Tunnel is now exposing this server publicly — new connections require paired-device or Guest Pass auth.');
      if (this.running && !this._https) {
        // The tunnel was switched on over a plain-HTTP fallback: every
        // remote request will 502. Keep serving the LAN, but say so and
        // let the origin check turn the tunnel card amber.
        this._lastServerError = 'The Cloud Tunnel is on, but this server is running WITHOUT TLS (the certificate could not be created at start). Remote connections will fail with a 502 until POTACAT is restarted with a working certificate.';
        this.emit('log', '[remote] WARN: ' + this._lastServerError);
        this._emitServerState();
      }
      if (this._client && !this._client._pairedDevice) {
        this.emit('log', '[remote] WARN: a client is currently connected under the prior local-trust policy. It remains connected for this session; restart ECHOCAT to force re-auth.');
      }
    } else {
      this.emit('log', '[remote] Cloud Tunnel disabled — auth policy reverts to the configured requireToken setting.');
    }
  }

  start(port, token, opts = {}) {
    this._port = port || 7300;
    this._token = token;
    this._requireToken = opts.requireToken === true; // default false — match UI checkbox
    // Caller (main.js) reads the current cloud-tunnel state and passes
    // it in here so the flag is set BEFORE the listener accepts any
    // connections. Runtime toggles go through setTunnelExposed().
    this._tunnelExposed = opts.tunnelExposed === true;
    this._pttSafetyTimeout = opts.pttSafetyTimeout || 180;
    // Where the listener binds (lib/remote-access.js): 0.0.0.0 = the LAN,
    // the tailnet and the Cloud Tunnel; 127.0.0.1 = Cloud only, because
    // cloudflared's ingress is https://localhost:<port> and nothing else
    // should be able to knock. mDNS only advertises what the LAN can reach.
    this._host = (typeof opts.host === 'string' && opts.host) ? opts.host : '0.0.0.0';
    this._mdnsEnabled = opts.mdns !== false;
    this._https = false;

    // Resolve renderer directory (works in dev and packaged builds)
    this._basePath = opts.rendererPath || path.join(__dirname, '..', 'renderer');

    const handler = (req, res) => {
      this._handleHttpRequest(req, res).catch((err) => {
        const msg = `HTTP handler failed for ${req.method} ${req.url}: ${err && err.message ? err.message : err}`;
        console.error('[Echo CAT]', msg);
        this.emit('log', msg);
        try {
          if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('ECHOCAT 500');
        } catch {}
      });
    };

    // Try HTTPS first (required for getUserMedia on mobile browsers)
    const certDir = opts.certDir || path.join(__dirname, '..');
    let requiredSan = null;
    try {
      const ts = tailscaleStatus();
      requiredSan = CertSanPolicy.requiredSanSet({
        advertisedIps: RemoteServer.getLocalIPs().map((x) => x.address),
        hostname: os.hostname(),
        tailscaleHostname: ts && ts.hostname,
      });
    } catch { /* fall back to the legacy in-function required set */ }
    let tlsError = null;
    const tlsCert = getOrCreateTlsCert(certDir, {
      userCertPath: opts.userCertPath,
      userKeyPath: opts.userKeyPath,
      requiredSan,
      onError: (err) => { tlsError = err; },
    });

    this._bindFailed = false;
    this._tlsFailed = false;
    this._lastServerError = '';
    if (!tlsCert) {
      // No certificate. Behind the Cloud Tunnel that is fatal, not a
      // fallback: the ingress speaks HTTPS to this port, so a plain-HTTP
      // listener answers every remote request with a 502 while the app
      // shows "Live" (K5AWJ 2026-09-17). Refuse to bind and say why. On a
      // LAN-only station plain HTTP still lets a browser in (without the
      // microphone), so it is allowed there — but no longer silently.
      const why = tlsError && tlsError.message ? tlsError.message : 'unknown error';
      this._tlsFailed = true;
      if (this._tunnelExposed) {
        this._lastServerError = `ECHOCAT server NOT started: could not create its TLS certificate (${why}). The Cloud Tunnel requires HTTPS, so serving plain HTTP would only turn every remote connection into a 502. Restart POTACAT; if this repeats, send a bug report.`;
        console.error('[Echo CAT]', this._lastServerError);
        this.emit('log', this._lastServerError);
        this._emitServerState();
        return;
      }
      this._lastServerError = `Could not create the TLS certificate (${why}) — serving plain HTTP. Phone microphone audio will NOT work, and the Cloud Tunnel cannot be used until this is fixed. Restart POTACAT; if this repeats, send a bug report.`;
      console.warn('[Echo CAT]', this._lastServerError);
      this.emit('log', this._lastServerError);
    }

    if (tlsCert) {
      this._httpServer = https.createServer({ cert: tlsCert.cert, key: tlsCert.key }, handler);
      this._https = true;
      // Stash for the pairing endpoint and the mDNS TXT record so we
      // don't have to re-read it from disk on every fingerprint query.
      this._tlsCertPem = tlsCert.cert;
      // Cert provenance — LZ3AW 2026-08-03: mobile needs to know whether the
      // served cert validates publicly (Tailscale-issued LE → dial tsHost with
      // standard TLS, no pin) or is self-signed (pin the fingerprint). This
      // flag was computed by getOrCreateTlsCert all along and then discarded.
      // Deliberately NOT set for userProvided certs — we can't verify a
      // user-supplied cert chains to a public CA, and a wrong `true` sends
      // clients into a validation dead end. Rides auth-ok, alt-hosts, the
      // pair responses, and the pairing QR as `tsCertPublic`.
      this._tlsCertPublic = tlsCert.tailscaleIssued === true;
      this._tlsFingerprintCache = null; // invalidated with the cert itself
      if (tlsCert.tailscaleIssued) this._renewTailscaleCertLater(certDir);
    } else {
      this._httpServer = http.createServer(handler);
      this._tlsCertPem = null;
      this._tlsCertPublic = false;
      this._tlsFingerprintCache = null;
    }

    // perMessageDeflate compresses individual frames on the wire. Walt
    // KK4DF v1.5.19: iOS RN client closes with code=1009 ("Message Too
    // Big") and bufferedAmount=0 within ~70 ms of connect even though
    // worked-qsos is skipped — meaning some other message in the initial
    // burst exceeds the phone's limit. auth-ok with the full settings
    // object (sstvTemplates, customCatButtons, remoteCwMacros) is the
    // prime suspect on accounts with rich settings. Enabling deflate
    // typically halves big-JSON wire size and can drop a borderline
    // message back under the iOS WebSocket threshold. The serverNoContext
    // -Takeover + clientNoContextTakeover defaults keep per-connection
    // memory small, which matters on RPi-class hosts.
    this._wss = new WebSocket.Server({
      server: this._httpServer,
      // Refused at the upgrade, before any frame: a browser page that is not
      // ours, and a public source with no token to ask for (_verifyUpgrade).
      verifyClient: (info, cb) => this._verifyUpgrade(info, cb),
      // ws closes a socket with 1009 on a larger frame, before buffering it
      // (after inflation when compressed). 16 MiB, about 4x the largest real
      // frame (lib/ws-limits.js). ws's own default is 100 MiB.
      maxPayload: WsLimits.WS_MAX_PAYLOAD,
      perMessageDeflate: {
        zlibDeflateOptions: { level: 6 },
        threshold: 1024,          // don't bother compressing tiny frames
        serverNoContextTakeover: true,
        clientNoContextTakeover: true,
      },
    });
    // ws re-emits the HTTP server's 'error' on the WebSocketServer. With no
    // listener there, a busy port threw an unhandled 'error' — so the
    // careful EADDRINUSE retry below never got to run: the app died with a
    // fatal-error dialog instead. The HTTP server's own handler owns it.
    this._wss.on('error', () => {});
    this._wss.on('connection', (ws, req) => {
      this._handleConnection(ws, req);
    });

    // Track open sockets so we can destroy them on stop()
    this._sockets = new Set();
    this._httpServer.on('connection', (socket) => {
      this._sockets.add(socket);
      socket.on('close', () => this._sockets.delete(socket));
      // Reachability trace: a raw TCP socket reached us (fires BEFORE TLS). With
      // the tls/clientError handlers below, one reproduction distinguishes the
      // three failure modes of a "discovered" phone that won't connect: this
      // line absent → it never reached us (firewall / wrong IP / not same L2);
      // this line + a TLS error → cert rejected; this line + "New connection
      // from" → it actually connected. Sockets are long-lived, so this is not
      // per-message noise.
      this.emit('log', `socket connect from ${socket.remoteAddress || '?'}`);
    });
    this._httpServer.on('secureConnection', (socket) => {
      this._sockets.add(socket);
      socket.on('close', () => this._sockets.delete(socket));
    });

    // TLS / socket error visibility. Without these, Node drops a failed
    // handshake SILENTLY — the WS 'connection' ("New connection from …") never
    // fires and the operator sees "nothing happens" (exactly the LAN-discovery
    // symptom). The common cause: the phone dials the LAN IP from the mDNS
    // record, but on a Tailscale host we present the Tailscale cert (name
    // *.ts.net), so a client that validates by name — i.e. isn't pinning the
    // advertised fingerprint — rejects it. These listeners only fire on errors,
    // so they add no steady-state noise; they're our only window into why a
    // discovered phone can't connect (cert vs. plain-HTTP vs. never-arrived).
    // Benign client-side closes — the phone opens probe sockets during the pair
    // handshake and resets them (the matching `[Pair-Request] socket closed by
    // client` line), and apps close on backgrounding. These are NOT failures;
    // logging them as "TLS handshake failed" cries wolf. Stay silent on them and
    // only surface genuine errors (real cert rejections, plain-HTTP, etc.).
    const _benignSocketClose = (err) => err && /^(ECONNRESET|EPIPE|ECONNABORTED|ETIMEDOUT)$/.test(err.code || '');
    if (this._https) {
      this._httpServer.on('tlsClientError', (err, socket) => {
        if (_benignSocketClose(err)) return;
        const ip = (socket && socket.remoteAddress) || '?';
        const why = (err && (err.code || err.message)) || 'unknown';
        const certHint = /SSL|CERT|ALERT|UNKNOWN_CA|BAD_CERT|HANDSHAKE/i.test(why)
          ? ' — client rejected our cert (not pinning the mDNS fingerprint, or name mismatch on the LAN IP)'
          : '';
        const msg = `TLS handshake failed from ${ip}: ${why}${certHint}`;
        console.warn('[Echo CAT]', msg);
        this.emit('log', msg);
      });
    }
    this._httpServer.on('clientError', (err, socket) => {
      if (_benignSocketClose(err)) {
        try { if (socket && !socket.destroyed) socket.destroy(); } catch {}
        return;
      }
      const ip = (socket && socket.remoteAddress) || '?';
      const why = (err && (err.code || err.message)) || 'unknown';
      // A plain-HTTP client hitting the HTTPS port lands here (HPE_INVALID_* /
      // 'http request') — worth surfacing so "I typed http:// not https://" is
      // obvious instead of silent.
      const httpHint = /HTTP|HPE_/i.test(why) && this._https
        ? ' — looks like a plain-HTTP request to the HTTPS port (use https://)'
        : '';
      console.warn('[Echo CAT]', `Client socket error from ${ip}: ${why}${httpHint}`);
      this.emit('log', `Client socket error from ${ip}: ${why}${httpHint}`);
      try { if (socket && !socket.destroyed) socket.destroy(); } catch {}
    });

    // EADDRINUSE retry loop. Common dev-mode case: a previous Electron
    // process didn't release the port before this one started (force-
    // kill, crash, fast restart, Windows TIME_WAIT). Rather than crash
    // the entire app via an uncaught EventEmitter 'error' throw, back
    // off and try again a few times. If we ultimately can't bind, log
    // it as a soft error and keep the rest of POTACAT running.
    // After the fast attempts it does NOT give up: a stale process usually
    // exits a minute or two later, and a station that lost that race used
    // to stay unreachable until someone restarted the app — with the tunnel
    // reporting healthy the whole time. Slow retries continue until the
    // port binds or stop() is called; 'server-state' carries the outcome
    // to main so the UI can show it instead of a green pill.
    const retry = Object.assign({ fastAttempts: 5, fastDelayMs: 800, slowDelayMs: 30000 }, opts.bindRetry || {});
    let _attempts = 0;
    const server = this._httpServer;
    // ONE 'listening' handler for the life of the server object. Passing a
    // callback to each listen() call registers another once-listener per
    // attempt, and every one of them fires on the attempt that succeeds.
    server.on('listening', () => {
      if (this._httpServer !== server) return;
      this.running = true;
      this._bindFailed = false;
      this._bindRetryTimer = null;
      const proto = this._https ? 'https' : 'http';
      this.emit('started', { port: this._port, https: this._https });
      const msg = `Server listening on ${proto}://${this._host}:${this._port}` +
        (this._host === '127.0.0.1' ? ' (Cloud only — closed to the local network)' : '') +
        (_attempts > 1 ? ` (after ${_attempts} attempts)` : '');
      console.log(`[Echo CAT] ${msg}`);
      this.emit('log', msg);
      this._emitServerState();
    });
    const _tryListen = () => {
      if (this._httpServer !== server) return; // stop() ran
      _attempts++;
      server.listen(this._port, this._host);
    };
    server.on('error', (err) => {
      if (this._httpServer !== server) return;
      const busy = err && err.code === 'EADDRINUSE';
      if (busy && _attempts < retry.fastAttempts) {
        const msg = `Port ${this._port} busy (attempt ${_attempts}/${retry.fastAttempts}); retrying in ${retry.fastDelayMs}ms…`;
        console.warn(`[Echo CAT] ${msg}`);
        this.emit('log', msg);
        // Node's http.Server doesn't reuse a server that errored on
        // listen; close it and listen again on the same object.
        this._bindRetryTimer = setTimeout(() => { try { server.close(); } catch {} _tryListen(); }, retry.fastDelayMs);
        return;
      }
      // Never re-emit as 'error' — no listener on the main side, and
      // EventEmitter would throw uncaughtException and kill POTACAT.
      const failMsg = busy
        ? `ECHOCAT server could not bind to port ${this._port} after ${_attempts} attempts. Another process is holding it — usually a POTACAT left over from before a restart. Close it or restart the computer; POTACAT keeps retrying every ${Math.round(retry.slowDelayMs / 1000)} s.`
        : `Server error: ${err && err.message ? err.message : err}`;
      const firstFailure = !this._bindFailed;
      this._bindFailed = true;
      this._lastServerError = failMsg;
      // The first failure is loud; the slow retries report every tenth
      // attempt (5 min at the default) so the log stays readable while a
      // long outage still leaves a trail.
      if (firstFailure || (_attempts - retry.fastAttempts) % 10 === 0) {
        console.error('[Echo CAT]', failMsg);
        this.emit('log', failMsg);
      }
      if (firstFailure) this._emitServerState();
      if (busy) {
        this._bindRetryTimer = setTimeout(() => { try { server.close(); } catch {} _tryListen(); }, retry.slowDelayMs);
      }
    });
    _tryListen();

    // mDNS / Bonjour advertisement so the mobile app can browse for
    // POTACAT desktops on the LAN without the user typing IP:port.
    // TXT record carries the version + cert fingerprint so the app
    // can show "POTACAT 1.5.13 — pin fingerprint AA:BB:..." before the
    // user accepts the pairing.
    this._startMdns(tlsCert);
  }

  // --- Mobile-app pairing ---

  /**
   * Mint a one-time pairing token. The token is what gets embedded in
   * the QR code shown on the desktop. Phone scans → POSTs to /api/pair
   * with the token → desktop verifies + mints a long-lived device token.
   *
   * Tokens auto-expire after PAIRING_TOKEN_TTL_MS. They are NOT
   * persisted to disk — if the desktop restarts, the user must
   * regenerate.
   */
  createPairingToken(opts = {}) {
    this._sweepExpiredPairingTokens();
    const token = crypto.randomBytes(32).toString('hex');
    // Per-token expiry. Default is the short PAIRING_TOKEN_TTL_MS
    // (5 min) for in-person QR scans. Friend-share callers pass a
    // longer ttlMs (typically 1 hour) so the recipient has time to
    // see the message and pair from elsewhere.
    const ttlMs = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : PAIRING_TOKEN_TTL_MS;
    const now = Date.now();
    const entry = {
      token,
      createdAt: now,
      expiresAt: now + ttlMs,
      deviceLabel: String(opts.deviceLabel || ''),
      // Simpler pairing: the "Pair my device" screen pairs the operator's
      // OWN phone, so its tokens mint a trusted, no-expiry device (as the
      // 24-hour owned link it replaces did).
      trusted: !!opts.trusted,
    };
    this._pairingTokens.set(token, entry);
    return token;
  }

  /** Is this pairing token still waiting to be redeemed (or held for a confirm)? */
  hasPairingToken(token) {
    this._sweepExpiredPairingTokens();
    const t = String(token || '');
    return this._pairingTokens.has(t) || this._heldTokenEntries.has(t);
  }

  /**
   * Revoke an unredeemed pairing token (the pairing screen closed or renewed).
   * A token held for a confirm is marked so a later release cannot bring it
   * back: no code outlives the screen that showed it.
   */
  revokePairingToken(token) {
    const t = String(token || '');
    const held = this._heldTokenEntries.get(t);
    if (held) held.revoked = true;
    return this._pairingTokens.delete(t) || !!held;
  }

  _sweepExpiredPairingTokens() {
    const now = Date.now();
    for (const [tok, entry] of this._pairingTokens) {
      const exp = entry.expiresAt || (entry.createdAt + PAIRING_TOKEN_TTL_MS);
      if (now > exp) {
        this._pairingTokens.delete(tok);
        this._recordExpiredToken(tok, exp);
      }
    }
  }

  // Small ring of recently-expired tokens so /api/pair can distinguish
  // "unknown token" (typo, regenerated, wrong QR) from "your token
  // expired N seconds ago, mint a new one". Cap at 16 — the absolute
  // worst case is a flurry of expired-token attempts after a tester
  // walks away for 10 minutes, and we only need a couple. Bounded so
  // an attacker can't flood it.
  _recordExpiredToken(tok, expiredAt) {
    if (!this._recentlyExpired) this._recentlyExpired = [];
    this._recentlyExpired.push({ tok, expiredAt });
    while (this._recentlyExpired.length > 16) this._recentlyExpired.shift();
  }

  _knownPairingToken(tok) {
    if (!tok) return false;
    if (this._pairingTokens.has(tok)) return true;
    if (!this._recentlyExpired) return false;
    return this._recentlyExpired.some(e => e.tok === tok);
  }

  /**
   * Redeem a pairing token, mint a long-lived device token, and add
   * the device to `_pairedDevices`. Returns the device record (with
   * its `token` so the phone can store it) on success, or null if the
   * pairing token is unknown or expired.
   *
   * Caller is expected to listen for the `paired-devices-changed`
   * event and persist the list to settings.json.
   */
  redeemPairingToken(pairingToken, opts = {}) {
    this._sweepExpiredPairingTokens();
    const entry = this._pairingTokens.get(pairingToken);
    if (!entry) return null;
    // Single-use: delete on redemption (a held pairing may give it back).
    this._pairingTokens.delete(pairingToken);
    const device = {
      id: crypto.randomBytes(8).toString('hex'),
      name: String(opts.deviceName || entry.deviceLabel || 'Unknown device'),
      platform: String(opts.devicePlatform || ''),
      token: crypto.randomBytes(32).toString('hex'),
      addedAt: new Date().toISOString(),
      lastSeen: null,
      // New in v1.9: trust tier fields. Pair-via-token defaults to guest
      // (sliding 180d expiry). The pair-link flow may pass opts.accountLinked
      // (Cloud-attested) or opts.trusted (pre-trusted by operator) to flag the
      // row as no-expiry at redemption time. See docs/remote-desktop-plan.md.
      expiresAt: (opts.expiresAt === null || entry.trusted) ? null
        : (typeof opts.expiresAt === 'number' ? opts.expiresAt : Date.now() + DEVICE_TOKEN_SLIDING_TTL_MS),
      accountLinked: !!opts.accountLinked,
      trusted: !!opts.trusted || !!entry.trusted,
    };
    const commit = (d) => {
      this._heldTokenEntries.delete(pairingToken);
      this._pairedDevices.push(d);
      this.emit('paired-devices-changed', this.listPairedDevices());
      // The pairing screen replaces a used code at once (lib/pairing-session.js).
      this.emit('pairing-token-redeemed', { token: pairingToken, deviceId: d.id, name: d.name });
    };
    if (opts.hold) {
      // Two-step pairing: nothing is saved and the code is not used up until
      // the phone confirms the fingerprint (lib/pair-confirm.js).
      this._heldTokenEntries.set(pairingToken, entry);
      this._heldPairs.hold(device, {
        onCommit: commit,
        onRelease: (d, reason) => {
          this._heldTokenEntries.delete(pairingToken);
          const back = !entry.revoked && Date.now() < entry.expiresAt;
          if (back) this._pairingTokens.set(pairingToken, entry);
          this.emit('log', `[Pair] HELD pairing for ${d.name} released (${reason}); code ${back ? 'valid again' : 'not restored (expired or revoked)'}`);
        },
      });
      device.held = true;
      return device;
    }
    commit(device);
    return device;
  }

  /**
   * Mint a paired-device record DIRECTLY without going through the
   * QR + pairing-token redemption flow. Used by the tap-to-pair
   * /api/pair-request endpoint after the user clicks Approve on the
   * desktop modal — at that point the operator has already
   * authorized the device via the in-person Approve click, so the
   * pairing-token gate is redundant.
   *
   * Same record shape as redeemPairingToken so paired devices look
   * identical regardless of which flow created them.
   */
  mintPairedDevice(opts = {}) {
    const device = {
      id: crypto.randomBytes(8).toString('hex'),
      name: String(opts.deviceName || 'Unknown device'),
      platform: String(opts.devicePlatform || ''),
      token: crypto.randomBytes(32).toString('hex'),
      addedAt: new Date().toISOString(),
      lastSeen: null,
      // Tap-to-pair via in-person Approve: default is guest tier with
      // sliding 180d expiry. The operator can promote to trusted via the
      // Settings → Remote Access toggle (see setDeviceTrusted). Callers
      // can override at mint time for the cloud-attested path.
      expiresAt: opts.expiresAt === null ? null
        : (typeof opts.expiresAt === 'number' ? opts.expiresAt : Date.now() + DEVICE_TOKEN_SLIDING_TTL_MS),
      accountLinked: !!opts.accountLinked,
      trusted: !!opts.trusted,
    };
    if (opts.hold) return device; // caller holds it (lib/pair-confirm.js) and saves it on commit
    this._pairedDevices.push(device);
    this.emit('paired-devices-changed', this.listPairedDevices());
    return device;
  }

  /**
   * Hydrate the paired-devices list from caller-supplied storage.
   * Called by main.js at startup with `settings.pairedDevices || []`.
   *
   * Backfills the v1.9 trust-tier fields (expiresAt/accountLinked/trusted)
   * on rows that pre-date them. Grandfather rule: any device persisted
   * before these fields existed is treated as `trusted: true, expiresAt:
   * null` so we don't surprise existing users by mass-expiring their
   * phones on upgrade. New pairings get the sliding-expiry default at
   * mint time (see redeemPairingToken / mintPairedDevice).
   */
  setPairedDevices(devices) {
    const list = Array.isArray(devices) ? devices.slice() : [];
    for (const d of list) {
      if (d == null || typeof d !== 'object') continue;
      const hasExpiry = Object.prototype.hasOwnProperty.call(d, 'expiresAt');
      const hasAccount = Object.prototype.hasOwnProperty.call(d, 'accountLinked');
      const hasTrusted = Object.prototype.hasOwnProperty.call(d, 'trusted');
      if (!hasExpiry && !hasAccount && !hasTrusted) {
        d.expiresAt = null;
        d.accountLinked = false;
        d.trusted = true;
      } else {
        if (!hasExpiry) d.expiresAt = null;
        if (!hasAccount) d.accountLinked = false;
        if (!hasTrusted) d.trusted = false;
      }
    }
    this._pairedDevices = list;
  }

  /**
   * Return paired devices without their secret tokens — safe to send
   * to the renderer for display.
   */
  listPairedDevices() {
    return this._pairedDevices.map(d => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      addedAt: d.addedAt,
      lastSeen: d.lastSeen,
      expiresAt: d.expiresAt == null ? null : d.expiresAt,
      accountLinked: !!d.accountLinked,
      trusted: !!d.trusted,
    }));
  }

  /**
   * Return paired devices including secret tokens. Caller (main.js) uses
   * this to persist to settings.json. Never sent over the wire.
   */
  exportPairedDevices() {
    return this._pairedDevices.slice();
  }

  // ─── Pending pair-link store (persistent share-link tokens) ────────
  //
  // Distinct from _pairingTokens (short-lived in-memory QR tokens).
  // These are user-created via the Share Access dialog, persist across
  // restarts, support 1h / 24h / 7d / 30d TTLs (operator-chosen at
  // creation), and are single-use. The /api/pair handler tries the
  // in-memory store first and falls back to here. See
  // docs/remote-desktop-plan.md for the design rationale.

  /**
   * Hydrate the pending-pair-links list from settings.json. Called by
   * main.js at startup. Drops any rows whose expiresAt is already in
   * the past, since those would have been rejected at redemption
   * anyway — keeping them around would just clutter the Revoke UI.
   */
  setPendingPairLinks(links) {
    const now = Date.now();
    const list = Array.isArray(links) ? links.slice() : [];
    this._pendingPairLinks = list.filter(l => l && typeof l === 'object'
      && typeof l.token === 'string' && l.token.length > 0
      && typeof l.expiresAt === 'number' && l.expiresAt > now);
  }

  /** Settings-persistence accessor; never sent over the wire. */
  exportPendingPairLinks() {
    return this._pendingPairLinks.slice();
  }

  /**
   * UI-safe list for the Share Access "pending links" panel. Includes
   * the full token because the operator may need to re-copy the URL
   * — these never leave the desktop renderer, only the share dialog.
   */
  listPendingPairLinks() {
    return this._pendingPairLinks.map(l => ({
      token: l.token,
      label: l.label || '',
      trust: l.trust || 'guest',
      createdAt: l.createdAt,
      expiresAt: l.expiresAt,
      used: !!l.used,
      usedAt: l.usedAt || null,
      usedByDeviceId: l.usedByDeviceId || null,
    }));
  }

  /**
   * Mint a persistent share-link token. Returns the row (caller will
   * embed `token` into the `potacat://pair?...` URL). Operator-supplied
   * ttlMs is clamped to MIN_PAIR_LINK_TTL_MS .. MAX_PAIR_LINK_TTL_MS
   * (1 minute .. 30 days) — the 30-day cap is intentional and tracks
   * the "guest sharing has a security boundary" rule in the design
   * doc. Owners who want no-expiry should pair their own device
   * normally and toggle "Trusted device" instead.
   */
  createPairLink(opts = {}) {
    const now = Date.now();
    let ttlMs = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : (24 * 60 * 60 * 1000);
    if (ttlMs < MIN_PAIR_LINK_TTL_MS) ttlMs = MIN_PAIR_LINK_TTL_MS;
    if (ttlMs > MAX_PAIR_LINK_TTL_MS) ttlMs = MAX_PAIR_LINK_TTL_MS;
    const row = {
      token: crypto.randomBytes(32).toString('hex'),
      label: String(opts.label || '').slice(0, 80),
      // 'owned' (default) → the resulting paired-device row gets
      // trusted:true, expiresAt:null. The link itself still has a
      // TTL because the link is a transit credential, but the device
      // it pairs is the operator's own and shouldn't time out.
      // 'guest' → the resulting paired-device row gets the sliding
      // 180-day expiry (default for tap-to-pair). Operator can
      // revoke any time.
      trust: opts.trust === 'guest' ? 'guest' : 'owned',
      createdAt: now,
      expiresAt: now + ttlMs,
      used: false,
      usedAt: null,
      usedByDeviceId: null,
    };
    this._pendingPairLinks.push(row);
    this.emit('pending-pair-links-changed', this.listPendingPairLinks());
    return row;
  }

  /** Operator-initiated revoke from the Share Access UI. */
  revokePairLink(token) {
    const before = this._pendingPairLinks.length;
    this._pendingPairLinks = this._pendingPairLinks.filter(l => l.token !== token);
    const removed = before !== this._pendingPairLinks.length;
    if (removed) this.emit('pending-pair-links-changed', this.listPendingPairLinks());
    return removed;
  }

  /**
   * Internal: called by /api/pair when the in-memory pairing-token
   * store doesn't have the token. Looks up a persistent link, validates
   * it (not expired, not already used), and marks it consumed. Returns
   * the row on success, null otherwise.
   *
   * On consumption we keep the row in _pendingPairLinks but flip
   * `used:true` so the operator's Share Access UI can show "consumed
   * by Casey's iPad on 2026-06-04 at 14:23". The row is reaped on the
   * next setPendingPairLinks hydrate (expired rows drop), or the
   * operator can clear it explicitly via Revoke.
   */
  _consumePendingPairLink(token, opts = {}) {
    const row = this._pendingPairLinks.find(l => l.token === token);
    if (!row) return null;
    if (row.used) return null;
    if (Date.now() > row.expiresAt) return null;
    row.used = true;
    row.usedAt = Date.now();
    row.usedByDeviceId = opts.deviceId || null;
    this.emit('pending-pair-links-changed', this.listPendingPairLinks());
    return row;
  }

  /**
   * Forget a device by id. Returns true if the device was found.
   *
   * Also actively disconnects the device if it is the currently-connected
   * client: token validity is only checked at auth time, so without this
   * an already-authenticated socket would keep full CAT control until it
   * happened to reconnect (Casey's iPhone kept QSYing after Revoke,
   * 2026-06-12). Sends `revoked` then closes with 4004 AUTH_REVOKED —
   * same shape as _displaceCurrentClient, symmetric with
   * broadcastPassEnded for Guest Pass. Clients authenticated via the
   * legacy shared token or a Guest Pass have no _pairedDevice for this
   * id and are left alone.
   */
  revokeDevice(deviceId) {
    const before = this._pairedDevices.length;
    this._pairedDevices = this._pairedDevices.filter(d => d.id !== deviceId);
    const removed = before !== this._pairedDevices.length;
    if (removed) {
      // EVERY socket of the device, not only the primary: with "more than
      // one device at a time" on, a second socket of the revoked device sat
      // in _clients with full station control after the owner had revoked
      // it (adversarial review of 1.13.9, finding 2). Each one is told,
      // closed 4004 and run through the same gone-path its own close
      // handler would take; the admission belt in _handleMessage catches a
      // message that races the close.
      const sockets = this._wss ? [...this._wss.clients] : [];
      if (this._client && !sockets.includes(this._client)) sockets.push(this._client);
      for (const c of this._clients) if (!sockets.includes(c)) sockets.push(c);
      let n = 0;
      for (const c of sockets) {
        if (!c || !c._pairedDevice || c._pairedDevice.id !== deviceId) continue;
        if (c.readyState !== WebSocket.OPEN) continue;
        n++;
        try { this._sendTo(c, { type: 'revoked', reason: 'Access revoked by the desktop operator' }); } catch {}
        if (c._heartbeat) { clearInterval(c._heartbeat); c._heartbeat = null; }
        c._authenticated = false;
        try { c.close(protocol.CLOSE_CODES.AUTH_REVOKED, 'revoked'); } catch {}
        if (this._clients.has(c) || this._client === c) this._onClientGone(c);
      }
      if (n) this.emit('log', `Revoked device ${deviceId} — ${n} live session${n === 1 ? '' : 's'} disconnected (4004)`);
      this.emit('paired-devices-changed', this.listPairedDevices(), { revokedId: deviceId });
    }
    return removed;
  }

  /**
   * Flip the operator-trusted flag on a paired device. Trusted devices
   * are exempt from the sliding 180-day expiry (expiresAt is forced to
   * null), so the operator can mark their own hardware "never expire"
   * without needing a Cloud account. Untrusting reinstates the sliding
   * window starting now. See docs/remote-desktop-plan.md.
   *
   * Returns true if the device was found.
   */
  setDeviceTrusted(deviceId, trusted) {
    const dev = this._pairedDevices.find(d => d.id === deviceId);
    if (!dev) return false;
    const next = !!trusted;
    if (dev.trusted === next) return true;
    dev.trusted = next;
    if (next) {
      dev.expiresAt = null;
    } else if (!dev.accountLinked && dev.expiresAt == null) {
      dev.expiresAt = Date.now() + DEVICE_TOKEN_SLIDING_TTL_MS;
    }
    this.emit('paired-devices-changed', this.listPairedDevices());
    return true;
  }

  /**
   * Rename a paired device. Returns true if the device was found.
   * Emits paired-devices-changed so consumers (Settings summary card,
   * main.js persist hook) pick up the new label.
   */
  renameDevice(deviceId, newName) {
    const name = String(newName || '').trim().slice(0, 60);
    if (!name) return false;
    const dev = this._pairedDevices.find(d => d.id === deviceId);
    if (!dev) return false;
    if (dev.name === name) return true;
    dev.name = name;
    this.emit('paired-devices-changed', this.listPairedDevices());
    return true;
  }

  /**
   * Look up a long-lived device by its token. Used by the auth path.
   */
  _findDeviceByToken(token) {
    if (!token) return null;
    const found = this._pairedDevices.find(d => d.token === token);
    if (found) return found;
    // A held two-step pairing whose phone connected without the confirm
    // POST (it was lost): connecting with the token is the confirmation.
    if (this._heldPairs.has(token)) return this._heldPairs.commit(token);
    return null;
  }

  // --- mDNS ---

  _startMdns(tlsCert) {
    this._mdnsTlsCert = tlsCert;
    // Idempotent: if a prior publish exists (re-bind after port
    // change, network event hot-reload, etc.) tear it down first
    // so we don't accumulate duplicate Bonjour instances.
    this._stopMdns();
    // Cloud only: the port is closed to the LAN, so advertising it there
    // would hand phones an address that refuses them.
    if (this._mdnsEnabled === false) {
      this.emit('log', 'mDNS off — ECHOCAT access is Cloud only, nothing to advertise on the local network');
      return;
    }

    // Lazy-require so a missing dep doesn't break the rest of the server.
    let Bonjour;
    try { Bonjour = require('bonjour-service').default; }
    catch (err) {
      this.emit('log', `mDNS unavailable (bonjour-service not installed): ${err.message}`);
      return;
    }

    // Build the TXT once — same payload across every interface.
    let fingerprint = '';
    try {
      if (tlsCert && tlsCert.cert) {
        const x509 = new crypto.X509Certificate(tlsCert.cert);
        fingerprint = x509.fingerprint256 || '';
      }
    } catch {}
    const hostname = (() => { try { return os.hostname(); } catch { return 'POTACAT'; } })();
    // POTACAT-owned mDNS host label — NOT the machine's `<hostname>.local`.
    // See the `host:` note in the publish() call below. Sanitize to valid
    // DNS-label characters; fall back to "potacat".
    const safeHost = String(hostname || 'potacat')
      .replace(/\.local$/i, '')
      .replace(/[^A-Za-z0-9-]/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 50) || 'potacat';
    const txt = {
      version: this._serverVersion || '',
      name: hostname,
      // mDNS TXT entries cap at ~255 bytes per key; the SHA-256 hex
      // fingerprint with colons is 95 bytes, well under the limit.
      fingerprint,
      proto: 'echocat',
      // Simpler pairing: pairv, pair (screen open) and sid (derived Cloud id).
      ...PairingSession.advertTxtExtras({ ...(this._advertState || {}), allowPairRequests: this._allowPairRequests, fingerprint }),
    };

    // Publish on EVERY real LAN interface. The previous single
    // `new Bonjour().publish(...)` let multicast-dns pick one
    // interface via the OS's routing metric, which on a Windows
    // box with Hyper-V / WSL / Docker / Tailscale picked a virtual
    // one — the multicast packets went somewhere unreachable from
    // the phone and the iOS app's "FOUND ON YOUR NETWORK" card
    // stayed empty (Casey 2026-06-04). Reuses the existing
    // `getLocalIPs()` filter (which drops VPN overlays via
    // `_isVpnOverlay`, then trusts the Windows route table via
    // `_getRoutedAddresses` — falling back to `_isHypervisorAdapter`
    // off-Windows) so the mDNS filter doesn't drift from the cert SAN filter.
    //
    // Tailscale is deliberately excluded: mDNS-over-tailnet doesn't
    // reach the phone reliably (Tailscale runs its own DNS, not
    // mDNS) AND would shadow the real-LAN path even when both are
    // available. Phones falling through to the tailnet hostname is
    // handled by tsHost in the auth-ok / pair response payloads.
    const targets = RemoteServer.getLocalIPs().filter(x => !x.tailscale);
    if (targets.length === 0) {
      this.emit('log', 'mDNS publish skipped: no real IPv4 interfaces found');
      return;
    }

    this._bonjourInstances = [];
    let _ifaceIdx = 0;
    for (const { name, address } of targets) {
      const ifaceIdx = _ifaceIdx++;
      try {
        // bonjour-service forwards opts to multicast-dns. `interface`
        // steers multicast membership + setMulticastInterface; it ALSO
        // becomes the socket's bind address unless `bind` overrides it
        // (multicast-dns: socket.bind(port, opts.bind || opts.interface)).
        //
        // macOS: bind the WILDCARD, not the interface address. The OS's
        // own mDNSResponder owns 5353, and a specific-address bind can't
        // share it — the async "bind EADDRINUSE 192.168.x.y:5353" that
        // resulted crashed POTACAT at launch with no window and no dialog
        // (v1.8.6/v1.8.7 "won't open on Mac" reports; N3VD's Terminal
        // trace). Wildcard + reuseAddr coexists with mDNSResponder, and
        // `interface` still routes our announcements out this interface.
        const mdnsOpts = { interface: address };
        if (process.platform === 'darwin') mdnsOpts.bind = '0.0.0.0';
        // Async-error hardening, two layers (mDNS is best-effort — it must
        // never take the app down):
        //  1. bonjour-service's error callback — its DEFAULT is
        //     `(err) => { throw err; }`, i.e. an uncaught exception.
        //  2. the multicast-dns emitter's 'error' event — the initial
        //     auto-bind failure is emitted there directly and is NOT
        //     routed through the callback in (1).
        const onMdnsError = (err) => {
          this.emit('log', `mDNS error on ${name} (${address}): ${err && err.message || err} -- disabling mDNS on this interface`);
          try { inst.destroy(); } catch {}
          this._bonjourInstances = (this._bonjourInstances || []).filter(e => e.instance !== inst);
        };
        const inst = new Bonjour(mdnsOpts, onMdnsError);
        try { if (inst.server && inst.server.mdns) inst.server.mdns.on('error', onMdnsError); } catch {}
        const svc = inst.publish({
          name: `POTACAT on ${hostname}`,
          type: 'potacat',
          protocol: 'tcp',
          port: this._port,
          // Publish under a POTACAT-OWNED host, NEVER the machine's own
          // `<hostname>.local`. bonjour-service defaults `host` to
          // os.hostname(); because this is a SECOND mDNS responder (separate
          // from macOS's mDNSResponder, which is authoritative for the machine
          // name), asserting that name reads as a conflict — macOS renames the
          // computer and the suffix increments on EVERY launch (N5WBL macOS).
          // That also churns os.hostname() in the cert SAN, breaking iOS
          // reconnect (forces re-pair). A per-interface-unique POTACAT host
          // avoids both the OS-name conflict and any self-conflict across our
          // own interface publishers. The phone browses by service type and
          // shows the machine name from the TXT `name`, so this is invisible
          // to discovery; it only stops us claiming the OS hostname.
          host: `potacat-${ifaceIdx}-${safeHost}.local`,
          // Carry THIS interface's literal IP (+ port) in the TXT so the app's
          // "Discovered" tap can dial wss://<addr>:<port> and pin `fingerprint`
          // directly — the exact path a saved/paired rig uses and that's proven
          // to work over the LAN. Without it the only address in the record is
          // our custom `potacat-N-<host>.local` SRV target, which the phone
          // can't cleanly resolve/validate (the cert is *.ts.net, pinned by
          // fingerprint, not by name), so tapping a discovered rig connects to
          // nothing. (K3SBP 2026-06-27: discovery showed the rig but tap was a
          // no-op while a paired connect to the same IP worked fine.)
          txt: { ...txt, addr: address, port: String(this._port) },
        });
        try { if (svc && typeof svc.on === 'function') svc.on('error', onMdnsError); } catch {}
        this._bonjourInstances.push({ instance: inst, service: svc, name, address });
        this.emit('log', `mDNS published on ${name} (${address}): _potacat._tcp port ${this._port} fp=${fingerprint.slice(0, 24)}...`);
      } catch (err) {
        this.emit('log', `mDNS publish failed on ${name} (${address}): ${err.message}`);
      }
    }
    // TODO: republish on interface hot-plug (user plugs Ethernet
    // after POTACAT is running, switches WiFi networks). Could
    // piggyback on the 10-min _refreshAltHosts tick in main.js by
    // diffing the current targets list against what's published.
  }

  _stopMdns() {
    try {
      if (this._bonjourInstances && this._bonjourInstances.length > 0) {
        for (const entry of this._bonjourInstances) {
          try { if (entry.service) entry.service.stop(() => {}); } catch {}
          try { if (entry.instance) entry.instance.destroy(); } catch {}
        }
        this._bonjourInstances = [];
      }
      // Legacy single-instance teardown — preserved for any code
      // path that still set the pre-multi-publish fields.
      if (this._bonjourService) {
        this._bonjourService.stop(() => {});
        this._bonjourService = null;
      }
      if (this._bonjour) {
        this._bonjour.destroy();
        this._bonjour = null;
      }
    } catch (err) {
      // Failure to tear down mDNS shouldn't block server shutdown.
      this.emit('log', `mDNS shutdown error: ${err.message}`);
    }
  }

  /**
   * What the local listener is doing right now — the origin the Cloud
   * Tunnel forwards to. Consumed by main.js for the tunnel origin check,
   * the Settings card and the bug report.
   */
  serverState() {
    return {
      listening: !!this.running,
      https: this.running ? !!this._https : (this._tlsFailed ? false : null),
      port: this._port || null,
      host: this._host || '0.0.0.0',
      bindFailed: !!this._bindFailed,
      tlsFailed: !!this._tlsFailed,
      lastError: this._lastServerError || '',
    };
  }

  _emitServerState() {
    try { this.emit('server-state', this.serverState()); } catch {}
  }

  /**
   * Renew the Tailscale-issued cert once the probe has answered, and swap
   * it into the live HTTPS server. Nothing waits on this: start() hands the
   * cached cert to the server at once, and a renewal that lands later (or
   * fails) is logged. A server stopped or rebuilt meanwhile is left alone.
   */
  _renewTailscaleCertLater(certDir) {
    const server = this._httpServer;
    renewTailscaleCertIfDue(certDir).then((r) => {
      if (!r || this._httpServer !== server) return;
      if (r.renewed) {
        try {
          server.setSecureContext({ cert: r.cert, key: r.key });
        } catch (err) {
          const msg = `Tailscale cert renewed (${r.why}) but the server could not load it: ${err.message} — it is used at the next restart`;
          console.warn('[Echo CAT]', msg); this.emit('log', msg);
          return;
        }
        this._tlsCertPem = r.cert;
        this._tlsFingerprintCache = null;
        const msg = `Tailscale cert renewed (${r.why}); the new cert is live, expires ${r.validTo.toISOString().slice(0, 10)}`;
        console.log('[Echo CAT]', msg); this.emit('log', msg);
      } else if (r.error) {
        const msg = `Tailscale cert renewal failed (${r.why}): ${r.error} — using the existing cert`;
        console.warn('[Echo CAT]', msg); this.emit('log', msg);
      }
    }).catch(() => {});
  }

  stop() {
    // Held two-step pairings: nothing saved, codes given back (in memory).
    try { this._heldPairs.releaseAll('server stopped'); } catch {}
    if (this._bindRetryTimer) { clearTimeout(this._bindRetryTimer); this._bindRetryTimer = null; }
    this._clearOwnerIdle();
    this._passPause = null;
    this._clearPassTake();
    this._bindFailed = false;
    this._stopMdns();
    this._destroyCwKeyer();
    if (this._pttActive) {
      this._pttActive = false;
      this.emit('ptt', { state: false });
    }
    if (this._pttSafetyTimer) {
      clearTimeout(this._pttSafetyTimer);
      this._pttSafetyTimer = null;
    }
    if (this._client) {
      if (this._client._heartbeat) { clearInterval(this._client._heartbeat); this._client._heartbeat = null; }
      try { this._client.close(); } catch {}
      this._client = null;
    }
    if (this._wss) {
      this._wss.close();
      this._wss = null;
    }
    if (this._httpServer) {
      this._httpServer.close();
      // Destroy all open TCP sockets so the process can exit.
      // httpServer.close() only stops accepting new connections —
      // existing keep-alive / WebSocket sockets hold the event loop open.
      if (this._sockets) {
        for (const socket of this._sockets) {
          socket.destroy();
        }
        this._sockets.clear();
      }
      this._httpServer = null;
    }
    this.running = false;
    console.log('[Echo CAT] Server stopped');
    this.emit('log', 'Server stopped');
    this._emitServerState();
  }

  // --- HTTP ---

  async _handleHttpRequest(req, res) {
    const url = new URL(req.url, `http://${req.headers.host}`);
    let pathname = url.pathname;

    // POTACAT Cloud Tunnel HTTP gate. When this server is being
    // published on the public internet via <callsign>.potacat.com,
    // every HTTP route except the explicit whitelist below is closed
    // behind a generic stub. Without this, an unauthenticated visitor
    // — or a scanner — could harvest the app version baked into the
    // renderer, the operator's callsign baked into the UI defaults,
    // the renderer JS source, and confirmation that the various API
    // endpoints exist on this hostname.
    //
    // Whitelist:
    //   - /health: low-info; the operator uses it for their own
    //     connectivity diagnostics.
    //   - /api/pair (POST): the mobile-app pairing redemption
    //     endpoint. Already token-protected (single-use 32-byte hex
    //     pairing token, 5-minute TTL, 4 KiB body cap, returns 401 on
    //     invalid/expired). Stubbing it broke pairing over the tunnel
    //     entirely — AB9AI reported 503 on /api/pair 2026-06-02 — so
    //     it has to flow through to the handler below. NOT a public
    //     route: an attacker without a valid pairingToken from the
    //     desktop's QR gets 401, same as before the gate existed.
    //
    // /api/ptt/* deliberately stays gated. It's an unauthenticated
    // local-trust shortcut for iOS Shortcuts / Stream Deck on the LAN
    // and must not be reachable over the tunnel.
    //
    // WS upgrades go through a separate handler attached to `_wss`
    // (see `this._wss.on('connection', ...)` in start()) and are
    // gated by the auth-mode flow in _handleConnection, so the
    // paired iPhone's WSS traffic is unaffected.
    // K3SBP 2026-06-02.
    //   - /api/pair-request (POST): tap-to-pair. Without this entry
    //     the catch-all below 503s the request before the handler
    //     ever runs (pair-request-tunnel-exposed-503-shadow). The
    //     handler enforces the real policy itself: typed 403 for
    //     non-private-LAN sources, LAN sources allowed (2026-06-05
    //     refinement). KE4EST hit the shadow 2026-06-12 with a zombie
    //     tunnel — cloudflared dead (DNS resolver down) but
    //     _tunnelExposed still true — so every LAN tap-to-pair
    //     bounced on the generic 503 and the Approve modal never
    //     appeared.
    //   - /api/pass-gate, /api/web-signout (POST): ECHOCAT Web sign-in
    //     for Guest Pass holders / sign-out. Origin-checked, JSON-only,
    //     rate-limited; each enforces its own credential (2026-09-11).
    //
    // ECHOCAT Web over POTACAT Cloud (2026-09-11): the whitelist and the
    // stub are now the pure decideHttpGate in lib/echocat-web-gate.js,
    // and two things changed for a visitor over the tunnel. (1) An
    // anonymous GET / gets a static CONNECT PAGE instead of the 503 —
    // still a constant string with no template inputs, so e696ad5's
    // leak rule holds; every other anonymous path stays the stub.
    // (2) A browser carrying a live __Host- cookie minted by
    // /api/pair-account {web:true} (owner) or /api/pass-gate (guest)
    // is served the SPA with __authMode="cookie", and ONLY the SPA
    // paths — /api/ptt/* stays unreachable from the internet even with
    // a valid cookie. The WS layer makes the same decision from the
    // same cookie (wsAuthModeFor in _handleConnection).
    //
    // The stub / connect page are for PUBLIC visitors only (people who
    // reached <callsign>.potacat.com over the Cloud Tunnel). LAN and
    // Tailscale users must get the real ECHOCAT web UI even with the
    // tunnel on — that's the free, no-app, no-subscription path. Gating
    // on _tunnelExposed alone stubbed everyone (regression 2026-06-13);
    // now we only gate requests that actually came via the tunnel / a
    // public source. See _isTunnelOrPublicRequest.
    const fromTunnel = RemoteServer._isTunnelOrPublicRequest(
      req.headers, req.socket && req.socket.remoteAddress);
    const gate = await this._decideWebGate(req, pathname, fromTunnel);
    if (gate.action === 'refuse-public') {
      // A public address reached us directly (a port-forward), the Cloud
      // Tunnel is not the path, and no ECHOCAT token is set: local trust
      // never extends to the internet (WebGate.publicDirectMode).
      this._logRefusedOnce('public-http', `[Echo CAT] Refused a request from the internet (${this._visitorIp(req, fromTunnel)}): no ECHOCAT token is set`);
      res.writeHead(403, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow',
      });
      res.end(WebGate.PUBLIC_REFUSED_TEXT);
      return;
    }
    if (gate.action === 'stub') {
      res.writeHead(503, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow',
      });
      res.end(this._buildTunnelStubHtml());
      return;
    }
    if (gate.action === 'connect-page') {
      const headers = {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      };
      // A stale/revoked cookie is deleted here so the browser stops
      // presenting it (and stops costing a lookup per request).
      if (gate.clearCookies.length) headers['Set-Cookie'] = gate.clearCookies.map((n) => WebGate.buildClearCookie(n));
      res.writeHead(200, headers);
      res.end(WebGate.buildConnectPageHtml());
      return;
    }
    // 'open' (tunnel-open path) and 'serve' fall through; gate.authMode
    // is the __authMode the SPA must be built with.

    // --- HTTP PTT API ---
    // Simple REST endpoint for external PTT triggers (iOS Shortcuts, Stream Deck, etc.)
    // Usage: GET /api/ptt/on, GET /api/ptt/off, GET /api/ptt/toggle
    // Optional token: ?token=xxx (required if requireToken is enabled)
    // Native callers send neither Origin nor Sec-Fetch-Site and are served.
    // A browser request is served only from our own page or a typed /
    // bookmarked URL (Sec-Fetch-Site none); a request started by another
    // web page is refused before anything keys (WebGate.crossSiteRefusal).
    // No Access-Control-Allow-Origin: no other page may read the reply.
    if (pathname.startsWith('/api/ptt/')) {
      const action = pathname.split('/')[3]; // on, off, toggle
      const crossSite = WebGate.crossSiteRefusal(req.headers, this._altHosts.cloudHost);
      if (crossSite) {
        this._logRefusedOnce('ptt-' + crossSite, `[ECHOCAT API] PTT refused: the request came from another web page (${crossSite})`);
        res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'Refused: /api/ptt answers native apps and this ECHOCAT page, not other web pages' }));
        return;
      }
      // Token, action and the plain-HTTP rule: lib/ptt-api-gate.js. While
      // serving plain HTTP (the TLS certificate failed at start) the browser
      // headers above are missing, so keying needs the ECHOCAT password;
      // releasing never does more than it does on HTTPS. HTTPS is unchanged.
      const route = this._https ? 'https' : 'http';
      const qToken = url.searchParams.get('token');
      const decision = PttApiGate.decidePttApi({
        action,
        https: !!this._https,
        requireToken: !!this._requireToken,
        // Cloud Tunnel on and the caller on this PC is a proxy, not a local
        // program or this page (WebGate.loopbackNeedsToken): the token is
        // required even when no password is set.
        tokenRequired: this._loopbackNeedsToken(req, false),
        tokenSet: !!this._token,
        tokenOk: !!(this._token && EchocatToken.sameToken(qToken, this._token)),
        pttActive: !!this._pttActive,
      });
      if (decision.status !== 200) {
        if (decision.reason === 'plain-http') {
          this._logRefusedOnce('ptt-plain-http', `[ECHOCAT API] PTT ${action} refused: ECHOCAT is serving plain HTTP (no TLS certificate) and the ECHOCAT password is off. Restart POTACAT, or turn on the password and add ?token= to the link.`);
        }
        res.writeHead(decision.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: decision.error }));
        return;
      }
      this._handlePtt(decision.ptt);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ptt: decision.ptt }));
      // Local usage stamp (main.js, lib/ptt-api-usage.js): never leaves the PC.
      this.emit('ptt-api-used', { route });
      console.log(`[ECHOCAT API] PTT ${action} -> ${this._pttActive ? 'TX' : 'RX'}`);
      return;
    }

    // --- Mobile-app pairing endpoint ---
    // POST /api/pair  body: {pairingToken, deviceName, devicePlatform}
    // Returns 200 {deviceToken, deviceId, fingerprint, protocolVersion} or 401.
    // /api/pair-account — Cloud-attested pair redemption (v1.9 Path 1).
    //
    // Called by a signed-in laptop that has just obtained a pairToken
    // from POTACAT Cloud. Verifies the token by emitting a
    // 'verify-pair-token' event that main.js handles (because the
    // shack-side cloud bearer JWT lives in main.js's CloudSyncClient,
    // not in RemoteServer). On success, mints a deviceToken flagged
    // accountLinked:true, expiresAt:null and returns the standard
    // PairResponse shape. The same hosts/fingerprint are returned so
    // the laptop can stash them for reconnect.
    // ECHOCAT Web: a Guest Pass holder's browser arrives from
    // guest-pass.html / login.potacat.com with #pass=<code>.<sessionId>
    // in the fragment and posts it here. The credential is validated by
    // the SAME cloud validator the WS pass branch uses (main.js
    // setPassValidator -> validate-session) and then stored in an
    // HttpOnly cookie, so the SPA and its WebSocket present it without
    // the page ever holding it. Browser-only: JSON body + the Origin
    // must be us, so a cross-site page cannot plant a pass in a
    // victim's browser (login CSRF).
    if (pathname === '/api/pass-gate' && req.method === 'POST') {
      if (!this._tunnelPostAllowed(req, res, fromTunnel)) return;
      if (!this._browserOriginOk(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'origin' }));
        return;
      }
      let body = '';
      req.on('data', chunk => { body += chunk; if (body.length > 4096) req.destroy(); });
      req.on('end', async () => {
        const fromIp = this._visitorIp(req, fromTunnel);
        const json = (status, obj, extra) => {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(extra || {}) });
          res.end(JSON.stringify(obj));
        };
        let payload;
        try { payload = JSON.parse(body); } catch { return json(400, { error: 'invalid JSON' }); }
        const parsed = WebGate.parsePassCookie(
          String(payload.passCode || '').trim().toLowerCase() + '.' + String(payload.sessionId || '').trim().toLowerCase());
        if (!parsed) return json(400, { error: 'pass_invalid' });
        const masked = parsed.code.slice(0, 4) + '****';
        if (!this._passValidator) {
          this.emit('log', `[Web] Guest Pass sign-in REFUSED from ${fromIp}: no pass validator (cloud not wired)`);
          return json(503, { error: 'owner_station_offline' });
        }
        let profile = null;
        try { profile = await this._passValidator(parsed.code, parsed.sessionId); }
        catch (err) {
          this.emit('log', `[Web] Guest Pass sign-in ERROR code=${masked} from ${fromIp}: ${err.message || err}`);
          return json(503, { error: 'pass_validate_failed' });
        }
        if (!profile || !profile.code) {
          this.emit('log', `[Web] Guest Pass sign-in DENIED code=${masked} from ${fromIp} (not found / expired / cancelled / session mismatch)`);
          return json(404, { error: 'pass_invalid' });
        }
        const expMs = profile.expires_at ? Date.parse(profile.expires_at) : NaN;
        let maxAgeSec = WebGate.PASS_COOKIE_MAX_AGE_SEC;
        if (Number.isFinite(expMs)) maxAgeSec = Math.min(maxAgeSec, Math.floor((expMs - Date.now()) / 1000));
        if (maxAgeSec <= 0) return json(410, { error: 'pass_invalid' });
        this._rememberPassGateSession(parsed.sessionId, profile);
        this._passGateDenied.delete(parsed.sessionId);
        json(200, { ok: true, ownerCallsign: profile.owner_callsign || null, expiresAt: profile.expires_at || null }, {
          'Set-Cookie': WebGate.buildSetCookie(WebGate.COOKIE_PASS, parsed.code + '.' + parsed.sessionId, { maxAgeSec }),
        });
        this.emit('log', `[Web] Guest Pass signed in: code=${masked} owner=${profile.owner_callsign || '?'} from ${fromIp} (browser)`);
      });
      return;
    }

    // ECHOCAT Web sign-out. Clears both cookies and, for an owner
    // session, revokes the browser's paired-device row too — a cookie
    // value the operator chose to end must not keep working if it was
    // copied somewhere. Exists so the web client can always recover
    // from a cookie/WS disagreement by signing out and reloading
    // (renderer/remote.js webSignOutAndReload) instead of reload-looping.
    if (pathname === '/api/web-signout' && req.method === 'POST') {
      if (!this._browserOriginOk(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'origin' }));
        return;
      }
      req.on('data', () => {});
      req.on('end', () => {
        const cookies = WebGate.parseCookieHeader(req.headers.cookie);
        const pass = WebGate.parsePassCookie(cookies[WebGate.COOKIE_PASS]);
        if (pass) this._passGateSessions.delete(pass.sessionId);
        const device = cookies[WebGate.COOKIE_DEVICE] ? this._findDeviceByToken(cookies[WebGate.COOKIE_DEVICE]) : null;
        if (device && device.platform === 'web') {
          this.revokeDevice(device.id);
          this.emit('log', `[Web] Browser signed out: ${device.name} (${device.id}) from ${this._visitorIp(req, fromTunnel)}`);
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'Set-Cookie': [WebGate.buildClearCookie(WebGate.COOKIE_DEVICE), WebGate.buildClearCookie(WebGate.COOKIE_PASS)],
        });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }

    if (pathname === '/api/pair-account' && req.method === 'POST') {
      if (!this._tunnelPostAllowed(req, res, fromTunnel)) return;
      let body = '';
      req.on('data', chunk => { body += chunk; if (body.length > 4096) req.destroy(); });
      req.on('end', async () => {
        const fromIp = this._visitorIp(req, fromTunnel);
        let payload;
        try { payload = JSON.parse(body); }
        catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid JSON' }));
          this.emit('log', `[Pair-Account] REJECTED from ${fromIp}: invalid JSON (${body.length}B)`);
          return;
        }
        const pairToken = String(payload.pairToken || '');
        const shackDeviceId = String(payload.shackDeviceId || '');
        if (!pairToken) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'pairToken required' }));
          return;
        }
        // ECHOCAT Web variant: the browser's connect page posts
        // {pairToken, web:true} after login.potacat.com bounced it
        // back with #pair=. The device token goes into an HttpOnly
        // cookie and is OMITTED from the body — the page never holds
        // it. Browser-only, so the Origin must be us.
        const web = payload.web === true;
        if (web && !this._browserOriginOk(req)) {
          res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'origin' }));
          return;
        }
        // Hand off to main.js for cloud verification — main owns the
        // CloudSyncClient bearer token. We listen for the response
        // event and respond accordingly. The verification IS the
        // attestation: if main confirms it, we trust the token.
        let verifyResult;
        try {
          verifyResult = await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('verify timeout')), 8000);
            const handler = (r) => {
              if (!r || r.pairToken !== pairToken) return;
              clearTimeout(t);
              this.off('verify-pair-token-result', handler);
              resolve(r);
            };
            this.on('verify-pair-token-result', handler);
            this.emit('verify-pair-token', { pairToken, shackDeviceId, fromIp });
          });
        } catch (err) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'verify failed: ' + (err.message || err) }));
          this.emit('log', `[Pair-Account] REJECTED from ${fromIp}: ${err.message || err}`);
          return;
        }
        if (!verifyResult.ok) {
          // {error, message?, hint?}: Cloud's own words reach the page.
          res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(PairVerify.pairAccountErrorBody(verifyResult)));
          this.emit('log', `[Pair-Account] REJECTED from ${fromIp}: ${verifyResult.error}`);
          return;
        }
        // Mint a paired-device row with account-linked tier (no expiry).
        const device = this.mintPairedDevice({
          deviceName: web ? WebGate.browserDeviceName(req.headers['user-agent']) : (payload.deviceName || 'POTACAT Desktop'),
          devicePlatform: web ? 'web' : (payload.devicePlatform || 'desktop'),
          accountLinked: true,
          expiresAt: null,
        });
        let fingerprint = '';
        try {
          if (this._tlsCertPem) {
            const x509 = new crypto.X509Certificate(this._tlsCertPem);
            fingerprint = x509.fingerprint256 || '';
          }
        } catch {}
        const reply = {
          deviceId: device.id,
          fingerprint,
          protocolVersion: protocol.PROTOCOL_VERSION,
          serverVersion: this._serverVersion || '',
          tsHost: this._altHosts.tsHost,
          tsIp: this._altHosts.tsIp,
          cloudHost: this._altHosts.cloudHost,
          tsCertPublic: !!this._tlsCertPublic,
          accountLinked: true,
        };
        const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
        if (web) {
          reply.ok = true;
          headers['Set-Cookie'] = WebGate.buildSetCookie(WebGate.COOKIE_DEVICE, device.token, { maxAgeSec: WebGate.DEVICE_COOKIE_MAX_AGE_SEC });
        } else {
          reply.deviceToken = device.token;
        }
        res.writeHead(200, headers);
        res.end(JSON.stringify(reply));
        this.emit('log', `[Pair-Account] OK ${device.name} (${device.id}) from ${fromIp} via cloud attestation${web ? ' platform=web' : ''}`);
      });
      return;
    }

    if (pathname === '/api/pair' && req.method === 'POST') {
      if (!this._tunnelPostAllowed(req, res, fromTunnel)) return;
      let body = '';
      req.on('data', chunk => {
        body += chunk;
        // 4 KiB cap — pairing payloads are tiny.
        if (body.length > 4096) { req.destroy(); }
      });
      req.on('end', () => {
        // Source IP for the log line. Useful when a tester says "I
        // tried to pair and nothing showed up" — at least we know if
        // the request reached us at all and from where.
        const fromIp = req.socket?.remoteAddress || 'unknown';
        let payload;
        try { payload = JSON.parse(body); }
        catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid JSON' }));
          this.emit('log', `[Pair] REJECTED from ${fromIp}: invalid JSON body (${body.length}B)`);
          return;
        }
        const pairingToken = String(payload.pairingToken || '');
        const tokenPreview = pairingToken ? pairingToken.slice(0, 8) + '…' : '(empty)';
        // Two-step pairing (lib/pair-confirm.js): the phone asked to check the
        // fingerprint before the code is used up. Old phones never ask.
        const hold = PairConfirm.wantsConfirm(payload);
        let device = this.redeemPairingToken(pairingToken, {
          deviceName: payload.deviceName,
          devicePlatform: payload.devicePlatform,
          hold,
        });
        if (!device && pairingToken) {
          // Fall back to the persistent share-link store. These are the
          // emailed / messaged links generated via createPairLink(); they
          // share the /api/pair endpoint with the in-person QR flow so
          // mobile + desktop clients use one redemption code path. v1.9.
          const link = this._consumePendingPairLink(pairingToken);
          if (link) {
            // Propagate the link's trust tier into the minted device.
            // 'owned' links produce no-expiry trusted device rows (the
            // operator paired their own laptop); 'guest' links produce
            // the standard sliding-180d row (revoke any time). This is
            // the link the dialog's "Who's this for?" radio drives.
            const isOwned = link.trust === 'owned';
            device = this.mintPairedDevice({
              deviceName: payload.deviceName,
              devicePlatform: payload.devicePlatform,
              trusted: isOwned,
              expiresAt: isOwned ? null : undefined,
              hold,
            });
            if (hold) {
              // Held: the link is taken (nobody else can use it) but comes
              // back unused if the phone's fingerprint check fails.
              this._heldPairs.hold(device, {
                onCommit: (d) => {
                  this._pairedDevices.push(d);
                  link.usedByDeviceId = d.id;
                  this.emit('paired-devices-changed', this.listPairedDevices());
                  this.emit('pending-pair-links-changed', this.listPendingPairLinks());
                },
                onRelease: (d, reason) => {
                  link.used = false;
                  link.usedAt = null;
                  link.usedByDeviceId = null;
                  this.emit('pending-pair-links-changed', this.listPendingPairLinks());
                  this.emit('log', `[Pair] HELD share-link pairing for ${d.name} released (${reason}); link valid again`);
                },
              });
              device.held = true;
            } else {
              // Stamp the link with the device it minted so the Share
              // Access UI can show "consumed by Casey's iPad".
              link.usedByDeviceId = device.id;
              this.emit('pending-pair-links-changed', this.listPendingPairLinks());
            }
            this.emit('log',
              `[Pair] OK via ${isOwned ? 'owned' : 'guest'} share link from ${fromIp}: ` +
              `${device.name} (${device.id}) token=${tokenPreview} label="${link.label || ''}"`);
          }
        }
        if (!device) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'pairing token invalid or expired' }));
          // Distinguish "no token" / "wrong token" / "expired" so the
          // operator can tell whether the tester is typing the wrong
          // value vs. taking >5 min between QR display and entry.
          const tokenKnown = this._knownPairingToken(pairingToken);
          const reason = !pairingToken ? 'empty token'
            : !tokenKnown ? 'unknown token (typo, regenerated, expired, or consumed share link)'
            : 'token expired (>5 min since QR generation)';
          this.emit('log',
            `[Pair] REJECTED from ${fromIp}: ${reason}. token=${tokenPreview} ` +
            `platform=${payload.devicePlatform || '?'} name=${payload.deviceName || '?'}`);
          return;
        }
        // Compute fingerprint for the response (the app will pin it).
        let fingerprint = '';
        try {
          if (this._tlsCertPem) {
            const x509 = new crypto.X509Certificate(this._tlsCertPem);
            fingerprint = x509.fingerprint256 || '';
          }
        } catch {}
        const isHeld = !!device.held;
        delete device.held;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          deviceToken: device.token,
          deviceId: device.id,
          fingerprint,
          // Two-step pairing: POST /api/pair-confirm within 60 s, or connect.
          ...(isHeld ? { confirmRequired: true, confirmWithinMs: this._heldPairs.holdMs } : {}),
          protocolVersion: protocol.PROTOCOL_VERSION,
          serverVersion: this._serverVersion || '',
          // Alternate hostnames so the phone can fall back when the
          // primary host stops resolving (LAN IP after they leave
          // home, etc.). Empty strings when not configured. Same
          // cert pin covers all three URLs since they all terminate
          // at this process.
          tsHost: this._altHosts.tsHost,
          tsIp: this._altHosts.tsIp,
          cloudHost: this._altHosts.cloudHost,
          tsCertPublic: !!this._tlsCertPublic,
        }));
        const fpPreview = fingerprint ? fingerprint.slice(0, 16) + '…' : '(no cert)';
        this.emit('log',
          `[Pair] ${isHeld ? 'HELD (waiting for the phone to confirm)' : 'OK'} ${device.name} (${device.id}) from ${fromIp} ` +
          `token=${tokenPreview} fp=${fpPreview}`);
      });
      return;
    }

    // Two-step pairing, step 2 (lib/pair-confirm.js). The credential is the
    // deviceToken /api/pair just returned; nothing else is accepted.
    //   { deviceToken, ok: true }  -> the device is saved, the code used up
    //   { deviceToken, ok: false } -> nothing saved, the code is valid again
    if (pathname === '/api/pair-confirm' && req.method === 'POST') {
      if (!this._tunnelPostAllowed(req, res, fromTunnel)) return;
      let body = '';
      req.on('data', (chunk) => { body += chunk; if (body.length > 4096) req.destroy(); });
      req.on('end', () => {
        const fromIp = req.socket?.remoteAddress || 'unknown';
        let payload = null;
        try { payload = JSON.parse(body); } catch {}
        const deviceToken = payload ? String(payload.deviceToken || '') : '';
        const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
        if (!payload || !deviceToken || typeof payload.ok !== 'boolean') return json(400, { error: 'invalid_request' });
        if (!this._heldPairs.has(deviceToken)) return json(404, { error: 'unknown_or_expired' });
        if (payload.ok) {
          const d = this._heldPairs.commit(deviceToken);
          this.emit('log', `[Pair] CONFIRMED ${d.name} (${d.id}) from ${fromIp}`);
          return json(200, { ok: true, committed: true, deviceId: d.id });
        }
        this._heldPairs.release(deviceToken, 'phone: fingerprint did not match');
        return json(200, { ok: true, released: true });
      });
      return;
    }

    // Tap-to-pair: phone-initiated, owner-approved (Part A of
    // tap-to-pair + tsHost handoff). Mobile POSTs deviceName +
    // devicePlatform + requestId; desktop pops an Approve/Deny
    // modal. Held HTTP response resolves with the PairResponse
    // shape on Approve, 403 pair_denied on Deny / timeout, 503
    // pair_request_busy when another request is mid-flight.
    //
    // Tunnel-exposed mode refuses outright — modal-spam from a
    // stranger on the public internet is a denial-of-service /
    // social-engineering vector. Owner uses the QR + /api/pair
    // (already tunnel-whitelisted in v1.8.2) when remote.
    //
    // Returns 200 {deviceToken, deviceId, fingerprint, protocolVersion,
    // serverVersion, tsHost, cloudHost} on success, mirroring the
    // /api/pair shape so mobile's exchangePairingToken handler can
    // reuse the same decoder.
    if (pathname === '/api/pair-request' && req.method === 'POST') {
      const fromIp = req.socket?.remoteAddress || 'unknown';
      // Tunnel-exposed gate, refined 2026-06-12 (K3SBP): only block sources
      // that could have arrived THROUGH the tunnel. cloudflared proxies all
      // tunnel traffic to us from loopback, so a genuine RFC1918 source can
      // only be a same-LAN device — let the home tap-to-pair flow work even
      // while the station is publicly exposed. The 60s human Approve on the
      // desktop remains the trust gate. (Previously ANY tunnel exposure
      // blocked tap-to-pair outright, which silently broke pairing at home
      // for everyone who runs the tunnel 24/7.)
      if (this._tunnelExposed && !RemoteServer._isTrustedPeerAddress(fromIp)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'pair_request_tunnel_blocked', message: 'Tap-to-pair works from your home network or your tailnet. This station is exposed via POTACAT Cloud Tunnel — scan the pairing QR instead.' }));
        this.emit('log', `[Pair-Request] REJECTED from ${fromIp}: tunnel exposed and source is neither LAN nor tailnet`);
        return;
      }
      if (!this._allowPairRequests) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'pair_requests_disabled', message: 'The owner has disabled tap-to-pair on this station. Open the pairing QR on the desktop and scan it instead.' }));
        this.emit('log', `[Pair-Request] REJECTED from ${fromIp}: disabled by owner`);
        return;
      }
      let body = '';
      req.on('data', chunk => {
        body += chunk;
        if (body.length > 4096) { req.destroy(); }
      });
      req.on('end', () => {
        let payload;
        try { payload = JSON.parse(body); }
        catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_json' }));
          this.emit('log', `[Pair-Request] REJECTED from ${fromIp}: invalid JSON body`);
          return;
        }
        const deviceName = String(payload.deviceName || '').slice(0, 60).trim() || 'Unknown device';
        const devicePlatform = String(payload.devicePlatform || '').slice(0, 20).trim();
        const pairv = Number(payload.pairv) || 0;
        // ECHOCAT with simpler pairing sends pairv:2 and shows the six-digit
        // number; its requestId must be long enough not to steer that number.
        const gate = PairingSession.decideLanPairRequest({ allowPairRequests: true, pairv, requestId: payload.requestId });
        if (!gate.allow) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: gate.error, message: 'Update ECHOCAT and try again.' }));
          this.emit('log', `[Pair-Request] REJECTED from ${fromIp}: ${gate.error}`);
          return;
        }
        const requestId = String(payload.requestId || '').slice(0, 64).trim() ||
          crypto.randomBytes(8).toString('hex');
        // Retry handling, in two layers (the busy check used to run
        // before the body was even read, so a retry of the SAME
        // request could only ever see pair_request_busy):
        //  1. Already resolved → the phone's long-poll died before our
        //     Approve/Deny write landed (iOS idle-socket retirement,
        //     flaky bridges — K6RBJ). Hand the stored outcome straight
        //     back; without this the minted credentials were orphaned.
        const stored = this._takeRecentPairResult(requestId);
        if (stored) {
          res.writeHead(stored.status, { 'Content-Type': 'application/json' });
          res.end(stored.body);
          this.emit('log', `[Pair-Request] retry from ${fromIp} collected stored result for ${requestId.slice(0, 12)}… (HTTP ${stored.status})`);
          return;
        }
        //  2. Still pending → re-attach this fresh socket to the held
        //     request (popout stays up, 60s window unchanged) so the
        //     outcome has a live socket to land on.
        const pendingNow = this._pendingPairRequest;
        if (pendingNow && !pendingNow.resolved && pendingNow.requestId === requestId) {
          try { pendingNow.res.destroy(); } catch { /* old socket likely dead already */ }
          pendingNow.res = res;
          pendingNow.req = req;
          pendingNow.socketClosed = false;
          req.on('close', () => {
            if (this._pendingPairRequest === pendingNow && !pendingNow.resolved) {
              pendingNow.socketClosed = true;
              this.emit('log', `[Pair-Request] retry socket closed by client (popout stays open): ${pendingNow.deviceName}`);
            }
          });
          this.emit('log', `[Pair-Request] retry from ${fromIp} re-attached to pending ${requestId.slice(0, 12)}…`);
          return;
        }
        if (pendingNow) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'pair_request_busy', message: 'Another pair request is already pending approval. Try again in a minute.' }));
          this.emit('log', `[Pair-Request] REJECTED from ${fromIp}: busy`);
          return;
        }
        // 60-second long-poll. Cleared by Approve/Deny calls below
        // or by the timeout fallback.
        const expiresAt = Date.now() + 60_000;
        const pending = {
          res, req, deviceName, devicePlatform, requestId, expiresAt, addr: fromIp,
          resolved: false,
        };
        this._pendingPairRequest = pending;
        // Idle timeout = auto-deny. Cleared by resolve().
        const timer = setTimeout(() => this._resolvePairRequest(requestId, { denied: true, reason: 'timeout' }), 60_000);
        pending.timer = timer;
        // Tell main.js to surface the Approve/Deny popout. main.js
        // listens for 'pair-request' and routes to the popout
        // BrowserWindow.
        // The six-digit number (lib/pairing-session.js pairCode). Shown on the
        // Approve window always; a pairv:2 phone shows the same number. The
        // Approve click stays the only thing that pairs.
        const code = PairingSession.pairCode(this._certFingerprint(), requestId);
        this.emit('pair-request', { requestId, deviceName, devicePlatform, addr: fromIp, expiresAt, code, phoneShowsCode: pairv >= PairingSession.LAN_PAIR_VERSION });
        this.emit('log', `[Pair-Request] PENDING from ${fromIp}: ${deviceName} (${devicePlatform || 'unknown platform'})`);
        // Note: previously req.on('close') here cleared the 60-s
        // timer and emitted 'pair-request-cancelled', which closed
        // the popout within ~3-5 s of phone-socket teardown. iOS's
        // URLSession retires sockets aggressively (default
        // timeoutIntervalForRequest is short and the connection
        // pool drops idle requests faster than the operator can
        // click), so the popout vanished before the operator could
        // approve (Casey 2026-06-04).
        //
        // The popout + timer now live for the full 60 s regardless
        // of phone-socket state. If the operator approves after the
        // socket is dead, we still mint the device record (the
        // res.writeHead inside _resolvePairRequest is try/catch-
        // wrapped, so the write silently no-ops on a dead socket)
        // and the phone picks up the new credentials on its retry.
        // If the operator denies or the 60-s window lapses, same
        // path — try/catch on the response, the pending state
        // clears either way.
        //
        // Side effect: a concurrent pair request from a different
        // device while the original popout is alive gets
        // pair_request_busy until the operator acts on the first.
        // That's the intended concurrency model.
        req.on('close', () => {
          if (this._pendingPairRequest === pending && !pending.resolved) {
            pending.socketClosed = true;
            this.emit('log', `[Pair-Request] socket closed by client (popout stays open for operator): ${deviceName}`);
          }
        });
      });
      return;
    }

    // Cheap health endpoint — lets the user verify the server is reachable
    // even when the main page errors out. Returns plain text "ok" plus the
    // server version so a phone hitting this can prove the network/cert
    // path works regardless of whether the SPA renders.
    if (pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.end('ok');
      return;
    }

    // Route / to remote.html — serve a single inlined HTML page
    // so self-signed TLS certs don't block CSS/JS subresource loads
    if (pathname === '/' || pathname === '/remote.html') {
      try {
        // Rebuild on every request during development — ensures latest code.
        // Pass the per-request tunnel/public signal so the injected
        // __authMode matches what the WS layer will actually demand
        // (see _buildInlinedHtml + _handleConnection). LAN/Tailscale
        // requests (fromTunnel=false) auto-auth; tunnel/public requests
        // get the token screen.
        this._cachedInlinedHtml = this._buildInlinedHtml(fromTunnel, gate.authMode);
        res.writeHead(200, {
          'Content-Type': 'text/html',
          'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
          'Pragma': 'no-cache',
          'Expires': '0',
          'ETag': Date.now().toString(),
        });
        res.end(this._cachedInlinedHtml);
      } catch (err) {
        // Surface the actual reason in both the verbose log and the body.
        // Until v1.5.7 this caught block silently swallowed everything,
        // which is why "Page does not load. Nothing in Verbose log."
        // came in with no clue about the underlying cause (KK4DF, KM4CFT).
        const msg = `Failed to serve / : ${err && err.message ? err.message : err}`;
        console.error('[Echo CAT]', msg);
        this.emit('log', msg);
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('ECHOCAT 500 — ' + (err && err.message ? err.message : 'unknown error') +
                '\nCheck the desktop Verbose log for details.');
      }
      return;
    }

    // Serve individual files as fallback (e.g. if referenced directly)
    const filename = pathname.slice(1);
    // Worked-states / countries polygons for the web map (assets/geo via
    // main's getter; public-domain Natural Earth + cty.dat points). Served
    // under the same gate as the page's own files.
    if (pathname === '/geo/worked-overlay.json') {
      let geo = null;
      try { geo = this._workedOverlayGeo ? this._workedOverlayGeo() : null; } catch (err) { this.emit('log', 'worked-overlay geo failed: ' + (err.message || err)); }
      if (!geo) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('no geo'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=86400' });
      res.end(JSON.stringify(geo));
      return;
    }

    if (!ALLOWED_FILES.has(filename)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    const filePath = path.join(this._basePath, filename);
    const ext = path.extname(filename);
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    try {
      const data = fs.readFileSync(filePath);
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store, no-cache, must-revalidate' });
      res.end(data);
    } catch (err) {
      this.emit('log', `Failed to serve ${filename}: ${err.message}`);
      res.writeHead(404);
      res.end('Not Found');
    }
  }

  /**
   * Build a single self-contained HTML page with CSS and JS inlined.
   * This avoids subresource loading issues with self-signed TLS certs
   * (browsers accept the cert warning for the page but may silently
   * block CSS/JS fetches over the same untrusted connection).
   * Also reduces round trips over slow Tailscale/VPN links.
   */
  // Cloud Tunnel "service unavailable" stub. Served for every HTTP
  // route except /health when _tunnelExposed is true. Deliberately
  // contains no version, callsign, app-shell paths, GitHub link, or
  // anything else that would help an unauthenticated visitor (or
  // an indexing crawler) enumerate the install. Static — no template
  // inputs, no string concatenation, no risk of HTML injection.
  _buildTunnelStubHtml() {
    // One constant from lib/echocat-web-gate.js (e696ad5: nothing about
    // this install), styled like the connect page and potacat.com.
    return WebGate.buildStubHtml();
  }

  _buildInlinedHtml(fromTunnel = false, authModeOverride = null) {
    const htmlPath = path.join(this._basePath, 'remote.html');
    const cssPath = path.join(this._basePath, 'remote.css');
    const jsPath = path.join(this._basePath, 'remote.js');

    let html = fs.readFileSync(htmlPath, 'utf8');
    const css = fs.readFileSync(cssPath, 'utf8');
    const js = fs.readFileSync(jsPath, 'utf8');

    // Inline the shared CqTarget module so window.CqTarget exists before
    // remote.js runs (the page is a single inlined doc — no extra fetches).
    try {
      const cqTargetJs = fs.readFileSync(path.join(this._basePath, 'cq-target.js'), 'utf8');
      html = html.replace('<!-- cq-target-js -->', () => `<script>\n${cqTargetJs}\n</script>`);
      // Shared FT8 parser — same dual-mode module the popout and main use.
      // Inlining it ends the ft8InferReplyStep fork that made web taps
      // CQ-only (the fork was missing the tail-end branch; LZ3AW item 3).
      const jtcatParserJs = fs.readFileSync(path.join(this._basePath, 'jtcat-parser.js'), 'utf8');
      html = html.replace('<!-- jtcat-parser-js -->', () => '<script>' + String.fromCharCode(10) + jtcatParserJs + String.fromCharCode(10) + '</script>');
      // Band-scope axis maths — one copy for main, the desktop pop-out and this page.
      const scopeAxisJs = fs.readFileSync(path.join(this._basePath, '..', 'lib', 'scope-axis.js'), 'utf8');
      html = html.replace('<!-- scope-axis-js -->', () => '<script>' + String.fromCharCode(10) + scopeAxisJs + String.fromCharCode(10) + '</script>');
      // lib/cloud-billing-ui.js: the one billing decision, inlined the same
      // way so the web Cloud section draws what the desktop card draws.
      const cloudBillingJs = fs.readFileSync(path.join(this._basePath, '..', 'lib', 'cloud-billing-ui.js'), 'utf8');
      html = html.replace('<!-- cloud-billing-ui-js -->', () => '<script>' + String.fromCharCode(10) + cloudBillingJs + String.fromCharCode(10) + '</script>');
      // Custom CAT toggles that follow a radio state — the same list the
      // desktop and the VFO pop-out use (lib/custom-cat-follow.js).
      const customCatFollowJs = fs.readFileSync(path.join(this._basePath, '..', 'lib', 'custom-cat-follow.js'), 'utf8');
      html = html.replace('<!-- custom-cat-follow-js -->', () => '<script>' + String.fromCharCode(10) + customCatFollowJs + String.fromCharCode(10) + '</script>');
      // JTTY macro model — one copy for the pop-out, this page and the handoff.
      const jttyMacrosJs = fs.readFileSync(path.join(this._basePath, '..', 'lib', 'jtty-macros.js'), 'utf8');
      html = html.replace('<!-- jtty-macros-js -->', () => '<script>' + String.fromCharCode(10) + jttyMacrosJs + String.fromCharCode(10) + '</script>');
      // Spot-table and FT8/FT4/FT2 decode rows — the copies the layout test
      // renders (test/layout-alignment-test.js), so the test measures this page.
      for (const [mark, file] of [['freq-dots-js', 'freq-dots.js'], ['log-freq-field-js', 'log-freq-field.js'], ['log-park-owner-js', 'log-park-owner.js'], ['adif-mode-js', 'adif-mode.js'], ['contact-parks-js', 'contact-parks.js'], ['past-activation-adif-js', 'past-activation-adif.js'], ['logbook-filter-js', 'logbook-filter.js'], ['park-ref-current-js', 'park-ref-current.js'], ['worked-entry-js', 'worked-entry.js'], ['spot-mode-filter-js', 'spot-mode-filter.js'], ['spot-row-js', 'spot-row.js'], ['decode-row-js', 'decode-row.js'], ['worked-roster-js', 'worked-roster.js'], ['worked-overlay-js', 'worked-overlay.js'], ['worked-matrix-js', 'worked-matrix.js'], ['rig-bands-js', 'rig-bands.js'], ['split-up-js', 'split-up.js'], ['vfo-layout-js', 'vfo-layout.js'], ['rig-gain-steps-js', 'rig-gain-steps.js'], ['swr-display-js', 'swr-display.js'], ['supply-voltage-js', 'supply-voltage.js'], ['landmarks-js', 'landmarks.js'], ['scope-view-js', 'scope-view.js'], ['waterfall-palettes-js', 'waterfall-palettes.js'], ['sstv-templates-js', 'sstv-templates.js'], ['favorites-js', 'favorites.js'], ['winlink-mail-view-js', 'winlink-mail-view.js'], ['winlink-my-gateways-js', 'winlink-my-gateways.js'], ['wspr-dbm-js', 'wspr/dbm.js'], ['winlink-mail-actions-js', 'winlink-mail-actions.js'], ['cw-remote-expand-js', 'cw-remote-expand.js'], ['cw-sidetone-commit-js', 'cw-sidetone-commit.js'], ['cw-paddle-memory-js', 'cw-paddle-memory.js'], ['cw-keyer-timing-diag-js', 'cw-keyer-timing-diag.js'], ['pass-wording-js', 'pass-wording.js'], ['wsjtx-mode-notice-js', 'wsjtx-mode-notice.js'], ['freedv-display-mode-js', 'freedv-display-mode.js'], ['data-mode-picker-js', 'data-mode-picker.js'], ['vfo-ptt-row-js', 'vfo-ptt-row.js'], ['ws-liveness-js', 'ws-liveness.js'], ['ptt-release-js', 'ptt-release.js'], ['ptt-client-id-js', 'ptt-client-id.js'], ['error-banner-text-js', 'error-banner-text.js'], ['wheel-tune-js', 'wheel-tune.js'], ['vfo-step-keys-js', 'vfo-step-keys.js'], ['aprs-symbols-js', 'aprs-symbols.js'], ['aprs-stations-js', 'aprs-stations.js'], ['directory-cards-js', 'directory-cards.js'], ['sstv-quiet-wait-js', 'sstv-quiet-wait.js'], ['grid-macros-js', 'grid-macros.js'], ['qrz-link-js', 'qrz-link.js'], ['same-station-js', 'same-station.js'], ['tx-level-js', 'tx-level.js'], ['map-arc-js', 'map-arc.js'], ['msk144-dials-js', 'msk144-dials.js'], ['msk144-pings-js', 'msk144-pings.js'], ['wspr-hop-band-js', 'wspr-hop-band.js'], ['rx-dsp-js', 'rx-dsp.js'], ['filter-step-js', 'filter-step.js']]) {
        const js = fs.readFileSync(path.join(this._basePath, '..', 'lib', file), 'utf8');
        html = html.replace('<!-- ' + mark + ' -->', () => '<script>' + String.fromCharCode(10) + js + String.fromCharCode(10) + '</script>');
      }
      // APRS phase 6: the APRS window's own icons (window.AprsIcons), drawn the same here.
      const aprsIconsJs = fs.readFileSync(path.join(this._basePath, 'aprs-icons.js'), 'utf8');
      html = html.replace('<!-- aprs-icons-js -->', () => '<script>' + String.fromCharCode(10) + aprsIconsJs + String.fromCharCode(10) + '</script>');
      // Logbook edit/delete identity (#988): the same rule as the desktop Logbook.
      const qsoIdentityJs = fs.readFileSync(path.join(this._basePath, '..', 'lib', 'qso-identity.js'), 'utf8');
      html = html.replace('<!-- qso-identity-js -->', () => '<script>' + String.fromCharCode(10) + qsoIdentityJs + String.fromCharCode(10) + '</script>');
    } catch (err) {
      console.error('[Echo CAT] Failed to inline cq-target.js:', err.message);
    }

    // The six ECHOCAT looks (#376): the resolver and the picker before the
    // pre-paint script, and the design tokens ahead of the page's own sheet.
    let tokensCss = '';
    try {
      for (const [mark, file] of [['app-theme-js', 'app-theme.js'], ['look-picker-js', 'look-picker.js']]) {
        const js = fs.readFileSync(path.join(this._basePath, '..', 'lib', file), 'utf8');
        html = html.replace('<!-- ' + mark + ' -->', () => '<script>' + String.fromCharCode(10) + js + String.fromCharCode(10) + '</script>');
      }
      tokensCss = fs.readFileSync(path.join(this._basePath, 'tokens.css'), 'utf8');
    } catch (err) {
      console.error('[Echo CAT] Failed to inline the theme files:', err.message);
    }

    // Replace the stylesheet link with inlined CSS
    // Use arrow function replacements to avoid $-substitution in content
    // (e.g. '$' in Morse code table would be interpreted as $' = "text after match")
    html = html.replace(
      /<link rel="stylesheet" href="remote\.css">/,
      () => `<style>\n${tokensCss}\n</style>\n<style>\n${css}\n</style>`
    );

    // Inject auth mode so the connect screen can be pre-hidden. This
    // MUST agree with the WS `auth-mode` message computed in
    // _handleConnection — otherwise the renderer pre-hides the connect
    // screen for one mode while the wire demands the other, leaving a
    // dead main-UI shell with no spots/freq and no reachable token
    // entry (regression 2026-06-13: tunnel ON + no token → injected
    // 'none' but WS sent 'token'). Tunnel exposure only forces token
    // auth for connections that actually arrived via the tunnel / a
    // public source; LAN/Tailscale callers still auto-auth (the free
    // web path). See _isTunnelOrPublicRequest.
    //
    // ECHOCAT Web (2026-09-11): the HTTP gate (decideHttpGate) passes
    // its authMode in as authModeOverride — 'cookie' for a browser that
    // signed in through POTACAT Cloud — and the WS side derives ITS
    // answer from the same cookie via wsAuthModeFor. Both come from
    // lib/echocat-web-gate.js, whose tests assert they agree for every
    // combination, which is the guard against the 2026-06-13 drift.
    const requiresAuth = this._requireToken || (this._tunnelExposed && fromTunnel);
    const authMode = authModeOverride || (requiresAuth ? 'token' : 'none');

    // Note: connect screen visibility handled by JS via __authMode and auth-ok

    // Replace the script tag with inlined JS + auth mode
    html = html.replace(
      /<script src="remote\.js"><\/script>/,
      () => `<script>window.__authMode="${authMode}";\n${js}\n</script>`
    );

    // Inline Leaflet CSS + JS for activation map
    const leafletCssPath = path.join(__dirname, '..', 'node_modules', 'leaflet', 'dist', 'leaflet.css');
    const leafletJsPath = path.join(__dirname, '..', 'node_modules', 'leaflet', 'dist', 'leaflet.js');
    try {
      if (fs.existsSync(leafletCssPath)) {
        const leafletCss = fs.readFileSync(leafletCssPath, 'utf8');
        html = html.replace('<!-- leaflet-css -->', () => `<style>\n${leafletCss}\n</style>`);
      }
      if (fs.existsSync(leafletJsPath)) {
        const leafletJs = fs.readFileSync(leafletJsPath, 'utf8');
        html = html.replace('<!-- leaflet-js -->', () => `<script>\n${leafletJs}\n</script>`);
      }
    } catch (err) {
      console.error('[Echo CAT] Failed to inline Leaflet:', err.message);
      this.emit('log', `Failed to inline Leaflet: ${err.message}`);
    }

    return html;
  }

  // --- ECHOCAT Web over POTACAT Cloud (HTTP half) ---

  /**
   * The HTTP half of the web gate. The decision is the pure decideHttpGate
   * (lib/echocat-web-gate.js); this wrapper supplies the lookups and does
   * the one async piece: a pass cookie whose session is not in memory (the
   * desktop restarted since the guest signed in) is re-validated with the
   * cloud through the same validator the WS pass branch uses, so a live
   * pass survives a restart without the guest re-opening their link.
   */
  /**
   * "Require token" for this one request: the operator's switch, or, with
   * the Cloud Tunnel on, a caller on this PC that is not POTACAT's own page
   * in a local browser (WebGate.loopbackNeedsToken: a script, another
   * program, or a local reverse proxy that is not the tunnel). `upgrade`:
   * a WebSocket, which must also carry this server's Origin.
   */
  _requireTokenFor(req, upgrade) {
    return !!this._requireToken || this._loopbackNeedsToken(req, upgrade);
  }

  _loopbackNeedsToken(req, upgrade) {
    return WebGate.loopbackNeedsToken({
      tunnelExposed: this._tunnelExposed,
      remoteAddress: req && req.socket && req.socket.remoteAddress,
      headers: (req && req.headers) || {},
      upgrade: !!upgrade,
    });
  }

  async _decideWebGate(req, pathname, fromTunnel) {
    const gated = !!(this._tunnelExposed && fromTunnel);
    const cookies = gated ? WebGate.parseCookieHeader(req.headers.cookie) : {};
    if (gated && cookies[WebGate.COOKIE_PASS] && !cookies[WebGate.COOKIE_DEVICE]) {
      await this._revalidatePassCookie(cookies[WebGate.COOKIE_PASS], req);
    }
    return WebGate.decideHttpGate({
      tunnelExposed: this._tunnelExposed,
      fromTunnel,
      requireToken: this._requireTokenFor(req, false),
      hasToken: !!this._token,
      method: req.method,
      pathname,
      cookies,
      findDevice: (t) => this._findDeviceByToken(t),
      findPassSession: (sid) => this._passGateSessions.get(sid) || null,
    });
  }

  async _revalidatePassCookie(value, req) {
    const parsed = WebGate.parsePassCookie(value);
    if (!parsed || !this._passValidator) return;
    const known = this._passGateSessions.get(parsed.sessionId);
    if (known && known.code === parsed.code) return;
    const now = Date.now();
    if ((this._passGateDenied.get(parsed.sessionId) || 0) > now) return;
    // Counts against the same per-visitor budget as the POSTs: a stale
    // cookie replayed by a scanner is a failed credential like any other.
    const key = WebGate.FailureRateLimiter.keyFor(req.headers, req.socket && req.socket.remoteAddress);
    if (!this._tunnelPostLimiter.check(key, now).allowed) return;
    let profile = null;
    try { profile = await this._passValidator(parsed.code, parsed.sessionId); }
    catch { return; } // Cloud did not answer: not a refusal, ask again on the next request (#541)
    if (profile && profile.code && String(profile.code).toLowerCase() === parsed.code) {
      this._rememberPassGateSession(parsed.sessionId, profile);
      this._tunnelPostLimiter.record(key, 200, now);
      this.emit('log', `[Web] Guest Pass cookie re-validated: code=${parsed.code.slice(0, 4)}**** (desktop restarted since sign-in)`);
    } else {
      this._passGateDenied.set(parsed.sessionId, now + 60_000);
      if (this._passGateDenied.size > 1000) this._passGateDenied.delete(this._passGateDenied.keys().next().value);
      this._tunnelPostLimiter.record(key, 404, now);
    }
  }

  _rememberPassGateSession(sessionId, profile) {
    const exp = profile && profile.expires_at ? Date.parse(profile.expires_at) : NaN;
    this._passGateSessions.set(sessionId, {
      code: String(profile.code).toLowerCase(),
      expiresAt: Number.isFinite(exp) ? exp : null,
    });
    // One entry per guest sign-in; 200 is generous for a single station.
    if (this._passGateSessions.size > 200) this._passGateSessions.delete(this._passGateSessions.keys().next().value);
  }

  /**
   * WebSocket upgrade gate (ws verifyClient), before any frame is exchanged.
   * 1. A browser page that is not ours: an Origin header that is present
   *    and fails WebGate.originAllowed. Native clients (the ECHOCAT app,
   *    desktop-to-desktop over Node ws) send no Origin and pass. Without
   *    this, a page from any web site open in a browser on the LAN was
   *    authenticated as the owner by the local-trust branch.
   * 2. A public source with the Cloud Tunnel off and no token set
   *    (WebGate.publicDirectMode).
   * A refused upgrade gets HTTP 403 with a short reason and one log line.
   * The cookie path keeps its own Origin check (_webCookieAuthFor).
   */
  _verifyUpgrade(info, cb) {
    const req = info && info.req;
    const headers = (req && req.headers) || {};
    const addr = (req && req.socket && req.socket.remoteAddress) || 'unknown';
    const origin = headers.origin;
    if (origin != null && origin !== '' && !WebGate.originAllowed(origin, headers.host, this._altHosts.cloudHost)) {
      const shown = String(origin).replace(/[^\x20-\x7e]/g, '?').slice(0, 100);
      this._logRefusedOnce('origin-ws', `[Echo CAT] WebSocket refused from ${addr}: page origin ${shown} is not this server`);
      cb(false, 403, WebGate.ORIGIN_REFUSED_REASON);
      return;
    }
    const fromTunnel = RemoteServer._isTunnelOrPublicRequest(headers, req && req.socket && req.socket.remoteAddress);
    const pub = WebGate.publicDirectMode({
      fromTunnel, tunnelExposed: this._tunnelExposed, requireToken: this._requireToken, hasToken: !!this._token,
    });
    if (pub === 'refuse') {
      this._logRefusedOnce('public-ws', `[Echo CAT] WebSocket refused from the internet (${this._visitorIp(req, fromTunnel)}): no ECHOCAT token is set`);
      cb(false, 403, WebGate.PUBLIC_REFUSED_REASON);
      return;
    }
    cb(true);
  }

  /** One log line per kind of refusal per minute, so a page or a scanner
   *  that retries cannot flood the log. */
  _logRefusedOnce(kind, line) {
    const now = Date.now();
    if (!this._refusalLogAt) this._refusalLogAt = new Map();
    if ((this._refusalLogAt.get(kind) || 0) > now) return;
    this._refusalLogAt.set(kind, now + 60_000);
    console.log(line);
    this.emit('log', line);
  }

  /** Browser-only endpoints and cookie-authenticated upgrades: the Origin
   *  must be present AND be us. Browsers always send Origin on a fetch
   *  POST and on a WebSocket upgrade; a cookie without one is not a
   *  browser we served. See originAllowed for the host rules. */
  _browserOriginOk(req) {
    const origin = req.headers.origin;
    if (!origin) return false;
    return WebGate.originAllowed(origin, req.headers.host, this._altHosts.cloudHost);
  }

  /** The visitor's address for logs: cf-connecting-ip over the tunnel
   *  (the socket peer is cloudflared on loopback), else the socket. */
  _visitorIp(req, fromTunnel) {
    if (fromTunnel && req.headers['cf-connecting-ip']) return String(req.headers['cf-connecting-ip']).split(',')[0].trim();
    return (req.socket && req.socket.remoteAddress) || 'unknown';
  }

  /** Tunnel-sourced POST throttle (FailureRateLimiter). Answers 429 and
   *  returns false when the visitor is cooling down; otherwise arms a
   *  record of the eventual status so failures escalate. LAN callers
   *  are never throttled. */
  _tunnelPostAllowed(req, res, fromTunnel) {
    if (!fromTunnel) return true;
    const key = WebGate.FailureRateLimiter.keyFor(req.headers, req.socket && req.socket.remoteAddress);
    const verdict = this._tunnelPostLimiter.check(key);
    if (!verdict.allowed) {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Retry-After': String(verdict.retryAfterSec),
      });
      res.end(JSON.stringify({ error: 'rate_limited', retryAfterSec: verdict.retryAfterSec }));
      return false;
    }
    res.once('finish', () => { try { this._tunnelPostLimiter.record(key, res.statusCode); } catch {} });
    return true;
  }

  // --- WebSocket ---

  _handleConnection(ws, req) {
    const addr = req.socket.remoteAddress;
    console.log(`[Echo CAT] New connection from ${addr}`);
    this.emit('log', `New connection from ${addr}`);

    // Nobody is displaced at TCP-open time. The new socket hasn't proven
    // anything yet: a port scan, a TLS failure, an unauthenticated peer.
    // A connection is admitted (and displaces anyone) only once it is
    // real: after a credential (auth, or a Cloud cookie) on the token
    // paths, and after its hello when no token is required. K3SBP
    // 2026-05-30 (iPhone-vs-iPad ping-pong at TCP-open) and 2026-11-26
    // (a local socket that never said hello took the phone off FT8: the
    // no-token path still admitted at connect, before any hello).

    ws._authenticated = false;
    ws._remoteAddress = addr || '';
    // For kicked.byHost / byName if this connection takes the rig: the
    // visitor's own address over the Cloud Tunnel, and whether it is this PC.
    ws._peerHost = KickedBy.peerHost(req.headers, addr);
    ws._fromThisComputer = KickedBy.isThisComputer(req.headers, addr);
    // Anchor for the per-message inline size logger in _sendTo() — set
    // here at handler entry so even the server-hello send is included
    // in the diagnostic window.
    ws._connectedAtMs = Date.now();
    // Protocol version of the connected peer. v0 = legacy browser ECHOCAT
    // (does not send a `hello`). Bumped to whatever the peer advertises
    // as soon as we receive their `hello` frame. See lib/echocat-protocol.js.
    ws._protocolVersion = 0;
    ws._clientPlatform = '';
    ws._clientVersion = '';
    ws._clientCapabilities = [];

    // Send our `hello` first. Legacy browser clients ignore unknown
    // message types so this is safe to send unconditionally.
    this._sendTo(ws, protocol.buildServerHello({
      serverVersion: this._serverVersion || '',
      // Advertise responder capabilities so the client can gate instead of
      // blind-timing-out. 'diagnostic-snapshot': this desktop answers the
      // mobile's request-diagnostic (Unified Bug Report); an older desktop
      // omits it, letting the phone show "older POTACAT?" immediately.
      // cw-key-stream: the client may key with timed elements from its own
      // keyer (cw-key) instead of forwarding paddle contacts (paddle).
      capabilities: ['idle-mode', 'diagnostic-snapshot', 'spot-target', 'rx-gain-sync', 'tx-gain-sync', 'tx-slot-lock', 'hunt-targets', 'hunt-filters', 'rig-bands', 'award-tables', 'tx-drive', 'rx-level', 'tune-step', 'js8', 'activity', 'scope', 'cw-key-stream',
        // cw-mode-ultimatic (2026-12-14): cw-config, cw-config-ack and the
        // settings' cwKeyerMode carry 'ultimatic'; an older desktop acks it as iambicB.
        'cw-mode-ultimatic',
        // log-tx-power (ECHOCAT #85): a log-qso txPower (watts) is logged as TX_PWR.
        'log-tx-power',
        // SSTV (2026-09-29): pack-claim sync, FSK ID call on gallery records +
        // S2C sstv-rx-fskid, and a guest's sstv-photo checked against the pass
        // (refusal = sstv-tx-status {state:'rx', error}). The app gates on these.
        'sstv-packs', 'sstv-fskid', 'sstv-guest-check',
        // FDV1 (2026-11-16, agreed with ECHOCAT): decoded FreeDV speech is on the
        // phone's audio track, and freedv-status is sent. Whether this machine
        // can decode is in freedv-status, not here.
        'freedv-remote-rx',
        // APRS phase 6 (2026-11-18): aprs-state / aprs-stations to a client
        // whose hello lists 'aprs', and its aprs-subscribe / aprs-listen /
        // aprs-igate / aprs-beacon-is (lib/aprs-echocat.js). Internet beacon only.
        'aprs',
        // ECHOCAT ask 2026-11-21: an owner device may turn the Cloud Tunnel on (cloud-tunnel-enable).
        'cloud-tunnel-enable',
        // ECHOCAT ask 2026-11-21: auth-ok carries `cloud` and cloud-state follows its changes.
        'cloud-state',
        // #37: the desktop runs a phone-started scan (scan-control start with
        // filters/dwellSec/fromFreqKhz) in its main process, phone locked or not.
        'scan-remote-v1',
        // #357: sstv-photo takes freqKhz and the radio is tuned there before
        // the picture keys; every picture that is not sent ends in
        // sstv-tx-status {state:'rx'|'auto-rx', error}, never silence.
        'sstv-send-tune',
        // #326: sstv-photo takes waitQuiet; a held picture is sstv-tx-status
        // {state:'waiting', waitedSec, maxWaitSec, quietSec, quietNeedSec, heard};
        // sstv-send-now sends it, sstv-halt-tx drops it.
        'sstv-wait-quiet',
        // #327: SSTV text layers carry face / outline / shadow / spacing
        // (lib/sstv-templates.js layerStyle), in sstv-compose-state and templates.
        'sstv-text-styles',
        // #279: the settings blob carries sstvTxPowerW (watts or null); a device
        // may show it and save it with save-settings. The shack applies it.
        'sstv-tx-power',
        // #1041: qso-milestone is sent at 1, 10, 25, 50, 100 and 250 contacts a day
        // ("First contact today" / "N contacts today"; never 150, 200 or 500, mega
        // always false), and log-ok carries `dupe` (boolean).
        'qso-sounds',
        // #329: a tune with no radio control listens through an SDR that
        // covers it (lib/listen-source.js routeWithoutRig) instead of tune-blocked.
        'sdr-tune-without-rig',
        // #329: directory carries landmarkFavorites / channelFavorites; C2S favorite-set {kind, id, on}.
        'favorites',
        // Hidden and skipped spots are one desktop-owned list (S2C spot-hides,
        // C2S hide-spot / unhide-spot / skip-spot). Skips live in memory until
        // 0000Z. potacat-app docs/desktop-handoffs/spot-hides-sync-contract.md.
        'spot-hides',
        // S2C rig-presets {presets, byMode, rigId, caps} hydrated at connect,
        // C2S apply-rig-preset {id} / rig-presets-update {presets, byMode}
        // (Guest Pass refused → S2C rig-presets-refused). Named TX power /
        // RF gain / AF gain sets; the shack applies the assigned one on a
        // mode-family change. potacat-app docs/desktop-handoffs/rig-presets.md.
        'rig-presets',
        // The desktop VFO window's pieces for a device VFO pane (iPhone Duo,
        // potacat-app docs/desktop-handoffs/duo-vfo-pane.md): S2C tuned-spot
        // {ops}, S2C swr-guard-state + C2S swr-guard-override, C2S atu-tune,
        // and tx-eq-get/-set/-state/-save-rig-default in the registry.
        // status.meters {smeter, swr, alc, power} needs no capability.
        'tuned-spot', 'swr-guard-state', 'atu-tune', 'tx-eq',
        // S2C tune-own-power-ask {rigId, rigName, title, text, tuneLabel,
        // cancelLabel}: sent instead of tuning when a device's atu-tune carried
        // ownPowerAsk:true and the radio's power cannot be set by POTACAT
        // (FT-857D class) and the owner has not agreed yet. The device shows
        // it and, on Tune now, sends atu-tune {ownPowerOk:true, rigId}.
        'tune-own-power-ask',
        // S2C worked-overlay {show, scope, band, mode, confirmedOnly, states,
        // countries, counts} hydrated at connect and pushed on every change;
        // C2S worked-overlay-set {states?, countries?, scope?, confirmedOnly?}
        // (Guest Pass refused → S2C worked-overlay-refused). Polygons at
        // GET /geo/worked-overlay.json. Worked-states / countries map tints.
        // potacat-app docs/desktop-handoffs/worked-overlay.md.
        'worked-overlay',
        // Winlink email through the shack's Pat (S2C winlink-state/-mailbox/
        // -session hydrated at connect for the owner; C2S winlink-* requests).
        // Guest Pass refused. potacat-app docs/desktop-handoffs/winlink-mail.md.
        'winlink',
        // C2S winlink-account-check / -set-password / -register /
        // -recovery-email-get / -set: the Winlink account from a device.
        'winlink-account',
        // #462 / #475: C2S winlink-move {box, mid, to} (Archive, Move to
        // Inbox / Sent, Restore), the Deleted folder (box 'deleted': listed,
        // read, restored, winlink-delete there = for good), winlink-delete
        // elsewhere moves to Deleted, winlink-state.deletedDays.
        'mail-folders-v2',
        // C2S winlink-mail-view {open}: this device's Mail tab is open (sent
        // again after each auth-ok). The radio stays on the gateway after a
        // session while any Mail view is open, as with the desktop window.
        'winlink-mail-view',
        // #585 phase 4: winlink-favourite carries mine, note, via, bw and was
        // (op 'edit'), checked here with lib/winlink-my-gateways.js, and
        // winlink-state.favourites carries them back. An older shack drops the
        // fields and saves a plain favourite; a client says so on its Add form.
        'winlink-mine',
        // #1085: C2S jtcat-full-auto-cq.txOn (a remote JTCAT window's Run
        // click): TX on with the start, left off when the start is refused.
        // S2C jtcat-ultracat-state.code names the cause of a refused start.
        // A client without it sends a separate jtcat-enable-tx (the old way).
        'jtcat-run-tx-on',
        // Winlink catalog requests: C2S winlink-catalog-get / -request {ids} /
        // -request-list / -star, S2C winlink-catalog and winlink-catalog-queued,
        // and winlink-state.catalog (a stamp: ask again when it changes).
        'winlink-catalog',
        // S2C operators {active, profiles} + C2S log-qso.logAs: log a QSO for
        // another operator set up on this desktop (KD9WI). Guest Pass refused.
        'log-as',
        // C2S set-activator-park.onAirCallsign + S2C activator-state.onAirCallsign:
        // the activation's on-air call (G8LIY/P) → STATION_CALLSIGN on its QSOs.
        // potacat-app docs/desktop-handoffs/activation-onair-callsign.md.
        'activation-onair-call',
        // C2S set-activator-park.end:true ends the activation here (hunter
        // mode, no refs). A 1.12.0 shack set appMode 'activator' on EVERY
        // set-activator-park, so an end sent there would leave it in activator
        // mode with no park: clients send end only when this is listed.
        'activation-end',
        // S2C activation-ended {refs, reason 'day'|'idle', text}: a forgotten
        // activation ended by itself (GitHub #147); show text as a notice.
        'activation-auto-end',
        // #146: an activation start never moves the radio by itself. C2S
        // set-activator-park.tuneTo {freqKhz, mode}; S2C activation-tune-ask
        // {id, freqKhz, mode, rigs, text, ...}; C2S activation-tune-answer
        // {id, tune, rigId?}. docs/activation-ask-before-tune.md.
        'activation-ask-tune',
        // log-qso.logAs may be an ARRAY of operators: one record each, in each
        // one's own logbook ("Log as: both", KD9WI 2026-10-17). An older
        // desktop would refuse an array outright, so send one only with this.
        'log-as-multi',
        // Settings blob clusterNodeChoices [{id,name,host,enabled}] + C2S
        // set-cluster-node {id, enabled}: pick the saved DX cluster nodes
        // from the Spots Source menu (LZ3AW item 1). Spots also carry
        // `spotter`, `cqZone` and `ituZone` (items 2 and 30).
        'cluster-node-choice',
        // Settings blob `watchlist` (raw string) + C2S watchlist-edit
        // {add?, remove?, reqId?} -> watchlist-result {ok, error?, reqId,
        // added, removed}; owner only (a Guest Pass gets no watchlist).
        'watchlist-sync',
        // log-qso takes ONE contact: callsign and sigInfo may be comma lists
        // (multi-op, n-fer), qsoAt is the exchange time; the desktop writes
        // one record per call x park x activation ref and re-spots once
        // (logContact). Without this, send one log-qso per callsign.
        'log-contact',
        // sstv-get-gallery {thumbs:true} → 160 px JPEG records (thumb:true), and
        // sstv-get-gallery-image {filename} → sstv-gallery-image {dataUrl}.
        'sstv-gallery-thumbs',
        // JTTY (WSJT-X 3.2 keyboard/contest mode, 2026-10-04): jtcat-set-mode
        // accepts 'JTTY'; S2C jtcat-jtty-rx message updates (replayed on
        // connect), C2S jtcat-jtty-send / jtcat-jtty-set-profile, S2C
        // jtcat-jtty-refused. potacat-meta work/open/jtty-mobile.md.
        'jtty',
        // Billing (2026-10-14): cloud-status carries `subscription` (with the
        // server's billing object), S2C cloud-billing-state / cloud-checkout-
        // state, C2S cloud-stripe-checkout {plan} / cloud-stripe-portal →
        // cloud-stripe-result {url}. The client opens the URL itself.
        'cloud-billing',
        // FT8 (2026-10-18): jtcat-reply with the text of a Fox's compound
        // message that has no half for us ("A RR73; B <FOX> -04") calls the
        // fox as a Hound (TX >= 1000 Hz, base call, no 73) even with Hound off.
        // An older desktop would call it as an ordinary station inside the
        // fox's 300-900 Hz zone, so the app gates the tap on this.
        'jtcat-fox-call',
        // JTTY message styles (2026-10-18): the settings blob carries
        // jttyMacroStyle ('ft8' default | 'contest') and jttyFt8Macros, and a
        // save-settings of either is echoed as settings-update.
        // potacat-meta work/open/jtty-ft8-style-mobile.md.
        'jtty-ft8-style',
        // Shack clock from the device (2026-10-25): C2S clock-probe {t0, seq}
        // → clock-probe-reply {t0, seq, t1, t2} (asker only, raw clock), C2S
        // clock-apply {offsetMs, rttMs, samples} → clock-apply-result. The
        // correction drives FT8/FT4/FT2/WSPR/JTTY timing, never the OS clock.
        // potacat-app docs/desktop-handoffs/clock-from-phone.md.
        'clock-from-device',
        // Guest Pass hopping (Casey 2026-10-27; potacat-app
        // docs/desktop-handoffs/guest-pass-hopping.md). pass-leave: C2S
        // pass-leave {} → S2C pass-left {}, then the shack closes; the rig is
        // free at once and the guest keeps the pass. pass-pause: an owner
        // device that connects while a guest holds the rig waits (auth-ok
        // carries passGuest) until it sends pass-take-over {}; the guest is
        // told pass-paused and later pass-resumed. A refused second guest gets
        // auth-fail {code: 'rig_in_use', by: 'guest' | 'owner'}.
        'pass-leave', 'pass-pause',
        // Guest Pass states (#541 step 2, lib/pass-state.js): a client that
        // says 'pass-state' in its hello gets S2C pass-state {state, reason,
        // endsAt, takeAt?, message?, device?} on connect and on every change,
        // and passState on a refused Guest Pass auth-fail. A second device on
        // the same pass session is admitted waiting (other-device) instead of
        // taking the radio; C2S pass-claim swaps them. Older clients keep
        // pass-paused / pass-resumed / kicked. The hand-back rule (#200 step
        // 4): after 5 minutes without owner activity the guest is told
        // waiting/owner-idle and may send C2S pass-take-back {} (granted only
        // then; otherwise the current pass-state comes back). No automatic
        // hand-back: an older client waits for the owner's Give it back.
        'pass-state',
        // A device's OWN voice recording, played once out the rig and never
        // stored: C2S voice-macro-play-audio {audio, label?} (base64 m4a, the
        // voice-macro-sync encoding, at most VOICE_PLAY_AUDIO_MAX), C2S
        // voice-macro-stop {} (stops any macro and unkeys), S2C
        // voice-macro-playing {playing, label}. A guest brings their macros to
        // a lent rig instead of keying the owner's recordings (Casey
        // 2026-10-27). potacat-app docs/desktop-handoffs/guest-pass-hopping.md.
        'pass-voice-macros',
        // The shack sends a Guest Pass guest's contacts to the GUEST's cloud
        // logbook itself (POST /v1/passes/:code/sessions/:token/qsos), with
        // the uuid it forwards in qso-attributed. A device that sees this
        // keeps its local copy and stops pushing pass contacts of its own.
        'pass-qso-cloud',
        // "Lend my rig" (Casey 2026-10-27): C2S owner-presence {operating} from
        // an owner device, after auth-ok and on each change; one that never
        // sends it counts as operating. Only an OPERATING owner device keeps a
        // guest off a free rig (a take-over is held until Give it back or the
        // guest's pass-take-back, #200 step 4); a guest who takes the rig
        // moves every owner device to waiting with S2C pass-guest-waiting
        // {callsign, endsAt} (then pass-take-over as after auth-ok.passGuest).
        'owner-presence',
        // This desktop's Remote Launcher runs its own Cloud Tunnel connector
        // (scripts/launcher.js CloudReplica), so https://<cloudHost>/launcher/*
        // answers while POTACAT is down. The phone remembers it per paired
        // device: on an older desktop the tunnel dies with POTACAT, and "no
        // answer" would wrongly read as "your computer is off".
        'launcher-tunnel',
        // The operator's own county at a US park (lib/station-county.js):
        // C2S set-activator-park.county {state, county}; S2C activator-state
        // carries county (the choice) and countyChoices {states, counties}.
        'park-county',
        // The jtcat-spectrum waterfall without an FT8/JS8 engine: the RX audio
        // of a Flex / Icom Network stream or the rig's sound card, while a
        // client is subscribed (jtcat-spectrum-subscribe). Frames carry
        // source 'engine' | 'rx'.
        'rx-spectrum',
        // Band scope zoom: scope-state.spans (Hz, ascending; empty = no zoom)
        // and C2S scope-span { spanHz }. The Flex Direct panadapter, and the
        // FT-710's own scope when its CAT link answers SS05.
        'scope-span',
        // scope-subscribe { bins }: frames peak-held to that many points.
        'scope-bins',
        // C2S scope-anchor { anchor: 'center' }: the FT-710 scope to CENTER.
        'scope-anchor',
        // C2S scope-digital-view { on }: while a device shows FT8 (or its Pan
        // in a digital mode) a Flex pan takes the digital view — centred on
        // the decode window, 3 kHz wide — and scope-state carries
        // centerOffsetHz + decodeWindow, as for the desktop's FT8 strip.
        'scope-digital-view',
        // QSO detail view (Casey 2026-11-27): C2S get-contact-card {reqId, call,
        // idx?, identity?} is answered to that device only with S2C contact-card
        // {reqId, ok, vm} (lib/contact-card.js build()), or {reqId, ok:false, error}.
        // Refused for Guest Pass: it reads the owner's log and QRZ.
        'contact-card',
        // C2S scope-digital-view { on, view: 'winlink' }: while a device's Mail
        // tab shows the shack's scope, a Flex pan centres on the Winlink
        // modem's channel at its RF position, 6 kHz wide; scope-state carries
        // centerOffsetHz + decodeWindow (the channel). The pan takes the same
        // view by itself while a Winlink radio session runs.
        'scope-winlink-view'],
      rigModel: this._rigModel || '',
      // The clock the modes run on, so a device's FT8 period bar matches.
      now: StationClock.now(),
    }));

    // Tell the phone which auth mode to show. Cloud Tunnel exposure
    // forces token auth on the wire even if the operator has not
    // configured the legacy single-shared token, because the public
    // <callsign>.potacat.com hostname is enumerable and ham callsigns
    // are FCC-public — without this gate any DNS-savvy attacker could
    // hit the tunnel and auto-auth into a live rig. Paired-device
    // tokens (per-device, minted via /api/pair) and Guest Pass codes
    // are the accepted credentials in that mode; both are already
    // handled by the auth-message branch below. K3SBP 2026-06-02.
    // Tunnel exposure forces token auth only for connections that
    // actually arrived via the tunnel / a public source (cf-ray /
    // cf-connecting-ip or a public IPv4). A LAN/Tailscale caller is
    // never reachable by the DNS-savvy attacker the comment above
    // warns about, so it keeps the historical local-trust auto-auth —
    // this is the free, no-app web path. The HTTP layer already gates
    // the same way (the 503 stub + injected __authMode), so all three
    // now agree: HTTP stub, injected authMode, and WS authMode.
    //
    // ECHOCAT Web over POTACAT Cloud (2026-09-11): a browser that
    // signed in through login.potacat.com carries an HttpOnly __Host-
    // cookie on the upgrade (an owner device token from /api/pair-account
    // {web:true}, or a Guest Pass session from /api/pass-gate). The page
    // never held the credential, so it cannot send an 'auth' message —
    // the cookie IS the auth, and this is where it is honoured. The
    // decision is wsAuthModeFor (lib/echocat-web-gate.js), the sibling
    // of the HTTP decideHttpGate that served the SPA with
    // __authMode="cookie"; the tests assert the two agree for every row.
    const fromTunnel = RemoteServer._isTunnelOrPublicRequest(
      req.headers, req.socket && req.socket.remoteAddress);
    ws._fromTunnel = fromTunnel;   // per-device pacing (band scope frames)
    const webAuth = this._webCookieAuthFor(req, fromTunnel);
    // With the Cloud Tunnel on, a socket from this PC signs in without a
    // token only from POTACAT's own page in a local browser (_requireTokenFor).
    const authMode = WebGate.wsAuthModeFor({
      requireToken: this._requireTokenFor(req, true),
      hasToken: !!this._token,
      tunnelExposed: this._tunnelExposed,
      fromTunnel,
      cookieAuth: !!webAuth,
    });
    if (authMode === 'refuse') {
      // _verifyUpgrade refuses this at the upgrade; this is the backstop
      // for a tunnel state that changed in between.
      this._sendTo(ws, { type: 'auth-fail', reason: WebGate.PUBLIC_REFUSED_REASON });
      try { ws.close(1008, WebGate.PUBLIC_REFUSED_REASON); } catch {}
      return;
    }
    const requiresAuth = authMode !== 'none';
    this._sendTo(ws, { type: 'auth-mode', mode: authMode });

    // If no auth is required (LAN-only deployment, no token, no
    // public tunnel), the historical local-trust policy holds: no
    // credential is asked for. But the socket is signed in only when its
    // hello arrives (_admitLocalTrust from the hello handler), never at
    // connect: one that never says hello is never a client, displaces no
    // one, has nothing it sends acted on, and the auth timer below closes
    // it. Every current client sends hello first (docs/echocat-protocol.md
    // "Connection lifecycle").
    if (!requiresAuth) {
      ws._admitOnHello = true;
    } else if (webAuth && webAuth.device) {
      // Owner browser: the same per-device path the 'auth' message
      // takes, so revokeDevice/listPairedDevices/expiry all apply.
      this._authenticateWsWithDevice(ws, req, webAuth.device, { via: 'cookie' });
    } else if (webAuth && webAuth.pass) {
      // Guest browser: _authenticatePass re-validates with the cloud and
      // does its own auth-ok + pass hydration (NOT _hydrateClient).
      this._authenticatePass(ws, { passCode: webAuth.pass.code, sessionId: webAuth.pass.sessionId }, req);
    }

    // Auth timeout: any connection that did not auto-authenticate
    // above must present a valid credential within 10 seconds.
    // Previously this timer was armed only when requireToken was
    // true, which meant tunnel-exposed connections could sit open
    // forever consuming a slot. Now it fires whenever auto-auth
    // didn't happen, regardless of which secure mode is responsible.
    const authTimer = ws._authenticated ? null : setTimeout(() => {
      if (!ws._authenticated) {
        if (ws._admitOnHello) this.emit('log', `Closing a connection from ${addr || 'unknown'} that never said hello`);
        this._sendTo(ws, { type: 'auth-fail', reason: 'Timeout' });
        ws.close();
      }
    }, this._authTimeoutMs);

    ws.on('message', (raw) => {
      if (ws._closingTooBig) return;
      // Before sign-in only hello and auth are read: a frame over the
      // pre-auth limit closes the socket here, before it is parsed. A
      // local-trust socket is signed in from its hello on.
      if (WsLimits.preAuthFrameTooBig(raw, ws._authenticated)) {
        ws._closingTooBig = true;
        this.emit('log', `WS closed: a ${WsLimits.frameBytes(raw)}-byte frame before sign-in (limit ${WsLimits.PRE_AUTH_MAX_FRAME}) from ${addr || 'unknown'}`);
        try { ws.close(WsLimits.CLOSE_TOO_BIG, WsLimits.PRE_AUTH_CLOSE_REASON); } catch { try { ws.terminate(); } catch {} }
        return;
      }
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      // Debug kiwi messages
      if (msg.type && msg.type.startsWith('kiwi')) {
      }
      // Treat any inbound app-level message as liveness. K3SBP
      // 2026-05-30: iOS 26.5's URLSessionWebSocketTask appears to
      // not auto-respond to RFC 6455 PING control frames in some
      // configurations, so the WS-protocol pong listener below was
      // missing every heartbeat and the server was terminating
      // healthy clients at ~60s. The phone sends a JSON ping every
      // 2s; that's plenty of liveness signal without needing the
      // protocol-level handshake to work.
      ws._isAlive = true;
      ws._missedPings = 0;
      this._handleMessage(ws, msg, req);
    });

    // Server-side heartbeat: detect zombie connections when phone tab is
    // closed without sending a proper WebSocket close frame.
    //
    // Tolerate up to 3 consecutive missed pings (~45s) instead of the
    // previous 1-miss / ~30s. iOS routinely suspends apps for 30+
    // seconds in the background, and the phone's foreground-reconnect
    // (mobile Build #4) brings the WebSocket back fast on unlock —
    // but we'd been killing the connection before the unlock landed,
    // forcing a heavyweight reconnect-and-rehydrate every time.
    ws._isAlive = true;
    ws._missedPings = 0;
    ws.on('pong', () => { ws._isAlive = true; ws._missedPings = 0; });
    ws._heartbeat = setInterval(() => {
      if (!ws._isAlive) {
        ws._missedPings++;
        if (ws._missedPings >= 3) {
          console.log(`[Echo CAT] Client heartbeat timeout — ${ws._missedPings} missed pings, closing`);
          clearInterval(ws._heartbeat);
          ws._heartbeat = null;
          ws.terminate();
          return;
        }
      }
      ws._isAlive = false;
      try { ws.ping(); } catch {}
    }, 15000);

    ws.on('close', (code, reasonBuf) => {
      if (authTimer) clearTimeout(authTimer);
      if (ws._heartbeat) { clearInterval(ws._heartbeat); ws._heartbeat = null; }
      // Diagnostic logging for the iOS reconnect-loop case. Close codes:
      //   1000 normal, 1001 going-away (app backgrounded), 1006 abnormal
      //   (no close frame — socket died), 1008 policy violation, 1009
      //   message too big, 1011 internal error.
      const reason = reasonBuf ? reasonBuf.toString('utf8').slice(0, 200) : '';
      const buffered = (typeof ws.bufferedAmount === 'number') ? ws.bufferedAmount : -1;
      this.emit('log', `WS close: code=${code} reason="${reason}" bufferedAmount=${buffered} authed=${!!ws._authenticated}`);
      // Feed the bug report's reconnect counter. Only authed sockets count —
      // port scans and TLS probes aren't reconnects. Recorded here rather than
      // at connect so a client that never authenticates can't inflate it.
      if (ws._authenticated) this._noteClientDisconnect();
      if (!ws._displaced && (ws === this._client || this._clients.has(ws))) {
        this._onClientGone(ws);
      }
      // The guest's device on the air left: their other device, waiting on
      // the same pass session, takes the radio (#541 step 2).
      if (ws._passSession && ws._authenticated && !ws._passStandby) this._promotePassStandby(ws);
      if (ws._passSession && !this.hasActivePassClient()) {
        // Last pass-authed client just dropped. main.js starts the
        // enforcement grace timer off this (cancelled if the guest
        // re-auths in time). The closing ws is already non-OPEN here,
        // so hasActivePassClient only sees OTHER live pass clients —
        // a same-guest reconnect that displaced this socket doesn't
        // trigger a false disconnect.
        this.emit('pass-client-disconnected', { code: ws._passSession.code });
        // A waiting owner device hears the guest is not connected.
        this._refreshGuestWaiting();
      }
    });

    ws.on('error', (err) => {
      console.error('[Echo CAT] WebSocket error:', err.message);
      this.emit('log', `WS error: ${err.message}`);
    });
  }

  _handleMessage(ws, msg, req) {
    if (ws._left) return; // it gave the radio back and is closing
    // v1 hello — the peer's protocol version + platform. A legacy (v0) browser
    // goes straight to auth, which is fine: ws._protocolVersion stays at 0 and the rest of the
    // server treats it like always.
    if (msg && msg.type === 'hello') {
      const v = protocol.validate(msg, protocol.Dir.C2S);
      if (!v.ok) {
        try { ws.close(protocol.CLOSE_CODES.HANDSHAKE_INVALID, 'invalid hello'); } catch {}
        return;
      }
      const compat = protocol.checkCompatibility(msg.protocolVersion);
      if (!compat.compatible) {
        this.emit('log', `Refusing v${msg.protocolVersion} client: ${compat.reason}`);
        try { ws.close(protocol.CLOSE_CODES.PROTOCOL_VERSION_UNSUPPORTED, compat.reason); } catch {}
        return;
      }
      ws._protocolVersion = msg.protocolVersion;
      ws._clientPlatform = String(msg.clientPlatform || '');
      ws._clientVersion = String(msg.clientVersion || '');
      // Capability advertisement (Architecture B, v1.9). Stored on
      // the ws so the saveQsoRecord guard in main.js can check
      // whether to forward an auto-logged QSO (qso-attributed) or
      // surface log-error. Old clients that don't advertise end up
      // with an empty array — the hard-rule path kicks in for them.
      ws._clientCapabilities = Array.isArray(msg.capabilities) ? msg.capabilities.slice() : [];
      // #941: this page's own random id (optional, never logged or sent on).
      // A connection already admitted (a cloud-cookie browser) reads its
      // hello after admission, so check here as well.
      if (PttClientId.valid(msg.pttClientId)) {
        ws._pttClientId = msg.pttClientId;
        if (ws._authenticated && this._releasePttHeldByOwnStaleSocket(ws)) this._broadcastClientsList();
      }
      this.emit('log', `Client hello: protocol=${ws._protocolVersion} platform=${ws._clientPlatform} version=${ws._clientVersion} caps=${JSON.stringify(ws._clientCapabilities)}`);
      // No token required: this hello signs the socket in. The hydrate goes
      // out knowing the capabilities, so none of the catch-ups below apply.
      if (ws._admitOnHello) {
        ws._admitOnHello = false;
        this._admitLocalTrust(ws, req);
        this.emit('client-hello', { platform: ws._clientPlatform, owner: true });
        return;
      }
      // owner: an owner's device already admitted (a cloud-cookie browser
      // auths before its hello). A Guest Pass device is never the owner's.
      this.emit('client-hello', { platform: ws._clientPlatform, owner: !!ws._authenticated && !ws._passSession });
      // #146: a device authenticated before its hello learns of its open question now.
      this._resendTuneAsks(ws);
      // A LAN connection with no token, or a cloud-cookie browser, is
      // authenticated and hydrated BEFORE its hello is read — so the worked
      // history went out on the legacy one-frame path, hit the 256 KB cap and
      // was skipped, and the chunked copy this client can take never
      // followed: check marks "for today only", for good (LZ3AW round 6).
      // Now that we know it can take chunks, send what it missed.
      if (ws._authenticated && ws._workedQsosSkippedForSize
          && ws._clientCapabilities.includes('chunked-worked-qsos')) {
        ws._workedQsosSkippedForSize = false;
        ws._workedQsosSent = false;
        this._sendWorkedQsosCapped(ws);
      }
      // APRS phase 6: a device admitted before its hello learns the APRS state now.
      if (ws._authenticated) this._sendAprsStateTo(ws);
      return;
    }

    // Auth
    if (msg.type === 'auth') {
      // Already authenticated (e.g. token not required) — but still
      // stamp the paired device's lastSeen if the client sent a
      // recognized token. The "no token required" mode auto-auths
      // every connection in _handleConnection before we ever see a
      // msg.token, so device identity for the Settings → Paired
      // Devices list has to land here on a best-effort basis. The
      // mobile client (EchocatClient) sends its device token on auth
      // mode='none' specifically for this. Casey 2026-06-02 hit
      // "never connected" on his iPhone for exactly this reason.
      // A local-trust socket that has not said hello yet is treated the
      // same: the token only names the device (for byName when it takes
      // the rig); its hello is what signs it in.
      if (ws._authenticated || ws._admitOnHello) {
        if (msg.token) {
          const matched = this._findDeviceByToken(msg.token);
          if (matched) {
            matched.lastSeen = new Date().toISOString();
            ws._pairedDevice = matched;
            this.emit('paired-devices-changed', this.listPairedDevices());
            this.emit('paired-device-connected', { deviceId: matched.id, name: matched.name });
          }
        }
        return;
      }

      let authenticated = false;

      // Diagnostic: surface which credential the client presented so a failed
      // auth is debuggable from the log (e.g. a Guest Pass holder that sent a
      // stale device token instead of {passCode, sessionId}). K3SBP 2026-06-11.
      const _sid = msg.sessionId || msg.sessionToken;
      this.emit('log', `Auth attempt: hasToken=${!!msg.token} hasPassCode=${!!msg.passCode} hasSessionId=${!!_sid} mode=${msg.mode || '-'} passValidator=${!!this._passValidator}`);

      if (msg.token && this._token && EchocatToken.sameToken(msg.token, this._token)) {
        // Token mode (legacy single shared token)
        authenticated = true;
      } else if (msg.token) {
        // Per-device token from a paired mobile app. Match against the
        // long-lived token minted during /api/pair. The expiry / sliding
        // TTL / lastSeen / auth-ok sequence is _authenticateWsWithDevice,
        // shared with the ECHOCAT Web cookie branch in _handleConnection.
        const device = this._findDeviceByToken(msg.token);
        if (device) {
          this._authenticateWsWithDevice(ws, req, device, { via: 'token' });
          return;
        }
      } else if (msg.passCode && this._passValidator) {
        // Guest Pass auth (#46a): mobile got the code via cloud /redeem
        // and connects to our cloud_host tunnel using { mode: 'pass',
        // passCode, sessionId }. Validation + PassEnforcement load
        // happen asynchronously — fork to a helper that responds with
        // auth-ok or auth-fail when done.
        this._authenticatePass(ws, msg, req);
        return;
      }

      // Defensive lastSeen stamp for paired devices. This runs AFTER
      // the auth chain so any token-bearing successful auth — including
      // the legacy-token branch and any future auth paths — gets the
      // paired-device list updated. Previously the stamp lived inline
      // in the per-device branch only, which meant:
      //   - Legacy-token-shadow case (a desktop with `_token` configured
      //     happens to share its value with a paired device's token —
      //     possible if the operator copy-pasted between fields) won
      //     the legacy branch first and skipped the stamp, leaving the
      //     UI showing "never connected" for an actively-connected
      //     device.
      //   - Any paired-device entry created on a build that pre-dates
      //     the per-device branch stayed at lastSeen: null indefinitely
      //     even on successful subsequent auths.
      // Now both cases stamp lastSeen correctly. Backwards-compatible —
      // entries with token-only auth that don't match a paired device
      // (e.g. pure legacy single-token deployments) are no-op.
      if (authenticated && msg.token) {
        const matched = this._findDeviceByToken(msg.token);
        if (matched) {
          matched.lastSeen = new Date().toISOString();
          ws._pairedDevice = matched;
          this.emit('paired-devices-changed', this.listPairedDevices());
          this.emit('paired-device-connected', { deviceId: matched.id, name: matched.name });
        }
      }

      if (authenticated) {
        this._finishWsAuth(ws, req);
        console.log('[Echo CAT] Client authenticated');
      } else {
        this._sendTo(ws, { type: 'auth-fail', reason: 'Invalid token' });
      }
      return;
    }

    // Guest Pass hopping: a guest leaving on purpose, an owner device that is
    // waiting to take over, and a guest paused while the owner operates. The
    // last two are not admitted, so everything else they send is dropped by
    // the check below.
    if (ws._authenticated) {
      if (msg.type === 'pass-leave' && ws._passSession) { this._passLeave(ws); return; }
      if (msg.type === 'pass-claim' && ws._passSession) { this._passClaim(ws); return; }
      if (msg.type === 'pass-take-back' && ws._passSession) { this._passTakeBack(ws); return; }
      if (msg.type === 'pass-take-over' && ws._ownerWaiting) { this.takeOverPass('device', ws); return; }
      if (msg.type === 'owner-presence' && !ws._passSession) { this._ownerPresence(ws, msg.operating !== false); return; }
      if (msg.type === 'ping' && (ws._ownerWaiting || ws._passParked)) { this._sendTo(ws, { type: 'pong', ts: msg.ts }); return; }
    }

    // All other messages require auth
    if (!ws._authenticated || !(ws === this._client || this._clients.has(ws))) return;
    // A paired socket whose pairing no longer exists (revoked, expired,
    // unpaired while it was connected) is harmless whatever path forgot to
    // close it: closed here, 4004, before anything it sent is read.
    if (ws._pairedDevice && !this._pairedDevices.some(d => d.id === ws._pairedDevice.id)) {
      this.emit('log', `Device ${ws._pairedDevice.name || ws._pairedDevice.id} sent ${msg.type} after its pairing was removed — closing (4004)`);
      ws._authenticated = false;
      try { this._sendTo(ws, { type: 'revoked', reason: 'Access revoked by the desktop operator' }); } catch {}
      if (ws._heartbeat) { clearInterval(ws._heartbeat); ws._heartbeat = null; }
      try { ws.close(protocol.CLOSE_CODES.AUTH_REVOKED, 'revoked'); } catch {}
      if (this._clients.has(ws) || this._client === ws) this._onClientGone(ws);
      return;
    }
    // A Guest Pass is default-deny: the one wall in front of the whole
    // switch (lib/guest-pass-authority.js). The per-case checks below stay
    // as belt and braces; a type nobody has thought about is refused here.
    if (ws._passSession && !isGuestAllowed(msg.type)) { this._guestRefuse(ws, msg.type, msg.reqId); return; }
    this._requestWs = ws;
    // One transmitter at a time across devices: while another device holds
    // PTT or is mid-CW, anything from this one that would key the radio is
    // refused out loud (echocat review 2026-10-21: only `ptt` was guarded, so
    // a laptop could key CW over the phone's SSB over).
    if (TX_TYPES(msg)) {
      const other = this._otherTransmitter(ws);
      if (other) {
        const label = this._clientLabel(other);
        this._sendTo(ws, { type: 'ptt-refused', by: label, message: label.name + ' is transmitting. Wait for them to unkey.' });
        return;
      }
    }
    if (ACTOR_TYPES.test(msg.type)) {
      this._actorWs = ws;
      this._noteClientAction(ws, msg);
    }
    // The hand-back rule (#200 step 4): an owner device using the radio
    // keeps it the owner's (lib/pass-owner-activity.js; never a guest).
    if (!ws._passSession && this._passPause) {
      const kind = OwnerActivity.fromEchocatMessage(msg);
      if (kind) this.noteOwnerActivity(kind);
    }
    // The guest using the radio, for the owner's take-over dialog (only
    // when and whether, never what: lib/pass-guest-activity.js).
    if (ws._passSession) this._noteGuestMessage(msg);
    if (msg.type === 'jtcat-start') this._jtcatWs = ws;

    switch (msg.type) {
      // APRS phase 6 (lib/aprs-echocat.js): only from a client whose hello
      // listed 'aprs'; anything else is ignored, so an old client sees no
      // change. A Guest Pass never gets here with aprs-beacon-is or
      // aprs-igate: both are denied at the wall (they act under the owner's
      // callsign, lib/guest-pass-authority.js). main.js sends each request to
      // the APRS window's own function.
      case 'aprs-subscribe':
      case 'aprs-listen':
      case 'aprs-igate':
      case 'aprs-find':
      case 'aprs-view':
      case 'aprs-beacon-is':
      case 'aprs-beacon-rf': {
        if (!this._hasCap(ws, 'aprs')) { this.emit('log', 'APRS: ' + msg.type + ' from a client without the aprs capability, ignored'); break; }
        const req = AprsEchocat.parseRequest(msg);
        if (!req) break;
        if (req.type === 'aprs-subscribe') ws._aprsSubscribed = req.on;
        this.emit('aprs-request', { clientId: this._scopeClientId(ws), guest: !!ws._passSession, req });
        break;
      }
      case 'favorite-set': {
        // Star a Landmark or Channel (#329). The owner's settings: a Guest Pass
        // is refused before this switch (favorite-set is not on its allow-list).
        const kind = msg.kind === 'landmark' || msg.kind === 'channel' ? msg.kind : null;
        const id = typeof msg.id === 'string' ? msg.id.trim().slice(0, 64) : '';
        if (!kind || !id) break;
        this.emit('favorite-set', { kind, id, on: msg.on === undefined ? undefined : !!msg.on });
        break;
      }
      case 'tune': {
        const now = Date.now();
        if (now - this._lastTuneTime < 500) break; // rate limit
        this._lastTuneTime = now;
        // #146: an older phone sends its activation-start tune a moment before
        // set-activator-park. Hold its plain tunes briefly; the start drops it.
        if (!ws._passSession && ActivationTuneAsk.isLegacyPhone(ws._clientPlatform, ws._clientCapabilities) && ActivationTuneAsk.isHoldableTune(msg)) {
          if (ws._heldTune) clearTimeout(ws._heldTune.timer);
          const held = { msg, timer: null };
          held.timer = setTimeout(() => {
            if (ws._heldTune !== held) return;
            ws._heldTune = null;
            if (ws.readyState === WebSocket.OPEN) this._handleTune(ws, msg, Date.now());
          }, ActivationTuneAsk.HOLD_MS);
          ws._heldTune = held;
          break;
        }
        this._handleTune(ws, msg, now);
        break;
      }

      case 'activation-tune-answer': {
        if (ws._passSession) break; // never asked (the guest wall refuses it first)
        const id = String(msg.id || '');
        const pending = this._tuneAsks.get(id);
        // The asking device may answer from a new socket after a reconnect.
        const mine = ActivationTuneAsk.isAsker(pending, ws, this._tuneAskerKey(ws)) ? pending : null;
        if (mine) this._tuneAsks.delete(id);
        const a = ActivationTuneAsk.answer(mine, msg, Date.now(), mine ? mine.rigIds : []);
        if (!a.tune) {
          if (a.text) this._sendTo(ws, { type: 'tune-blocked', reason: a.text });
          this.emit('log', `Activation: the device answered ${msg.tune === true ? 'yes too late' : 'no'}; the radio was not moved`);
          break;
        }
        if (this._vfoLocked) {
          this._sendTo(ws, { type: 'tune-blocked', reason: 'VFO Locked — Unlock VFO to change frequency' });
          break;
        }
        this.emit('activation-tune-answer', { freqKhz: a.freqKhz, mode: a.mode, rigId: a.rigId });
        break;
      }

      case 'ptt': {
        const want = !!msg.state;
        const owner = this._pttOwnerWs;
        const ownerLive = owner && owner !== ws && owner.readyState === WebSocket.OPEN && this._pttActive;
        // Another device is transmitting: refuse the press out loud, and
        // never let a second device's release cut someone else's over.
        if (want && ownerLive) {
          this._sendTo(ws, { type: 'ptt-refused', by: this._clientLabel(owner), message: this._clientLabel(owner).name + ' is transmitting. Wait for them to unkey.' });
          break;
        }
        if (!want && ownerLive) break;
        this._pttOwnerWs = want ? ws : null;
        this._handlePtt(want);
        this._broadcastClientsList();
        break;
      }

      case 'unpair-self': {
        const dev = ws._pairedDevice;
        if (!dev || !dev.id) { this.emit('log', 'unpair-self from a client with no pairing — ignored'); break; }
        this.emit('log', `Device ${dev.name || dev.id} removed its own pairing`);
        this.revokeDevice(dev.id);
        break;
      }

      case 'estop':
        // Emergency stop — no rate limiting, and ANY device may stop the radio.
        this._pttOwnerWs = null;
        this._handlePtt(false);
        this._broadcastClientsList();
        // Told apart from a plain PTT release, so main can also silence the
        // desktop-made CW copy sent to the phone (#1270).
        this.emit('estop', { guest: this._sstvGuestOf(ws) });
        break;

      case 'scan-control':
        // Peer (mobile) asks the desktop to start/stop ITS scan. Gated like
        // tune/ptt — authenticated active client (checked above). Hand off to
        // main.js, which forwards to the renderer's scan engine.
        this.emit('scan-control', {
          action: String(msg.action || ''),
          // #37: a phone with scan-remote-v1 sends its own scan for the desktop to run.
          filters: msg.filters && typeof msg.filters === 'object' && !Array.isArray(msg.filters) ? msg.filters : null,
          dwellSec: Number.isFinite(Number(msg.dwellSec)) ? Number(msg.dwellSec) : null,
          fromFreqKhz: Number.isFinite(Number(msg.fromFreqKhz)) ? Number(msg.fromFreqKhz) : null,
          // #961: a Guest Pass phone's scan stops when the pass ends (main, not the wire).
          guest: !!ws._passSession,
        });
        break;

      case 'scan-state':
        // Peer announced ITS scan turned on/off. The desktop uses this for
        // mutual exclusion (one rig): when mobile starts, the desktop stops
        // its own engine. main.js forwards to the renderer.
        this.emit('peer-scan-state', { scanning: !!msg.scanning });
        break;

      case 'vfo-set-lock':
        // Hand off to main.js; main.js owns the authoritative state and will
        // call setVfoLocked() which echoes back to this client plus any other
        // connected windows (desktop VFO popout, other ECHOCAT clients).
        this.emit('vfo-set-lock', !!msg.locked);
        break;

      case 'signal':
        // WebRTC signaling relay. The audio bridge has ONE peer: the last
        // device to ask for audio gets it, and the one that had it is told.
        if (msg.data && msg.data.type === 'start-audio') {
          const prev = this._audioWs;
          if (prev && prev !== ws && prev.readyState === WebSocket.OPEN) {
            this._sendTo(prev, { type: 'audio-moved', by: this._clientLabel(ws), message: 'The shack audio moved to ' + this._clientLabel(ws).name + '.' });
          }
          this._audioWs = ws;
          this._broadcastClientsList();
        }
        this.emit('signal-from-client', msg.data);
        break;

      case 'set-sources':
        this.emit('set-sources', msg.sources);
        break;

      case 'hide-spot':
        // The owner's list: a Guest Pass may not change it (same rule as
        // save-settings); the echo puts the guest's view back.
        if (ws._passSession) { this._echoSpotHides(ws); break; }
        this.emit('hide-spot', { call: msg.call, key: msg.key, expiresAt: msg.expiresAt });
        break;
      case 'unhide-spot':
        if (ws._passSession) { this._echoSpotHides(ws); break; }
        this.emit('unhide-spot', { call: msg.call, key: msg.key });
        break;
      case 'skip-spot':
        if (ws._passSession) { this._echoSpotHides(ws); break; }
        this.emit('skip-spot', { call: msg.call, frequency: msg.frequency, skipped: msg.skipped });
        break;

      case 'set-spot-mute-rules':
        // Per-band region mutes — full-list replace, desktop sanitizes and
        // echoes the accepted set back inside the next echo-filters push.
        this.emit('set-spot-mute-rules', msg.rules);
        break;
      case 'set-echo-filters':
        this.emit('set-echo-filters', msg.filters);
        break;

      case 'log-qso':
        // Browser ECHOCAT wraps the payload in {type, data}; the iOS
        // native app sends it flat at the top level. Accept both
        // shapes — the top-level handler in main.js validates the
        // resulting object regardless. Mallory KD5ZZU 2026-05-06: a
        // QSO logged from the iOS app vanished because msg.data was
        // undefined (iOS shape), the handler bailed with "Missing
        // callsign", and the iOS UI cheerfully showed haptic success
        // because LogQuickSheet doesn't wait for log-result.
        this.emit('log-qso', msg.data || msg);
        break;

      case 'set-park-county':
        if (ws._passSession) break; // the owner's station
        this.emit('set-park-county', { ref: String(msg.ref || ''), state: String(msg.state || ''), county: String(msg.county || '') });
        break;
      case 'set-activator-park': {
        // The activation is the owner's: a guest's QSOs are their own, at no park.
        if (ws._passSession) { this.emit('log', 'Guest Pass: set-activator-park ignored'); break; }
        // #146: the frequency the device wants for this activation. A new
        // device names it (tuneTo); an older phone sent it as a bare tune just
        // before, held above and taken back here. Never tuned from here.
        let tuneWant = null;
        if (msg.end !== true) {
          tuneWant = ActivationTuneAsk.normalizeWant(msg.tuneTo);
          if (ws._heldTune) {
            clearTimeout(ws._heldTune.timer);
            if (!tuneWant) tuneWant = ActivationTuneAsk.normalizeWant(ws._heldTune.msg);
            ws._heldTune = null;
            this.emit('log', 'Activation: the tune sent with the start was not done (the shack asks first, #146)');
          }
        }
        const tuneAskId = tuneWant ? this._openTuneAsk(ws, tuneWant) : '';
        this.emit('set-activator-park', {
          tuneWant,
          tuneAskId,
          clientCanAsk: Array.isArray(ws._clientCapabilities) && ws._clientCapabilities.includes(ActivationTuneAsk.CAP),
          parkRef: msg.parkRef || '',
          // An n-fer: every ref (strings). parkRef alone credited park 1 only.
          parkRefs: Array.isArray(msg.parkRefs) ? msg.parkRefs.filter(r => typeof r === 'string' && r.trim()).slice(0, 10) : [],
          activationType: msg.activationType || 'pota',
          activationName: msg.activationName || '',
          sig: msg.sig || '',
          // Optional (capability 'activation-onair-call'): absent = leave the
          // remembered on-air callsign alone; '' clears it.
          onAirCallsign: typeof msg.onAirCallsign === 'string' ? msg.onAirCallsign : undefined,
          // The activation ENDED on the client: back to hunter mode with no
          // refs (until now a client could start an activation here, never end one).
          end: msg.end === true,
          // The county the operator is in at this park (cap 'park-county'):
          // { state, county }, remembered per park on the shack.
          county: msg.county && typeof msg.county === 'object' ? { state: String(msg.county.state || ''), county: String(msg.county.county || '') } : undefined,
        });
        break;
      }

      case 'search-parks':
        if (msg.query) {
          this.emit('search-parks', { query: msg.query });
        }
        break;

      case 'nearby-parks':
        if (Number.isFinite(msg.lat) && Number.isFinite(msg.lon)) {
          this.emit('nearby-parks', { lat: msg.lat, lon: msg.lon, limit: msg.limit });
        }
        break;

      case 'get-past-activations':
        this.emit('get-past-activations');
        break;

      case 'request-diagnostic': {
        // Unified Bug Report: answer the phone's request with a desktop
        // snapshot (gathered in main.js). ALWAYS reply with the same
        // requestId — even on refusal — so the phone doesn't sit on its
        // 5s timeout. Guest Pass sessions must not pull host diagnostics
        // (rig/host/tunnel state); they get an error snapshot.
        const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
        if (ws._passSession) {
          this._sendTo(ws, { type: 'diagnostic-snapshot', requestId, source: 'desktop', error: 'not-authorized' });
          break;
        }
        this.emit('request-diagnostic', { requestId, redact: !!msg.redact });
        break;
      }

      case 'award-table-get':
        // WAS / DXCC tables (lib/award-tables.js): the owner's log, never a guest's.
        if (ws._passSession) { this._sendTo(ws, { type: 'award-table-refused', reason: 'guest-pass', reqId: msg.reqId }); break; }
        this.emit('award-table-get', { ws, table: msg.table === 'dxcc' ? 'dxcc' : 'was', mode: msg.mode || 'all', band: msg.band || 'all', count: msg.count === 'confirmed' ? 'confirmed' : 'worked', reqId: msg.reqId });
        break;

      case 'get-activation-map-data':
        this.emit('get-activation-map-data', {
          parkRef: msg.parkRef || '',
          date: msg.date || '',
          contacts: msg.contacts || [],
        });
        break;

      case 'switch-rig':
        if (msg.rigId) {
          this.emit('switch-rig', { rigId: msg.rigId });
        }
        break;

      case 'rig-reconnect': {
        // Force a fresh CAT + SmartSDR connection cycle — the phone's way to
        // kick a rig back online after it was powered off (storm shutdown)
        // long enough for the desktop's retry loop to give up. Rate-limited:
        // a tap spams full reconnect cycles otherwise.
        const now = Date.now();
        if (now - (this._lastRigReconnect || 0) < 5000) break;
        this._lastRigReconnect = now;
        this.emit('rig-reconnect', {});
        break;
      }

      case 'refresh-events': {
        // Phone-initiated event-catalog refetch (see echocat-protocol.js).
        // Rate-limited like rig-reconnect; the fetch is a conditional GET
        // (ETag) so even repeats are nearly free for the server.
        const now = Date.now();
        if (now - (this._lastEventsRefresh || 0) < 10000) break;
        this._lastEventsRefresh = now;
        this.emit('refresh-events', {});
        break;
      }

      case 'typed-call':
        // The callsign a web field holds (CW-macro {call}); main merges it
        // with the desktop's fields and broadcasts the winner.
        this.emit('typed-call', { call: String(msg.call || ''), source: String(msg.source || '') });
        break;

      case 'set-filter': {
        const now = Date.now();
        if (now - this._lastFilterTime < 500) break;
        this._lastFilterTime = now;
        this.emit('set-filter', { width: msg.width });
        break;
      }

      case 'filter-step': {
        const now = Date.now();
        if (now - this._lastFilterTime < 500) break;
        this._lastFilterTime = now;
        this.emit('filter-step', { direction: msg.direction });
        break;
      }

      case 'set-nb':
        this.emit('set-nb', { on: !!msg.on });
        break;

      case 'set-atu':
        this.emit('set-atu', { on: !!msg.on });
        break;

      // A tuner CYCLE, not the enable toggle above: the same dispatcher
      // action as the desktop ATU button and rig-control {action:'atu-tune'}.
      // ownPowerAsk / ownPowerOk / rigId: the question before the first
      // RF-sense tune on a radio POTACAT cannot set the power of
      // (lib/tx-power-control.js; main's extAtuTuneRequest reads them).
      case 'atu-tune':
        this.emit('rig-control', { action: 'atu-tune', ownPowerAsk: msg.ownPowerAsk === true, ownPowerOk: msg.ownPowerOk === true, rigId: typeof msg.rigId === 'string' ? msg.rigId : '' }, { guest: !!ws._passSession });
        break;

      // SWR guard Override from a device. A Guest Pass must not re-enable
      // transmit into a fault on someone else's antenna.
      case 'swr-guard-override':
        if (ws._passSession) {
          this._sendTo(ws, { type: 'swr-guard-refused', reason: 'guest-pass' });
          if (this._lastSwrGuardState) this._sendTo(ws, this._lastSwrGuardState);
          break;
        }
        this.emit('swr-guard-override');
        break;

      case 'set-vfo':
        this.emit('set-vfo', { vfo: msg.vfo === 'B' ? 'B' : 'A' });
        break;

      case 'swap-vfo':
        this.emit('swap-vfo');
        break;

      case 'set-rfgain':
        this.emit('set-rfgain', { value: msg.value });
        break;

      case 'set-txpower':
        this.emit('set-txpower', { value: msg.value });
        break;

      case 'get-audio-devices':
        this.emit('get-audio-devices');
        break;

      case 'set-audio-device':
        this.emit('set-audio-device', { kind: msg.kind, deviceId: msg.deviceId });
        break;

      case 'qrz-lookup':
        this.emit('qrz-lookup', { callsign: msg.callsign });
        break;

      // TX EQ + compressor — mobile read/write. `tx-eq-get` asks for the
      // current desktop state (replied via broadcastTxEqState below);
      // `tx-eq-set` mirrors the desktop's tx-eq-set IPC and goes through
      // the same main-process handler so settings persistence + bridge
      // + VFO popout broadcast all happen in one path.
      case 'tx-eq-get':
        this.emit('tx-eq-get');
        break;
      case 'tx-eq-set':
        if (this._guestLocked(ws)) { this._refuseTxEq(ws); break; }
        this.emit('tx-eq-set', {
          enabled: !!msg.enabled,
          preset: msg.preset || 'ragchew',
          customParams: (msg.customParams && typeof msg.customParams === 'object') ? msg.customParams : undefined,
        });
        break;
      // "Save for rig": the current EQ becomes the active rig's default. The
      // result goes to the asker only (tx-eq-saved).
      case 'tx-eq-save-rig-default':
        if (ws._passSession) { this._refuseTxEq(ws); break; }
        this.emit('tx-eq-save-rig-default');
        break;
      // Shack-side TX drive (percent 0-200). A Guest Pass client must NOT be
      // able to move the host's TX level into the radio — refuse and re-echo
      // the authoritative value so the guest's slider snaps back instead of
      // showing a change that never happened. (Same guard shape as
      // request-diagnostic above.)
      // Shack clock from the device (2026-10-25, potacat-app
      // docs/desktop-handoffs/clock-from-phone.md). The probe is answered here,
      // at once, to the asker only, with the RAW clock: the device's offset is
      // against Date.now(), so a correction already in use never compounds.
      // t0/seq go back unchanged — the device matches replies on both.
      case 'clock-probe': {
        const t1 = Date.now();
        if (msg.t0 == null || msg.seq == null) break;
        this._sendTo(ws, { type: 'clock-probe-reply', t0: msg.t0, seq: msg.seq, t1, t2: Date.now() });
        break;
      }
      case 'clock-apply':
        this.emit('clock-apply', {
          offsetMs: msg.offsetMs, rttMs: msg.rttMs, samples: msg.samples,
          guest: !!ws._passSession, device: this._clientLabel(ws).name,
        });
        break;

      case 'set-tx-drive':
        if (this._guestLocked(ws)) {
          this.emit('tx-drive-refused');
          break;
        }
        this.emit('set-tx-drive', { value: Number(msg.value) });
        break;

      // The receive twin of set-tx-drive: same gate, same echo.
      case 'set-rx-level':
        if (this._guestLocked(ws)) {
          this.emit('rx-level-refused');
          break;
        }
        this.emit('set-rx-level', { value: Number(msg.value) });
        break;

      // The owner's tuning step (VFO + scope, one value). A guest's own
      // preference must not move the owner's windows.
      case 'set-tune-step':
        if (this._guestLocked(ws)) { this.emit('tune-step-refused'); break; }
        this.emit('set-tune-step', { hz: Number(msg.hz) });
        break;

      case 'set-tune-snap':
        if (this._guestLocked(ws)) { this.emit('tune-step-refused'); break; }
        this.emit('set-tune-snap', { on: msg.on === true });
        break;

      // Unified rig-control dispatch (same actions as desktop IPC)
      case 'tgxl-select-antenna':
        this.emit('tgxl-select-antenna', { port: msg.port || 1 });
        break;
      case 'rig-control': {
        // Canonical shape nests under `data` ({type:'rig-control',
        // data:{action,...}}). A top-level action is accepted too — the old
        // strict `break` dropped such messages SILENTLY, the exact failure
        // class the ECHOCAT dev flagged shipping the split control
        // (2026-08-03; sibling of the set-enable-* on/value registry bug).
        const payload = (msg.data && msg.data.action) ? msg.data
          : (msg.action ? msg : null);
        if (!payload) {
          console.warn('[Echo CAT] rig-control message with no action — dropped');
          break;
        }
        // A guest may shape the receiver and the levels the pass bounds;
        // never raw CAT, split, the other VFO, power or the tuner
        // (lib/guest-pass-authority.js). main.js refuses send-custom-cat a
        // second time on the `guest` flag — that one keys the radio.
        if (ws._passSession && !isGuestRigAction(payload.action)) { this._guestRefuse(ws, 'rig-control:' + payload.action, msg.reqId); break; }
        this.emit('rig-control', payload, { guest: !!ws._passSession });
        break;
      }

      case 'set-refresh-interval':
        this.emit('set-refresh-interval', { value: msg.value });
        break;

      case 'set-mode':
        if (msg.mode) this.emit('set-mode', { mode: msg.mode });
        break;

      // Phone subscribes / unsubscribes / mutes a special event (13 Colonies
      // et al.). Only the fields present are forwarded; main.js applies them and
      // re-broadcasts eventSubscriptions so both devices converge.
      case 'set-event-subscription':
        if (msg.eventId) {
          this.emit('set-event-subscription', {
            eventId: msg.eventId,
            tracking: msg.tracking,
            mutedPhone: msg.mutedPhone,
            mutedDesktop: msg.mutedDesktop,
          });
        }
        break;

      // Phone manually checks/unchecks a station on the event checklist board.
      // main.js applies it and re-broadcasts eventSubscriptions (with merged
      // progress) so both devices converge. (ECHOCAT 13C progress contract)
      case 'set-event-progress':
        if (msg.eventId && msg.itemId) {
          this.emit('set-event-progress', {
            eventId: msg.eventId,
            itemId: msg.itemId,
            worked: !!msg.worked,
          });
        }
        break;

      case 'toggle-rotor':
        this.emit('toggle-rotor', { enabled: !!msg.enabled });
        break;

      case 'set-scan-dwell':
        this.emit('set-scan-dwell', { value: msg.value });
        break;

      case 'set-max-age':
        // The registry declares `minutes`; ECHOCAT Web sent `value`. Accept both.
        this.emit('set-max-age', { value: msg.minutes != null ? msg.minutes : msg.value });
        break;

      case 'set-dist-unit':
        this.emit('set-dist-unit', { value: msg.value });
        break;

      case 'set-cw-xit':
        this.emit('set-cw-xit', { value: msg.value });
        break;

      case 'set-cw-filter':
        this.emit('set-cw-filter', { value: msg.value });
        break;

      case 'set-ssb-filter':
        this.emit('set-ssb-filter', { value: msg.value });
        break;

      case 'set-digital-filter':
        this.emit('set-digital-filter', { value: msg.value });
        break;

      case 'vfo-profiles-update':
        this.emit('vfo-profiles-update', { profiles: Array.isArray(msg.profiles) ? msg.profiles : [] });
        break;

      case 'apply-vfo-profile':
        this.emit('apply-vfo-profile', { profile: msg.profile || {} });
        break;

      // Rig presets (lib/rig-presets.js): a tap applies a TX power / RF gain /
      // AF gain set by id; an edited list comes back whole. A Guest Pass may
      // not move the host's levels or rewrite the host's presets — the true
      // list is re-sent so the guest's view snaps back.
      // Winlink: one body for every request. The mailbox and the account are
      // the owner's, so a Guest Pass is refused before main hears anything.
      // `reply` is bound to THIS socket — a slow Pat answer can never land on
      // another device that asked something in between.
      case 'winlink-list':
      case 'winlink-read':
      case 'winlink-attachment-get':
      case 'winlink-delete':
      case 'winlink-move':
      case 'winlink-compose':
      case 'winlink-connect':
      case 'winlink-abort':
      case 'winlink-retry':
      case 'winlink-qsy':
      case 'winlink-qsy-restore':
      case 'winlink-account-check':
      case 'winlink-set-password':
      case 'winlink-register':
      case 'winlink-recovery-email-get':
      case 'winlink-recovery-email-set':
      case 'winlink-prompt':
      case 'winlink-gateways-get':
      case 'winlink-history-get':
      case 'winlink-favourite':
      case 'winlink-template':
      case 'winlink-contact':
      case 'winlink-contact-group':
      case 'winlink-pota-spot-get':
      case 'winlink-posreport':
      case 'winlink-catalog-get':
      case 'winlink-catalog-request':
      case 'winlink-catalog-request-list':
      case 'winlink-catalog-star':
      case 'winlink-catalog-offer':
      case 'winlink-accept-notice':
      case 'winlink-set-mode': {
        const reqId = typeof msg.reqId === 'string' ? msg.reqId.slice(0, 64) : undefined;
        if (ws._passSession) { this._sendTo(ws, { type: 'winlink-refused', reason: 'guest-pass', reqId }); break; }
        // Only the fields the registry declares for THIS type reach main
        // (main coerces each one again before use).
        const spec = (protocol.MESSAGES[msg.type] && protocol.MESSAGES[msg.type].fields) || {};
        const req = {};
        for (const k of Object.keys(spec)) if (k !== 'reqId' && msg[k] !== undefined) req[k] = msg[k];
        if (Array.isArray(req.attachments)) req.attachments = req.attachments.slice(0, 10);
        if (Array.isArray(req.ids)) req.ids = req.ids.slice(0, 5000); // a catalog request: main checks every ID, queues 200 and reports the rest as `over`
        this.emit('winlink-request', { type: msg.type, req, reqId, clientId: this._scopeClientId(ws), reply: (obj) => this._sendTo(ws, { ...obj, reqId }) });
        break;
      }

      case 'winlink-mail-view':
        // This device's Mail tab is open or closed (cap 'winlink-mail-view').
        // Main counts each device by its connection; the count goes with the
        // socket (_onClientGone). A Guest Pass has no Mail tab.
        if (ws._passSession) { this._sendTo(ws, { type: 'winlink-refused', reason: 'guest-pass' }); break; }
        ws._winlinkMailView = !!msg.open;
        this.emit('winlink-mail-view', { open: !!msg.open, clientId: this._scopeClientId(ws) });
        break;

      case 'winlink-watch':
        // The Winlink waterfall: per-device subscription; main runs the FFT only
        // while somebody watches. A Guest Pass never sees the shack's audio.
        if (ws._passSession) { this._sendTo(ws, { type: 'winlink-refused', reason: 'guest-pass' }); break; }
        ws._winlinkWatch = !!msg.on;
        this.emit('winlink-watch', { count: this.winlinkWatcherCount() });
        break;

      case 'apply-rig-preset':
        if (this._guestLocked(ws)) { this._sendTo(ws, { type: 'rig-presets-refused', reason: 'guest-pass' }); break; }
        this.emit('apply-rig-preset', { id: String(msg.id || '') });
        break;
      case 'rig-presets-update':
        if (ws._passSession) { this._sendTo(ws, { type: 'rig-presets-refused', reason: 'guest-pass' }); if (this._lastRigPresets) this._sendTo(ws, this._lastRigPresets); break; }
        // byMode absent = leave the assignments alone (an empty object would
        // wipe them in saveRigPresets), so it passes through as undefined.
        this.emit('rig-presets-update', { presets: Array.isArray(msg.presets) ? msg.presets : [], byMode: (msg.byMode && typeof msg.byMode === 'object' && !Array.isArray(msg.byMode)) ? msg.byMode : undefined, rules: Array.isArray(msg.rules) ? msg.rules : undefined });
        break;

      case 'worked-overlay-set': {
        // Worked-states / countries map tints: a device flips the shack's
        // shared switches (the same settings F6/F7/F8 drive on the desktop).
        if (ws._passSession) { this._sendTo(ws, { type: 'worked-overlay-refused', reason: 'guest-pass' }); break; }
        const patch = {};
        if (typeof msg.states === 'boolean') patch.states = msg.states;
        if (typeof msg.countries === 'boolean') patch.countries = msg.countries;
        if (typeof msg.prefixes === 'boolean') patch.prefixes = msg.prefixes;
        if (typeof msg.scope === 'string') patch.scope = msg.scope;
        if (typeof msg.confirmedOnly === 'boolean') patch.confirmedOnly = msg.confirmedOnly;
        this.emit('worked-overlay-set', patch);
        break;
      }

      case 'set-enable-split':
        this.emit('set-enable-split', { value: !!msg.value });
        break;

      case 'set-enable-atu':
        this.emit('set-enable-atu', { value: !!msg.value });
        break;

      case 'set-tune-click':
        this.emit('set-tune-click', { value: !!msg.value });
        break;

      case 'lookup-call':
        if (msg.callsign) this.emit('lookup-call', { callsign: msg.callsign });
        break;

      case 'get-contact-card': {
        // Contact details for one QSO's station: the owner's log history and
        // QRZ record, so the answer goes to this device only, never to all,
        // and a Guest Pass guest is refused.
        const reqId = msg.reqId;
        if (ws._passSession) { this._sendTo(ws, { type: 'contact-card', reqId, ok: false, error: 'guest' }); break; }
        this.emit('get-contact-card', { call: msg.call, idx: msg.idx, identity: msg.identity, reply: (obj) => this._sendTo(ws, { type: 'contact-card', ...obj, reqId }) });
        break;
      }

      case 'scan-step':
        this.emit('scan-step', msg);
        break;

      case 'get-all-qsos':
        this.emit('get-all-qsos');
        break;

      case 'update-qso':
        if (msg.idx !== undefined && msg.fields) {
          // identity (or the phone's expectCall/expectTime): the shack acts
          // only on the QSO the device chose (lib/qso-identity.js, #988).
          this.emit('update-qso', { idx: msg.idx, fields: msg.fields, identity: QsoIdentity.fromRequest(msg) });
        }
        break;

      case 'delete-qso':
        if (msg.idx !== undefined) {
          this.emit('delete-qso', { idx: msg.idx, identity: QsoIdentity.fromRequest(msg) });
        }
        break;

      // --- JTCAT (FT8/FT4) ---
      case 'jtcat-start':
        this.emit('jtcat-start', { mode: msg.mode || 'FT8' });
        break;
      case 'jtcat-stop':
        this.emit('jtcat-stop');
        break;
      case 'jtcat-call-cq':
        // The phone's CQ target (DX, POTA, NA...). A missing modifier stays
        // undefined so main falls back to the shared chase target; an empty
        // string is a deliberate plain CQ. (The relay used to drop it, so a
        // phone set to Target: DX sent a bare CQ — K3SBP 2026-10-18.)
        this.emit('jtcat-call-cq', { modifier: typeof msg.modifier === 'string' ? msg.modifier : undefined });
        break;
      case 'jtcat-set-chase-target':
        // Had no case at all, so the phone's target never reached applyChaseTarget.
        this.emit('jtcat-set-chase-target', { tag: typeof msg.tag === 'string' ? msg.tag : '' });
        break;
      case 'jtcat-reply':
        // Forward the FULL tap intent. This allowlist predated the phone's
        // nextStep classifier and silently stripped it (plus snr/text/legacy
        // flags), so main.js's fallback answered EVERY directed decode with
        // a grid instead of a report — K3SBP 2026-07-09: tapping
        // "K3SBP A1BC FN19" transmitted "A1BC K3SBP FN20", not the report.
        // `text` lets the host re-derive the step authoritatively (same
        // defense the desktop popout has had since 2026-06-10).
        if (msg.call) {
          this.emit('jtcat-reply', {
            call: msg.call,
            grid: msg.grid || '',
            df: msg.df || 1500,
            sliceId: msg.sliceId || '',
            text: msg.text || '',
            nextStep: msg.nextStep,
            snr: msg.snr,
            slot: msg.slot,
            theirGrid: msg.theirGrid,
            theirReport: msg.theirReport,
            rr73: msg.rr73,
            report: msg.report,
          });
        }
        break;
      case 'jtcat-enable-tx':
        this.emit('jtcat-enable-tx', { enabled: !!msg.enabled });
        break;
      case 'jtcat-halt-tx':
        this.emit('jtcat-halt-tx');
        break;
      case 'jtcat-wspr-beacon':
        // A beacon identifies with the OWNER's call until the lease carries
        // the guest's identity everywhere (docs/share-my-rig-lease-plan.md B).
        if (this._guestLocked(ws)) { this._sendTo(ws, { type: 'tune-blocked', reason: 'The WSPR beacon needs a verified callsign.' }); break; }
        // Client drives the WSPR beacon (TX%, power, on/off). The host clamps
        // power, enforces the attended watchdog, and confirms/reverts via
        // jtcat-wspr-beacon-state — pass intent through verbatim (undefined
        // fields mean "leave unchanged"; main.js handles the nulls).
        this.emit('jtcat-wspr-beacon', { enabled: msg.enabled, txPct: msg.txPct, dBm: msg.dBm, dBmAuto: msg.dBmAuto, runMin: msg.runMin, runAsked: msg.runAsked });
        break;
      case 'jtcat-full-auto-cq':
        // ULTRACAT run mode from the phone — main.js guards the unlock.
        this.emit('jtcat-full-auto-cq', { on: !!msg.on, modifier: msg.modifier || '' });
        break;

      // Spot Target (docs/mobile-handoff-spot-target.md) — main.js sanitizes
      // the target blob and owns all policy; these are pure relays.
      case 'jtcat-spot-target-set':
        this.emit('jtcat-spot-target-set', { target: msg.target });
        break;
      case 'jtcat-spot-target-clear':
        this.emit('jtcat-spot-target-clear');
        break;
      case 'jtcat-spot-target-call-now':
        this.emit('jtcat-spot-target-call-now');
        break;

      case 'jtcat-auto-cq-mode':
        this.emit('jtcat-auto-cq-mode', { mode: msg.mode || 'off' });
        break;
      // Skip Grid (WSJT-X "disable Tx1") + Hound (FT8 DXpedition) toggles —
      // shared last-writer-wins settings; the host persists and the echo
      // comes back to every client via the settings-update broadcast.
      case 'jtcat-set-skip-tx1':
        this.emit('jtcat-set-skip-tx1', { enabled: !!msg.enabled });
        break;
      case 'jtcat-set-hound-mode':
        this.emit('jtcat-set-hound-mode', { enabled: !!msg.enabled });
        break;
      case 'jtcat-set-mode':
        this.emit('jtcat-set-mode', { mode: msg.mode || 'FT8' });
        break;
      case 'jtcat-msk144-options': {
        // MSK144 (#685): the known keys only; main validates the values.
        const o = {};
        for (const k of ['trSec', 'region', 'sh', 'txUntil73', 'depth', 'ntol']) if (msg[k] !== undefined) o[k] = msg[k];
        this.emit('jtcat-msk144-options', o);
        break;
      }
      case 'jtcat-psk-set-sql':
        this.emit('jtcat-psk-set-sql', { value: msg.value });
        break;
      case 'jtcat-psk-send':
        // PSK31 one-shot Send. Pass the text VERBATIM — varicode is
        // case-sensitive (lowercase is the on-air convention), so no
        // trim/uppercase shaping here.
        this.emit('jtcat-psk-send', { text: msg.text });
        break;
      case 'jtcat-jtty-send':
        // JTTY one-shot Send keys the rig — guest-refused, like js8-send.
        // `profile` packs THIS message (a native template's serial exchange);
        // the operator's profile is jtcat-jtty-set-profile's business.
        if (this._guestLocked(ws)) break;
        this.emit('jtcat-jtty-send', { text: msg.text, profile: msg.profile });
        break;
      case 'jtcat-jtty-set-profile':
        if (ws._passSession) break;
        this.emit('jtcat-jtty-set-profile', { profile: msg.profile });
        break;

      // ─── JS8 (native HF messaging) ────────────────────────────────────
      // The phone is a peer of the desktop JS8 window: same conversation
      // store in main, same unread truth. Start/stop/heartbeat/send touch
      // the host's transmitter, so a Guest Pass client gets an explicit
      // refusal on the SAME reply channel a real failure uses — a guest UI
      // that shows "why not" instead of silently doing nothing.
      case 'js8-start':
        // reqId rides through so a host-side start failure can answer on
        // js8-send-result attributed to the exact tap — a bare ok:false
        // is indistinguishable from a failed send and cancels the wrong
        // thing on the phone (mobile team, 2026-08-09).
        if (this._guestLocked(ws)) { this._js8Refuse(ws, msg.reqId); break; }
        this.emit('js8-start', { reqId: msg.reqId });
        break;
      case 'js8-stop':
        if (this._guestLocked(ws)) { this._js8Refuse(ws, msg.reqId); break; }
        this.emit('js8-stop', { reqId: msg.reqId });
        break;
      case 'js8-heartbeat':
        if (this._guestLocked(ws)) { this._js8Refuse(ws, msg.reqId); break; }
        this.emit('js8-heartbeat', { enabled: msg.enabled, intervalMin: msg.intervalMin, reqId: msg.reqId });
        break;
      case 'js8-send':
        if (this._guestLocked(ws)) { this._js8Refuse(ws, msg.reqId); break; }
        // Text rides VERBATIM — main owns composition and addressing rules
        // (js8Addr.composeDirected), the phone never re-implements them.
        this.emit('js8-send', { text: msg.text, to: msg.to, reqId: msg.reqId });
        break;
      case 'js8-send-hb':
        // Send one heartbeat now (momentary). Keys the rig — guest-refused.
        if (this._guestLocked(ws)) { this._js8Refuse(ws, msg.reqId); break; }
        this.emit('js8-send-hb', { reqId: msg.reqId });
        break;
      case 'js8-set-hback':
        // Arms automatic TX (auto-reply to heartbeats) — guest-refused.
        if (this._guestLocked(ws)) { this._js8Refuse(ws); break; }
        this.emit('js8-set-hback', { enabled: !!msg.enabled });
        break;
      case 'js8-set-aprs-gate':
        // Publishes packets to APRS-IS under the OWNER's callsign — guest-refused.
        if (ws._passSession) { this._js8Refuse(ws); break; }
        this.emit('js8-set-aprs-gate', { enabled: !!msg.enabled });
        break;
      case 'watchlist-edit':
        // The owner's list: a Guest Pass may not change it.
        if (ws._passSession) {
          this._sendTo(ws, { type: 'watchlist-result', ok: false, error: 'Guest Pass cannot change the watchlist.', reqId: typeof msg.reqId === 'string' ? msg.reqId : undefined });
          break;
        }
        this.emit('watchlist-edit', {
          add: Array.isArray(msg.add) ? msg.add.map(String) : [],
          remove: Array.isArray(msg.remove) ? msg.remove.map(String) : [],
          reqId: typeof msg.reqId === 'string' ? msg.reqId : undefined,
        });
        break;
      case 'set-cluster-node':
        // Which of the owner's saved DX cluster nodes feed spots — owner only.
        if (ws._passSession) {
          this._sendTo(ws, { type: 'cluster-node-result', ok: false, error: 'Guest Pass cannot change the DX cluster nodes.', reqId: typeof msg.reqId === 'string' ? msg.reqId : undefined });
          break;
        }
        this.emit('set-cluster-node', { id: String(msg.id || ''), enabled: !!msg.enabled, reqId: typeof msg.reqId === 'string' ? msg.reqId : undefined });
        break;
      case 'set-idle-rx':
        // Changes what the station transmits/receives unattended — owner only.
        if (ws._passSession) {
          this._sendTo(ws, { type: 'idle-mode-result', ok: false, error: 'Guest Pass cannot change Idle Mode.', reqId: msg.reqId });
          break;
        }
        // Each field passes through as sent; main validates them one by one.
        // (Forwarding only `mode` once turned {enabled} alone into SSTV.)
        this.emit('set-idle-rx', {
          mode: msg.mode, enabled: msg.enabled, timeoutMin: msg.timeoutMin,
          wsprBand: msg.wsprBand, wsprHop: msg.wsprHop, pskBand: msg.pskBand,
          reqId: typeof msg.reqId === 'string' ? msg.reqId : undefined,
        });
        break;
      case 'js8-send-sms':
        // Keys the rig AND spends third-party airtime — guest-refused.
        if (this._guestLocked(ws)) { this._js8Refuse(ws, msg.reqId); break; }
        this.emit('js8-send-sms', { kind: String(msg.kind || 'sms'), to: String(msg.to || ''), text: String(msg.text || ''), reqId: msg.reqId });
        break;
      case 'js8-mail-read':
        // Marks the OWNER's mail read — guests have no mail to mark.
        if (ws._passSession) { this._js8Refuse(ws); break; }
        this.emit('js8-mail-read', { id: String(msg.id || '') });
        break;
      case 'js8-set-groups':
        // Station config (which nets we monitor) — guest-refused.
        if (ws._passSession) { this._js8Refuse(ws); break; }
        this.emit('js8-set-groups', { groups: String(msg.groups || '') });
        break;
      case 'js8-thread-open':
        // Guests browse GROUP NETS ONLY — every non-group thread is a
        // private exchange between the owner and one station (No DMs;
        // Casey 2026-08-09). The predicate is the store's own
        // isGroupTarget, never a reimplementation. The guest flag rides to
        // main because the handler is NOT read-only for owners (it marks
        // the thread read and pets the attended watchdog) and a guest must
        // trigger neither — a guest browsing is not the control operator
        // being present.
        if (this._guestLocked(ws) && !js8IsGroupTarget(msg.id)) {
          this._js8Refuse(ws, msg.reqId);
          break;
        }
        this.emit('js8-thread-open', { id: msg.id, guest: this._guestLocked(ws) });
        break;
      case 'js8-thread-closed':
        // A guest never held the open-thread claim (see above), so there is
        // nothing to release — and releasing would clear the OWNER's claim.
        if (this._guestLocked(ws)) break;
        this.emit('js8-thread-closed');
        break;
      case 'js8-set-band':
        // Retunes the OWNER's radio — refused for guests like every other
        // control that touches the rig.
        if (this._guestLocked(ws)) { this._js8Refuse(ws, msg.reqId); break; }
        this.emit('js8-set-band', { band: msg.band });
        break;
      case 'js8-log-prefill':
        // Logging writes the OWNER's logbook — refused for guests, and the
        // prefill itself would read a DM's contents anyway. reqId rides the
        // success path too — the third instance of the drop-on-success
        // shape (js8-start was the first two); a declared field that only
        // works on refusals reads as supported and isn't.
        if (this._guestLocked(ws)) { this._js8Refuse(ws, msg.reqId); break; }
        this.emit('js8-log-prefill', { id: msg.id, reqId: msg.reqId });
        break;
      case 'set-freedv':
        this.emit('set-freedv', { enabled: !!msg.enabled });
        break;
      // FreeDV
      case 'freedv-start':
        this.emit('freedv-start', { mode: msg.mode || '' }); // no mode: main's default (lib/freedv-modes.js)
        break;
      case 'freedv-stop':
        this.emit('freedv-stop');
        break;
      case 'freedv-set-mode':
        this.emit('freedv-set-mode', { mode: msg.mode || '' });
        break;
      case 'freedv-set-tx':
        this.emit('freedv-set-tx', { enabled: !!(msg.enabled ?? msg.on) }); // the table names it `on`; ECHOCAT Web and older clients send `enabled`
        break;
      case 'freedv-set-squelch':
        this.emit('freedv-set-squelch', { enabled: msg.enabled, threshold: msg.threshold });
        break;
      case 'jtcat-set-tx-freq':
        this.emit('jtcat-set-tx-freq', { hz: msg.hz || 1500 });
        break;
      case 'jtcat-set-tx-slot':
        this.emit('jtcat-set-tx-slot', { slot: msg.slot || 'auto' });
        break;
      case 'jtcat-spectrum-subscribe':
        // The protocol entry and the main.js handler existed since 2026-05-31
        // but this case never did — the main-process FFT loop was unreachable
        // from every remote client, so their waterfalls rode the desktop
        // renderer's rAF loop and froze whenever the desktop window was
        // minimized (LZ3AW item 3).
        this.emit('jtcat-spectrum-subscribe', { on: !!msg.on });
        break;
      case 'scope-subscribe':
        // Band scope (FT-710 over USB): the shack runs the helper only while
        // somebody is looking — this window or the desktop pop-out.
        // `guest` rides along so main can show a Guest Pass the right card
        // from the first frame (a guest may watch, never change the radio).
        // `bins` (cap 'scope-bins'): the most points this device wants per
        // frame; absent = 256.
        if (msg.on) {
          const b = Math.round(Number(msg.bins));
          ws._scopeBins = Number.isFinite(b) && b > 0 ? Math.max(32, Math.min(1024, b)) : 256;
        }
        // `clientId`: main counts each device on its own (#358), so one device
        // leaving its scope view does not stop the scope for the others.
        ws._scopeWatching = !!msg.on;
        this.emit('scope-subscribe', { on: !!msg.on, guest: !!ws._passSession, clientId: this._scopeClientId(ws) });
        break;
      case 'scope-span':
        // Zoom (cap 'scope-span'): the span is one of scope-state.spans. A
        // guest may zoom too; main puts the owner's span back when the
        // guest's session ends (scopeGuestRestore).
        this.emit('scope-span', { spanHz: Number(msg.spanHz) || 0, guest: !!ws._passSession });
        break;
      case 'scope-anchor':
        // Put the FT-710's scope in CENTER (cap 'scope-anchor'): a radio
        // write; a guest's is undone when the session ends (main).
        this.emit('scope-anchor', { anchor: String(msg.anchor || ''), guest: !!ws._passSession });
        break;
      case 'scope-digital-view':
        // The digital view on a Flex pan (cap 'scope-digital-view'). Only the
        // panadapter moves, never the dial, so a guest may ask too; it ends
        // with the socket (main, client-disconnected).
        // `view`: 'winlink' for the Winlink channel view (cap
        // 'scope-winlink-view'); absent or anything else = the JTCAT view.
        this.emit('scope-digital-view', { on: !!msg.on, view: msg.view === 'winlink' ? 'winlink' : 'jtcat', guest: !!ws._passSession, clientId: this._scopeClientId(ws) });
        break;
      case 'scope-enable-radio':
        // Writes a menu item on the HOST's radio (EX0301261;). A Guest Pass
        // may watch the scope, not change the radio — same line set-tx-drive
        // draws. main answers the guest with a diag that says so.
        this.emit('scope-enable-radio', { guest: !!ws._passSession });
        break;
      case 'jtcat-rx-gain':
        this.emit('jtcat-rx-gain', { value: msg.value });
        break;
      case 'jtcat-tx-gain':
        this.emit('jtcat-tx-gain', { value: msg.value });
        break;
      case 'jtcat-cancel-qso':
        this.emit('jtcat-cancel-qso');
        break;
      case 'jtcat-skip-phase':
        // unconfirmed: the notice's Send 73, for a QSO the retry cap stopped (#807).
        this.emit('jtcat-skip-phase', { unconfirmed: !!msg.unconfirmed });
        break;
      case 'jtcat-follow-radio':
        this.emit('jtcat-follow-radio');
        break;
      case 'jtcat-log-qso':
        this.emit('jtcat-log-qso');
        break;
      case 'jtcat-set-band':
        this.emit('jtcat-set-band', { band: msg.band, freqKhz: msg.freqKhz });
        break;
      case 'jtcat-waterfall':
        this.emit('jtcat-waterfall', { visible: !!msg.visible });
        break;
      case 'jtcat-tune-toggle':
        this.emit('jtcat-tune-toggle');
        break;
      case 'jtcat-set-auto-seq':
        this.emit('jtcat-set-auto-seq', { enabled: !!msg.enabled });
        break;

      case 'jtcat-start-multi-remote':
        this.emit('jtcat-start-multi-remote', { slices: msg.slices || [] });
        break;

      // The voice macros are the OWNER's recordings, in the owner's voice: a
      // guest may neither change them nor put them on the air.
      case 'voice-macro-sync':
        if (ws._passSession) { this.emit('log', 'Guest Pass: voice-macro-sync ignored'); break; }
        this.emit('voice-macro-sync', { idx: msg.idx, label: msg.label, audio: msg.audio });
        break;
      case 'voice-macro-delete':
        if (ws._passSession) { this.emit('log', 'Guest Pass: voice-macro-delete ignored'); break; }
        this.emit('voice-macro-delete', { idx: msg.idx });
        break;
      case 'voice-macro-get':
        if (ws._passSession) break;
        // A manifest client asking for one slot's audio (its hash differed, or it has none).
        this._sendVoiceMacro(ws, Number(msg.idx));
        break;
      case 'voice-macro-play-audio': {
        // The device's own recording (a guest's, on a lent rig). The shack
        // plays it once and keeps nothing; main gates it like every other
        // key-down (class, modes, a verified call).
        if (this._guestLocked(ws)) { this._sendTo(ws, { type: 'tune-blocked', reason: 'Voice macros need a verified callsign: sign in to POTACAT Cloud with your callsign.' }); break; }
        const audio = typeof msg.audio === 'string' ? msg.audio : '';
        if (!audio || audio.length > VOICE_PLAY_AUDIO_MAX) {
          this._sendTo(ws, { type: 'tune-blocked', reason: audio ? 'That recording is too long to send (two minutes at most).' : 'The recording was empty.' });
          break;
        }
        const label = typeof msg.label === 'string' ? msg.label.slice(0, 40) : '';
        this.emit('voice-macro-play-audio', { audio, label, guest: !!ws._passSession });
        break;
      }
      case 'voice-macro-stop':
        this.emit('voice-macro-stop');
        break;
      case 'voice-macro-play':
        if (ws._passSession) { this._sendTo(ws, { type: 'tune-blocked', reason: "Your host's voice recordings are not part of the pass." }); break; }
        // Phone-tapped macro slot — main.js routes through the local
        // voice-macro-ptt audio chain (PTT on, play clip, PTT off).
        this.emit('voice-macro-play', { idx: msg.idx });
        break;
      // The JS8 window's controls with no older wire message (owner only).
      case 'js8-set-offset':
        if (this._guestLocked(ws)) { this._js8Refuse(ws, msg.reqId); break; }
        this.emit('js8-set-offset', { hz: Number(msg.hz) });
        break;
      case 'js8-set-mail-opts':
        if (ws._passSession) { this._js8Refuse(ws, msg.reqId); break; }
        this.emit('js8-set-mail-opts', { hold: msg.hold, unattended: msg.unattended });
        break;
      case 'js8-set-swr-autotune':
        if (ws._passSession) { this._js8Refuse(ws, msg.reqId); break; }
        this.emit('js8-set-swr-autotune', { enabled: !!msg.enabled });
        break;
      case 'jtcat-hunt-filters':
        if (ws._passSession) break; // the owner's operating policy
        this.emit('jtcat-hunt-filters', {
          targets: msg.targets, priority: msg.priority, hideBelowDb: msg.hideBelowDb,
          ignoreCalls: msg.ignoreCalls, autoSkipMin: msg.autoSkipMin, minDb: msg.minDb, minDbByBand: msg.minDbByBand,
        });
        break;
      case 'jtcat-set-pref':
        if (ws._passSession) break; // the owner's operating policy
        this.emit('jtcat-set-pref', { key: String(msg.key || ''), value: msg.value });
        break;
      case 'jtcat-relay':
        if (ws._passSession && msg.channel !== 'jtcat-set-tx-msg') break;
        this.emit('jtcat-relay', { channel: String(msg.channel || ''), args: msg.args });
        break;
      case 'jtcat-set-hold-tx-freq':
        this.emit('jtcat-set-hold-tx-freq', { enabled: !!msg.enabled });
        break;

      // Phone pushes its CW macros to the desktop so they survive
      // localStorage wipes on the phone (Safari ITP, browser cache
      // clears). Desktop saves to settings.remoteCwMacros and re-pushes
      // to all connected clients on the next auth-ok handshake.
      case 'save-cw-macros':
        if (Array.isArray(msg.macros)) {
          this.emit('save-cw-macros', { macros: msg.macros });
        }
        break;

      // Phone persists ECHOCAT prefs (welcome banner dismissed, future
      // tabs-hidden state, etc.) to the desktop so they survive a
      // localStorage wipe on the phone.
      case 'save-echo-pref':
        if (msg.key) this.emit('save-echo-pref', { key: msg.key, value: msg.value });
        break;

      // --- SSTV messages ---
      case 'sstv-open':
        this.emit('sstv-open');
        break;
      case 'sstv-photo': {
        // Phone captured photo for SSTV TX: { image: base64, mode: 'martin1'|... }
        // A picture over WsLimits.SSTV_IMAGE_MAX (or not a string) never
        // reaches the encoder; the sender is told why, as for any picture
        // that is not sent (sstv-tx-status with error).
        const imageCheck = WsLimits.checkSstvImage(msg.image);
        if (!imageCheck.ok) {
          const cur = this._sstvTxStatus && this._sstvTxStatus.state;
          this._sendTo(ws, { type: 'sstv-tx-status', state: cur === 'auto-rx' ? 'auto-rx' : 'rx', error: imageCheck.error });
          this.emit('log', `[SSTV] sstv-photo refused: ${imageCheck.error} (${typeof msg.image === 'string' ? msg.image.length + ' characters' : typeof msg.image})`);
          break;
        }
        // A guest's picture is composed on the guest's own device, with the
        // guest's templates and call; the host only transmits it. Say who.
        // freqKhz (optional, #357): the SSTV frequency chosen on the client.
        // main tunes there before the picture keys.
        // waitQuiet (optional, #326): wait for a quiet frequency before this
        // picture keys. It can only ask for the wait; the shack's own setting
        // still applies when it is absent or false.
        this.emit('sstv-photo', {
          image: msg.image, mode: msg.mode || 'martin1',
          freqKhz: Number(msg.freqKhz) > 0 ? Number(msg.freqKhz) : undefined,
          waitQuiet: msg.waitQuiet === true,
          guest: ws._passSession ? {
            code: ws._passSession.code,
            call: this._passOnAirCall(ws),   // the lease identity, never the owner's
          } : null,
        });
        break;
      }
      case 'sstv-stop':
        // reason 'user' = the app's explicit Stop RX; bare = an older app's
        // tab switch. main's decideSstvStop treats the two differently.
        this.emit('sstv-stop', { reason: typeof msg.reason === 'string' ? msg.reason : undefined });
        break;
      case 'sstv-pack-claims':
        // The app's claimed style packs. A Guest Pass client's never merge
        // into the owner's settings.
        if (ws._passSession) break;
        this.emit('sstv-pack-claims', {
          claimed: Array.isArray(msg.claimed) ? msg.claimed.filter((x) => typeof x === 'string').slice(0, 50) : [],
          active: typeof msg.active === 'string' ? msg.active : undefined,
          lookShuffle: Number.isFinite(msg.lookShuffle) ? msg.lookShuffle : undefined,
        });
        break;
      case 'sstv-send-now':
        // #326: the picture waiting for a quiet frequency goes now (the
        // operator's own decision). Nothing held: nothing happens.
        this.emit('sstv-send-now', { guest: this._sstvGuestOf(ws), refuse: (text) => this._guestRefuse(ws, 'sstv-send-now', msg.reqId, text) });
        break;
      case 'sstv-halt-tx':
        // Phone requested an immediate TX abort — release PTT, kill audio.
        // guest (#974): a Guest Pass device may cancel only a waiting picture
        // it queued itself; a real transmission is always stopped (main.js).
        this.emit('sstv-halt-tx', { guest: this._sstvGuestOf(ws), refuse: (text) => this._guestRefuse(ws, 'sstv-halt-tx', msg.reqId, text) });
        break;
      case 'sstv-set-auto-enabled':
        // Phone tapped the AUTO-SSTV banner to disable the idle-trigger.
        // Owner-only: idle WSPR/JS8 transmit under the owner's callsign.
        if (ws._passSession) break;
        this.emit('sstv-set-auto-enabled', { enabled: !!msg.enabled });
        break;
      case 'restart-audio':
        // Phone-triggered audio reset. Same effect as Settings → ECHOCAT
        // → "Restart audio" on the desktop: tear down + rebuild the
        // WebRTC audio bridge + JTCAT capture so a Windows RDP shuffle
        // (or any stale audio handle) is recovered without touching the
        // shack PC physically. K3SBP 2026-05-08.
        this.emit('restart-audio');
        break;
      case 'sstv-get-gallery-image':
        // The full picture behind a gallery thumbnail.
        this.emit('sstv-get-gallery-image', { filename: typeof msg.filename === 'string' ? msg.filename : '', requestId: msg.requestId });
        break;
      case 'sstv-get-gallery':
        // Phone requests recent decoded images: { limit, offset }
        this.emit('sstv-get-gallery', { limit: msg.limit || 10, offset: msg.offset || 0, requestId: msg.requestId, thumbs: msg.thumbs === true });
        break;
      case 'sstv-get-compose':
        // Phone asks desktop for its current compose (bg + text layers)
        this.emit('sstv-get-compose');
        break;

      case 'ping':
        this._sendTo(ws, { type: 'pong', ts: msg.ts });
        break;

      // --- CW Keyer messages ---
      case 'paddle':
        this._cwOwnerWs = ws;
        if (!this._cwEnabled || !this._cwKeyer) break;
        // Which way this client keys, once per connection, for bug reports:
        // contact forwarding lets network delay add or drop elements.
        if (!ws._cwPathLogged && msg.state && !msg.hold) {
          ws._cwPathLogged = true;
          this.emit('log', '[CW] This ECHOCAT client forwards paddle contacts (the app, or a web page older than the desktop): network delay can add or drop elements. Reload the web page to key with its own keyer.');
        }
        // Drop paddle events on the floor when the desktop has determined
        // paddle keying can't reach the radio (e.g. Linux cdc_acm rejected
        // TIOCMSET and pyserial fallback couldn't be spawned). Phone-side
        // is gated too, but a stale `cwPaddleAvailable=true` could slip in
        // if the WS message races with the desktop notification — belt
        // and suspenders.
        // Only PRESSES are refused: a release can never key the radio, and
        // dropping it left the keyer believing the contact was still held.
        // The first paddle press of a session could flip availability off
        // mid-element, and the radio then sent dits until STOP (LZ3AW, 1.10.25).
        if (!this._cwPaddleAvailable && msg.state && !msg.hold) break;
        if (!this._cwPaddleAvailable && msg.hold) {
          this._cwPaddleHoldAware = true;
          break;
        }
        // A client that repeats a held contact (`hold: true`, every ~400 ms)
        // is proving the contact is still down, which is what keeps the
        // watchdog below honest — see _armCwPaddleWatchdog.
        // A keepalive only proves the contact is still down: it re-arms the
        // watchdog and never reaches the keyer, where it read as a fresh
        // press mid-element and latched an extra dit or dah (LZ3AW, 1.10.24).
        if (msg.hold) {
          this._cwPaddleHoldAware = true;
          this._armCwPaddleWatchdog();
          break;
        }
        if (msg.state) this.emit('cw-press'); // Idle Mode ends before the keyer starts its first element (#1354)
        if (msg.contact === 'dit') {
          this._cwKeyer.paddleDit(!!msg.state);
        } else if (msg.contact === 'dah') {
          this._cwKeyer.paddleDah(!!msg.state);
        }
        this._armCwPaddleWatchdog();
        break;

      case 'cw-key': {
        this._cwOwnerWs = ws;
        // Timed elements from the client's own keyer (the one its sidetone
        // plays), replayed at their exact spacing through a jitter buffer.
        // The shack keyer is not involved: running a second keyer here from
        // network-delayed contacts is what sent extra and missing dots.
        if (!this._cwEnabled || !this._cwPlayout) break;
        if (!ws._cwPathLogged && msg.down) {
          ws._cwPathLogged = true;
          this.emit('log', '[CW] This ECHOCAT client keys with its own keyer: the radio sends exactly what its sidetone plays, a fixed delay later.');
        }
        if (msg.hold) {
          // Keepalive for a held straight key: only a pending straight-key
          // down needs watching (an iambic element carries its own key-up).
          this._cwPaddleHoldAware = true;
          if (this._cwPlayout.straightDown) this._armCwPaddleWatchdog();
          break;
        }
        // Presses are refused while paddle keying cannot reach the radio;
        // a key-up never is (dropping one is how a key sticks).
        if (msg.down && !this._cwPaddleAvailable) break;
        if (msg.down) this.emit('cw-press'); // ahead of the jitter buffer: the first element is not on the air yet (#1354)
        this._cwPlayout.push({ at: Number(msg.at), down: !!msg.down, ms: msg.ms, cancel: !!msg.cancel });
        if (this._cwPlayout.straightDown) this._armCwPaddleWatchdog();
        else if (!msg.down && this._cwPaddleWatchdog) { clearTimeout(this._cwPaddleWatchdog); this._cwPaddleWatchdog = null; }
        break;
      }

      case 'cw-diag': {
        // The web keyer's timing for one over (renderer/remote.js sendCwDiag):
        // whether the operator heard each element long after the keyer chose
        // it, or the page's timers ran late. One line per over, at most every
        // 3 s. LZ3AW 2026-10-02: extra elements in his own sidetone.
        if (Date.now() - (this._cwDiagLoggedAt || 0) < 3000) break;
        this._cwDiagLoggedAt = Date.now();
        const n = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : '?');
        this.emit('log', `[CW] Web keyer, last over: ${n(msg.elements)} elements at ${n(msg.wpm)} wpm. ` +
          `The sidetone reached the speaker ${n(msg.soundAfterChoiceAvgMs)} ms on average (worst ${n(msg.soundAfterChoiceMaxMs)} ms) after the keyer chose each element, ` +
          `${n(msg.outputLatencyMs)} ms of it the device's audio output. ` +
          `Keyer timers late ${n(msg.timerLateAvgMs)} ms on average (worst ${n(msg.timerLateMaxMs)} ms); paddle input up to ${n(msg.inputLagMaxMs)} ms late.` +
          (/^(half|quarter|off)$/.test(msg.paddleMemory) ? ` Paddle memory: ${msg.paddleMemory}.` : ''));
        break;
      }

      case 'cw-timing': {
        // The page keyer's timing record of one over (#244,
        // lib/cw-keyer-timing-diag.js): how far ahead of its sound each
        // element was chosen, the device's output latency, and where the last
        // paddle release fell. One line per over, at most every 1.5 s;
        // numbers only. Measuring only: nothing here keys.
        if (Date.now() - (this._cwTimingLoggedAt || 0) < 1500) break;
        this._cwTimingLoggedAt = Date.now();
        this.emit('log', cwKeyerTimingDiag.formatLine(msg));
        break;
      }

      case 'cw-config': {
        const wpm = Math.max(5, Math.min(50, msg.wpm || 20));
        const mode = ['iambicA', 'iambicB', 'ultimatic', 'straight'].includes(msg.mode) ? msg.mode : 'iambicB';
        this._cwWpm = wpm;
        this._cwMode = mode;
        if (this._cwKeyer) {
          this._cwKeyer.setWpm(wpm);
          this._cwKeyer.setMode(mode);
        }
        this._sendTo(ws, { type: 'cw-config-ack', wpm, mode });
        this.emit('cw-config', { wpm, mode });
        break;
      }

      case 'cw-stop':
        // Stops the iambic paddle keyer locally (server-side audio sidetone
        // / DTR keyer). Also emit 'cw-cancel-text' so main.js can abort any
        // in-flight macro / freeform CW text sitting in the rig's KY buffer,
        // pyserial helper, DTR timer queue, or SmartSDR cwx queue — AA6C
        // 2026-05-05 asked for a cancel button on the CW pane after
        // mis-clicking a long macro and having to wait it out.
        this._releaseCwPaddle();
        this.emit('cw-cancel-text');
        break;

      case 'cw-text':
        // Send CW text macro/freeform — emitted to main.js for routing to radio.
        // Carry the inline wpm through so main can honor the phone's speed for
        // this send (schema allows an optional wpm; see echocat-protocol.js).
        if (msg.text && typeof msg.text === 'string') {
          this.emit('cw-text', { text: msg.text, wpm: msg.wpm, live: !!msg.live, tell: (m) => this._sendTo(ws, m) });
        }
        break;

      case 'cw-enable':
        // Phone requests to toggle remote CW on/off
        this.emit('cw-enable-request', { enabled: !!msg.enabled });
        break;

      case 'save-custom-cat-buttons':
        if (msg.buttons && Array.isArray(msg.buttons)) {
          this.emit('save-custom-cat-buttons', msg.buttons);
        }
        break;

      // ── Cloud Sync (ECHOCAT) ─────────────────────────────────────
      // The host's cloud identity is never a guest's to replace: a login
      // here rebinds the shack's account and reconciles the owner's log
      // against it. The allowlist above already refuses these; this stays
      // so a future refactor that drops the wall cannot reach cloudBridge.
      case 'cloud-login':
        if (ws._passSession) { this._sendTo(ws, { type: 'cloud-login-result', error: 'guest_pass' }); this._guestRefuse(ws, 'cloud-login', msg.reqId); break; }
        this.emit('cloud-login', msg, (result) => this._sendTo(ws, { type: 'cloud-login-result', ...result }));
        break;
      case 'cloud-register':
        if (ws._passSession) { this._sendTo(ws, { type: 'cloud-register-result', error: 'guest_pass' }); this._guestRefuse(ws, 'cloud-register', msg.reqId); break; }
        this.emit('cloud-register', msg, (result) => this._sendTo(ws, { type: 'cloud-register-result', ...result }));
        break;
      case 'cloud-logout':
        this.emit('cloud-logout', (result) => this._sendTo(ws, { type: 'cloud-logout-result', ...result }));
        break;
      case 'cloud-get-status':
        this.emit('cloud-get-status', (result) => this._sendTo(ws, { type: 'cloud-status', ...result }));
        break;
      case 'cloud-sync-now':
        this.emit('cloud-sync-now', (result) => this._sendTo(ws, { type: 'cloud-sync-result', ...result }));
        break;
      case 'cloud-bulk-upload':
        this.emit('cloud-bulk-upload', (result) => this._sendTo(ws, { type: 'cloud-upload-result', ...result }));
        break;
      case 'cloud-verify-subscription':
        this.emit('cloud-verify-subscription', (result) => this._sendTo(ws, { type: 'cloud-verify-result', ...result }));
        break;
      case 'cloud-save-bmac-email':
        this.emit('cloud-save-bmac-email', msg.bmacEmail, (result) => this._sendTo(ws, { type: 'cloud-bmac-result', ...result }));
        break;
      // Stripe checkout / Customer Portal for the OWNER's account. A Guest
      // Pass rides someone else's rig and must never reach their billing.
      case 'cloud-stripe-checkout':
        if (ws._passSession) { this._sendTo(ws, { type: 'cloud-stripe-result', kind: 'checkout', error: 'guest_pass' }); break; }
        this.emit('cloud-stripe-checkout', { plan: msg.plan }, (result) => this._sendTo(ws, { type: 'cloud-stripe-result', kind: 'checkout', ...result }));
        break;
      // ECHOCAT ask 2026-11-21 item 3 (Casey: yes): an owner device may turn the
      // shack's Cloud Tunnel ON once the account has access. Never a Guest Pass;
      // turning it off from a device is not offered.
      case 'cloud-tunnel-enable':
        if (ws._passSession) { this._sendTo(ws, { type: 'cloud-tunnel-result', ok: false, error: 'guest_pass' }); break; }
        this.emit('cloud-tunnel-enable', (result) => this._sendTo(ws, { type: 'cloud-tunnel-result', ok: false, ...result }));
        break;
      case 'cloud-stripe-portal':
        if (ws._passSession) { this._sendTo(ws, { type: 'cloud-stripe-result', kind: 'portal', error: 'guest_pass' }); break; }
        this.emit('cloud-stripe-portal', (result) => this._sendTo(ws, { type: 'cloud-stripe-result', kind: 'portal', ...result }));
        break;
      case 'kiwi-connect': {
        console.log('[Echo CAT] kiwi-connect received:', JSON.stringify(msg).substring(0, 200));
        // A Guest Pass may use the SDRs the owner set up, never one it names
        // itself (#543, lib/guest-sdr.js); main gets the owner's own entry.
        const sdr = GuestSdr.resolveSdrConnect(msg, this._remoteSettings, { pass: !!ws._passSession });
        if (!sdr.ok) { this._guestRefuse(ws, 'kiwi-connect', msg.reqId, sdr.text); break; }
        this.emit('kiwi-connect', sdr.msg);
        break;
      }
      case 'kiwi-disconnect':
        this.emit('kiwi-disconnect');
        break;
      case 'kiwi-tune':
        // QSY the SDR receiver mid-session. Mobile sends freqKhz as a
        // string (matches the rig `tune` schema). Mode optional — falls
        // back to current mode on the desktop side.
        this.emit('kiwi-tune', { freqKhz: msg.freqKhz, mode: msg.mode });
        break;
      case 'save-settings':
        // The OWNER's settings file. A Guest Pass client never writes it: main
        // merges the partial straight into settings and saves it to disk, so
        // a guest could otherwise rename the station, rewrite its rigs or
        // replace its SSTV templates. The reply is the owner's settings as
        // they are, so the guest's screen snaps back.
        if (ws._passSession) {
          this._sendTo(ws, { type: 'settings-update', settings: this._settingsFor(ws) });
          this._refuseGuestSdrEdit(ws, msg); // #543
          break;
        }
        if (msg.settings) {
          // Only the keys a device has a reason to write (lib/device-settings.js):
          // never a program path, a host, the access door, a token or a
          // credential. Refused keys are logged by name, once each.
          const { patch, refused } = DeviceSettings.filterDevicePatch(msg.settings);
          if (refused.length) {
            const fresh = refused.filter((k) => !this._refusedSettingKeys.has(k));
            fresh.forEach((k) => this._refusedSettingKeys.add(k));
            if (fresh.length) this.emit('log', `[Echo CAT] save-settings from a device: refused ${fresh.join(', ')} (set at the shack only)`);
          }
          if (Object.keys(patch).length) this.emit('save-settings', patch);
        }
        break;
    }
  }

  // ── Guest Pass auth (#46a — Phase 2 protocol bridge) ────────────────
  // Mobile got the pass code via cloud /redeem (which validated owner
  // entitlement + opened a pass_sessions row). The phone then connects
  // to wss://<owner>.potacat.com with { mode: 'pass', passCode,
  // sessionId }. Here we re-validate the code against the public
  // GET /v1/passes/:code endpoint (defensive against last-second
  // revoke), trigger PassEnforcement.loadPass() via the injected
  // callback so CAT commands get gated, and authenticate the WS.

  setPassValidator(fn) { this._passValidator = fn; }
  setPassAuthCallback(fn) { this._onPassAuth = fn; }

  /** True when an OPEN, authenticated pass-mode client is attached
   *  (optionally filtered to one pass code). Lets main.js distinguish
   *  a live single-pass conflict (guest currently driving) from a
   *  stale enforcement session with nobody connected. */
  hasActivePassClient(code) {
    if (!this._wss) return false;
    for (const client of this._wss.clients) {
      if (!client._passSession || !client._authenticated) continue;
      if (client.readyState !== WebSocket.OPEN) continue;
      if (code && client._passSession.code !== code) continue;
      return true;
    }
    return false;
  }

  /**
   * ECHOCAT Web: what the cookies on a WS upgrade prove, or null. Only
   * consulted for gated (tunnel-exposed + tunnel-sourced) connections, so
   * LAN/Tailscale behaviour is byte-identical. A cookie without a
   * matching Origin is refused — that is the cross-site WebSocket case
   * (evil.example opens wss://k3sbp.potacat.com and the browser attaches
   * the cookie); native clients carry no cookie so never hit this.
   */
  _webCookieAuthFor(req, fromTunnel) {
    if (!(this._tunnelExposed && fromTunnel)) return null;
    const cookies = WebGate.parseCookieHeader(req.headers.cookie);
    const devTok = cookies[WebGate.COOKIE_DEVICE];
    const passVal = cookies[WebGate.COOKIE_PASS];
    if (!devTok && !passVal) return null;
    if (!this._browserOriginOk(req)) {
      this.emit('log', `[Web] cookie auth refused: origin=${req.headers.origin || '(none)'} host=${req.headers.host || '?'}`);
      return null;
    }
    if (devTok) {
      const device = this._findDeviceByToken(devTok);
      if (device && WebGate.deviceIsLive(device)) return { device };
    }
    if (passVal) {
      const parsed = WebGate.parsePassCookie(passVal);
      const known = parsed && this._passGateSessions.get(parsed.sessionId);
      if (parsed && known && known.code === parsed.code
          && (known.expiresAt == null || known.expiresAt > Date.now())) {
        return { pass: parsed };
      }
    }
    return null;
  }

  /**
   * Per-device authentication (the 'auth' message's token branch and the
   * ECHOCAT Web cookie branch share this). Expiry check, sliding TTL for
   * guest-tier rows, lastSeen stamp, then the common auth-ok/hydrate tail.
   * Returns false when the token has expired (auth-fail already sent).
   */
  _authenticateWsWithDevice(ws, req, device, opts = {}) {
    // v1.9: trust-tier expiry check. Guest devices have a sliding
    // 180-day expiresAt; trusted and account-linked devices have
    // expiresAt:null and never expire. Refuse with reason:'expired'
    // so the client can route to the re-pair UI instead of guessing
    // it was a bad token. Sliding refresh happens on the lastSeen
    // stamp below — only for non-trusted/non-accountLinked rows so
    // those stay pinned at null.
    if (device.expiresAt != null && Date.now() > device.expiresAt) {
      this._sendTo(ws, { type: 'auth-fail', reason: 'expired' });
      this.emit('log', `Auth refused: device ${device.id} (${device.name}) token expired ${new Date(device.expiresAt).toISOString()}`);
      return false;
    }
    if (!device.trusted && !device.accountLinked) {
      device.expiresAt = Date.now() + DEVICE_TOKEN_SLIDING_TTL_MS;
    }
    device.lastSeen = new Date().toISOString();
    ws._pairedDevice = device;
    this.emit('paired-devices-changed', this.listPairedDevices());
    this.emit('paired-device-connected', { deviceId: device.id, name: device.name });
    this._finishWsAuth(ws, req);
    console.log(`[Echo CAT] Client authenticated via ${opts.via || 'token'}`);
    return true;
  }

  /** The tail every successful non-pass auth ends with. */
  _finishWsAuth(ws, req) {
    ws._authenticated = true;
    // No radio here (this desktop drives a remote shack): refuse at once,
    // before the station state. Refusing on 'client-connected' sent about a
    // megabyte (QSO log, voice macros, directory) to a phone it was about to
    // turn away, once a second while the phone redialled (#301).
    const noRadio = this._noRadioReason();
    if (noRadio) { this._refuseNoRadio(ws, noRadio); return; }
    if (this._ownerMustWait(ws)) { this._holdOwnerDevice(ws); return; }
    this._admitClient(ws, req);
    this._sendTo(ws, this._ownerAuthOk(ws));
    this._hydrateClient(ws);
    this.emit('client-connected', { address: ws._socket?.remoteAddress, platform: ws._clientPlatform || '' });
  }

  /** No token required (local trust): the tail run when the socket's hello
   *  arrives. As _finishWsAuth, without the no-radio refusal the local path
   *  never had. */
  _admitLocalTrust(ws, req) {
    ws._authenticated = true;
    if (this._ownerMustWait(ws)) { this._holdOwnerDevice(ws); return; }
    this._admitClient(ws, req);
    this._sendTo(ws, this._ownerAuthOk(ws));
    this._hydrateClient(ws);
    this.emit('client-connected', { address: ws._remoteAddress, platform: ws._clientPlatform || '' });
    console.log('[Echo CAT] Client signed in on its hello (no token required)');
  }

  _ownerAuthOk(ws) {
    const authOk = { type: 'auth-ok', cloud: this._cloudFor(ws), colorblindMode: !!this._colorblindMode, settings: this._remoteSettings, cwAvailable: this._cwEnabled, cwPaddleAvailable: this._cwPaddleAvailable, cwPaddleReason: this._cwPaddleUnavailableReason, vfoLocked: !!this._vfoLocked, tsHost: this._altHosts.tsHost, tsIp: this._altHosts.tsIp, cloudHost: this._altHosts.cloudHost, tsCertPublic: !!this._tlsCertPublic, fingerprint: this._certFingerprint(), spki: this.certSpkiPin(), stationCallsign: (this._remoteSettings && this._remoteSettings.myCallsign ? String(this._remoteSettings.myCallsign).toUpperCase() : null), audioHeldBy: this._audioHeldByFor(ws) };
    // Surface trust-tier fields so the client UI can show the right
    // badge in Remote Radios and drive the T-14d re-pair nudge.
    // Absent for legacy single-token auth (no paired-device row).
    if (ws._pairedDevice) {
      authOk.expiresAt = ws._pairedDevice.expiresAt == null ? null : ws._pairedDevice.expiresAt;
      authOk.accountLinked = !!ws._pairedDevice.accountLinked;
      authOk.trusted = !!ws._pairedDevice.trusted;
    }
    return authOk;
  }

  // ── Guest Pass hopping and take-over (Casey 2026-10-27) ─────────────────
  // Who has the radio: the owner at any time (after a confirm on their
  // device, or the desktop banner's Take over), else the guest who holds it
  // (connected, paused, or inside the 60 s reconnect hold main runs), else
  // the next pass holder to arrive. main supplies whether a pass session is
  // live; this file keeps the sockets.

  /** main: () => ({ live, paused, code, call, endsAt }) for the pass session. */
  setPassLiveCheck(fn) { this._passLiveFn = typeof fn === 'function' ? fn : null; }
  _passLiveInfo() {
    try { return this._passLiveFn ? this._passLiveFn() : null; } catch { return null; }
  }
  /** An owner device arriving while a guest holds the rig waits for a confirm. */
  _ownerMustWait(ws) {
    if (!ws || ws._passSession || this._passPause) return false;
    const info = this._passLiveInfo();
    return !!(info && info.live && !info.paused);
  }
  _holdOwnerDevice(ws) {
    const info = this._passLiveInfo() || {};
    ws._ownerWaiting = true;
    const authOk = this._ownerAuthOk(ws);
    const fields = this._guestWaitingFields(info);
    // Owner devices only (_finishWsAuth, a non-pass auth): the pass code is theirs to see.
    authOk.passGuest = { callsign: info.call || '', passCode: String(info.code || ''), endsAt: info.endsAt || null, ...fields };
    ws._guestSeen = fields;
    this._sendTo(ws, authOk);
    this.emit('log', `Guest Pass: an owner device connected while ${info.call || 'a guest'} holds the rig; waiting for Take over`);
  }
  /** An owner device that was waiting operates now (it took over, or the pass ended). */
  _admitWaitingOwner(ws, extra) {
    if (!ws || ws.readyState !== WebSocket.OPEN || !ws._ownerWaiting) return;
    ws._ownerWaiting = false;
    this._admitClient(ws, null);
    if (extra) this._sendTo(ws, extra);
    this._hydrateClient(ws);
    this.emit('client-connected', { address: ws._socket?.remoteAddress, platform: ws._clientPlatform || '' });
  }
  /** An owner device that is operating (owner-presence; a device that never
   *  said counts as operating, so older apps keep the old behaviour). A phone
   *  merely connected in the background lends the rig. */
  _anyOwnerOperating() {
    for (const c of this._clients) {
      if (c.readyState === WebSocket.OPEN && c._authenticated && !c._passSession && c._ownerOperating !== false) return true;
    }
    return false;
  }
  _ownerPresence(ws, operating) {
    const was = ws._ownerOperating !== false;
    ws._ownerOperating = operating;
    if (was === operating) return;
    this.emit('log', `ECHOCAT: an owner device is ${operating ? 'operating' : 'idle (the rig may be lent)'}`);
    // A waiting device stays waiting either way: only pass-take-over takes
    // the rig. A device going idle after a take-over hands nothing back: the
    // hand-back rule (#200 step 4) offers the radio to the guest after 5
    // minutes without owner activity, and "operating" is not activity.
  }
  /** A guest takes the rig: an owner device moves to waiting (told
   *  pass-guest-waiting) instead of being kicked. */
  _ownerWaitBehindGuest(c) {
    if (this._clients.has(c) || this._client === c) this._onClientGone(c);
    if (this._client === c) this._client = null;
    c._ownerWaiting = true;
    const info = this._passLiveInfo() || {};
    this._sendGuestWaiting(c, info);
    this.emit('log', `Guest Pass: ${info.call || 'a guest'} has the rig; an idle owner device now waits for Take over`);
  }

  // -- The guest's activity on the take-over dialog (ECHOCAT handoff
  // 2026-11-22, lib/pass-guest-activity.js). A waiting owner device learns
  // only whether the guest is connected and when they last used the radio,
  // and hears again only when that changes: connected flips, or the guest
  // acts after 2 minutes or more without an action.

  /** {connected, lastActiveAt?} for passGuest / pass-guest-waiting. */
  _guestWaitingFields(info) {
    let connected = false;
    try { connected = this.hasActivePassClient(); } catch { connected = false; }
    return GuestActivity.waitingFields(this._guestActivity, { connected, code: info && info.code });
  }
  _sendGuestWaiting(ws, info) {
    const i = info || this._passLiveInfo() || {};
    const fields = this._guestWaitingFields(i);
    ws._guestSeen = fields;
    // Only ever an owner device (_ownerWaiting is never set on a pass socket).
    this._sendTo(ws, { type: 'pass-guest-waiting', callsign: i.call || '', passCode: String(i.code || ''), endsAt: i.endsAt || null, ...fields });
  }
  /** Tell every waiting owner device what changed (woke: the guest was idle and acted). */
  _refreshGuestWaiting(woke = false) {
    if (!this._wss) return;
    let info = null;
    for (const c of this._wss.clients) {
      if (!c._ownerWaiting || c.readyState !== WebSocket.OPEN) continue;
      info = info || this._passLiveInfo() || {};
      const fields = this._guestWaitingFields(info);
      if (GuestActivity.shouldResend(c._guestSeen, fields, woke)) this._sendGuestWaiting(c, info);
    }
  }
  /** A message from the guest's on-air socket: an action on the radio moves the clock. */
  _noteGuestMessage(msg) {
    const r = GuestActivity.noteMessage(this._guestActivity, msg, this._now());
    this._guestActivity = r.state;
    if (r.woke) this._refreshGuestWaiting(true);
  }

  /**
   * The owner takes the radio back: every guest socket is paused (kept open,
   * told pass-paused, sends nothing but pass-leave/ping) and main stops the
   * guest's transmitters and gives the station its own call. source is
   * 'device' (an owner device's pass-take-over) or 'desktop'. Nothing hands
   * it back on its own: the owner's Give it back, or the guest's
   * pass-take-back after 5 minutes without owner activity (#200 step 4).
   * opts.message: the owner's words to the guest (Share My Rig, #200); a new
   * message while the owner already holds the radio replaces the old one.
   */
  takeOverPass(source, ownerWs = null, opts = null) {
    const ok = { type: 'pass-take-over-ok' };
    const o = opts || {};
    if (this._passPause) {
      const r = OwnerControls.takeNow({ hold: this._passPause }, { message: o.message });
      if (r.changed) this._passPause = r.controls.hold;
      // Pressing Take the radio again is the owner at the radio.
      this.noteOwnerActive();
      if (r.changed) { this.broadcastPassState(); this._emitOwnerControls(); }
      this._admitWaitingOwner(ownerWs, ok);
      return true;
    }
    const info = this._passLiveInfo();
    if (!info || !info.live || !this._wss) { this._clearPassTake(); this._admitWaitingOwner(ownerWs, ok); return false; }
    // A pending take becomes the hold (its message carried when none is typed).
    const r = OwnerControls.takeNow({ hold: null, take: this._passTake }, { source, message: o.message, now: this._now() });
    this._clearPassTake();
    this._passPause = r.controls.hold;
    this._admitting = ownerWs || true;
    try {
      for (const c of [...this._wss.clients]) {
        if (c._passSession && c._authenticated && c.readyState === WebSocket.OPEN && !c._passParked) this._parkGuest(c);
      }
    } finally { this._admitting = null; }
    this.emit('log', `Guest Pass: the owner took the rig back from ${info.call || 'the guest'} (${this._passPause.source}); the pass is paused`);
    this.emit('pass-paused', { by: 'owner', source: this._passPause.source });
    this._armOwnerIdle();
    this.broadcastPassState();
    this._emitOwnerControls();
    this._admitWaitingOwner(ownerWs, ok);
    return true;
  }

  // ── The owner's controls in Share My Rig (#200, lib/pass-owner-controls.js) ──

  /**
   * Take the radio in 5 minutes (delayMs for tests). The guest is told
   * on-air/owner-soon with takeAt and the message and keeps operating; at
   * takeAt the owner takes the radio (takeOverPass). Refused with no live
   * guest or while the owner already holds the radio.
   * @returns {{ok: boolean, reason?: string, takeAt?: string}}
   */
  scheduleTakeOverPass(opts) {
    const o = opts || {};
    const info = this._passLiveInfo();
    if (!info || !info.live || !this._wss) return { ok: false, reason: 'no-guest' };
    const r = OwnerControls.takeLater({ hold: this._passPause, take: this._passTake }, { message: o.message, delayMs: o.delayMs, now: Date.now() });
    if (!r.ok) return { ok: false, reason: r.reason };
    this._clearPassTake();
    this._passTake = r.controls.take;
    const wait = OwnerControls.msUntilTake(r.controls, Date.now());
    this._passTakeTimer = setTimeout(() => this._passTakeDue(), wait);
    if (this._passTakeTimer.unref) this._passTakeTimer.unref();
    this.emit('log', `Guest Pass: the owner takes the radio from ${info.call || 'the guest'} at ${new Date(r.takeAt).toISOString()}${this._passTake.message ? ' (with a message)' : ''}`);
    this.broadcastPassState();
    this._emitOwnerControls();
    return { ok: true, takeAt: new Date(r.takeAt).toISOString() };
  }
  _passTakeDue() {
    this._passTakeTimer = null;
    if (!this._passTake) return;
    if (!OwnerControls.takeDue({ take: this._passTake }, Date.now())) {
      // Woken early (timer drift): wait out the rest.
      this._passTakeTimer = setTimeout(() => this._passTakeDue(), OwnerControls.msUntilTake({ take: this._passTake }, Date.now()) || 1);
      if (this._passTakeTimer.unref) this._passTakeTimer.unref();
      return;
    }
    if (!this.takeOverPass('desktop')) {
      this._clearPassTake();
      this.broadcastPassState();
      this._emitOwnerControls();
    }
  }
  /** Cancel a pending take: the guest is back to plain on-air. */
  cancelPassTake() {
    const r = OwnerControls.cancelTake({ hold: this._passPause, take: this._passTake });
    if (!r.ok) return false;
    this._clearPassTake();
    this.emit('log', 'Guest Pass: the owner cancelled the pending take; the guest keeps the radio');
    this.broadcastPassState();
    this._emitOwnerControls();
    return true;
  }
  _clearPassTake() {
    if (this._passTakeTimer) { clearTimeout(this._passTakeTimer); this._passTakeTimer = null; }
    this._passTake = null;
  }
  /** What Share My Rig shows: who has the radio, a pending take, the message,
   *  and the status line in words (lib/pass-owner-controls.js ownerStatus). */
  getPassOwnerControls() {
    const hold = this._passPause || null;
    const take = this._passTake || null;
    const f = PassState.ownerHoldFacts(hold);
    const info = this._passLiveInfo() || {};
    let connected = true;
    try { connected = this.hasActivePassClient(); } catch { /* no server yet */ }
    return {
      status: OwnerControls.ownerStatus({ hold, take }, { guest: info.call || '', connected }),
      held: !!hold,
      heldSource: hold ? hold.source : null,
      tookAt: f.tookAt,
      lastActiveAt: f.lastActiveAt,
      message: hold ? (hold.message || '') : (take ? (take.message || '') : ''),
      takeAt: take ? take.at : null,
    };
  }
  // -- The hand-back rule (#200 step 4, Casey 2026-11-14) ----------------
  // The radio stays the owner's while the owner uses it. After 5 minutes
  // with no owner activity (lib/pass-owner-activity.js) the guest is told
  // the radio is free (waiting/owner-idle) and may send pass-take-back.
  // Nothing switches on its own; owner activity withdraws the offer. One
  // timer, set for when the owner would be idle 5 minutes; activity only
  // moves lastActiveAt, and the timer re-arms for the rest when it fires.

  /** The station's clock (tests replace it). */
  _now() { return typeof this._clock === 'function' ? this._clock() : Date.now(); }
  _ownerIdleLimit() { return Number.isFinite(this._ownerIdleMs) ? this._ownerIdleMs : PassState.OWNER_IDLE_MS; }

  /**
   * Owner activity of a kind from lib/pass-owner-activity.js (main for the
   * station itself, the message switch for an owner device). Any other kind
   * is ignored. Only matters while the owner holds the radio.
   */
  noteOwnerActivity(kind, now) {
    if (!OwnerActivity.isOwnerActivity(kind)) return false;
    if (!this._passPause) return false;
    this.noteOwnerActive(now);
    return true;
  }

  /** The owner did something on the radio while holding it (the step 3 seam). */
  noteOwnerActive(now) {
    if (!this._passPause) return;
    const wasIdle = !!this._passPause.idle;
    this._passPause = PassState.noteOwnerActive(this._passPause, now != null ? now : this._now());
    if (!wasIdle) return;
    // The offer is withdrawn: the guest is back to waiting/owner-has-radio.
    this.emit('log', 'Guest Pass: the owner is using the radio again; the guest waits for Give it back');
    this._armOwnerIdle();
    this.broadcastPassState();
    this._emitOwnerControls();
  }

  _armOwnerIdle() {
    this._clearOwnerIdle();
    if (!this._passPause || this._passPause.idle) return;
    const wait = PassState.msUntilOwnerIdle(this._passPause, this._now(), this._ownerIdleLimit());
    if (wait == null) return;
    this._ownerIdleTimer = setTimeout(() => this._ownerIdleCheck(), Math.max(1, wait));
    if (this._ownerIdleTimer.unref) this._ownerIdleTimer.unref();
  }
  _clearOwnerIdle() {
    if (this._ownerIdleTimer) { clearTimeout(this._ownerIdleTimer); this._ownerIdleTimer = null; }
  }

  /** The idle timer fired: offer the radio back once, or wait out the rest. */
  _ownerIdleCheck() {
    this._ownerIdleTimer = null;
    if (!this._passPause || this._passPause.idle) return;
    const now = this._now();
    const r = PassState.offerOwnerIdle(this._passPause, now, this._ownerIdleLimit());
    if (!r.offered) { this._armOwnerIdle(); return; }
    this._passPause = r.hold;
    const info = this._passLiveInfo() || {};
    this.emit('log', `Guest Pass: the owner has not used the radio for ${Math.round(this._ownerIdleLimit() / 60000)} minutes; ${info.call || 'the guest'} is told it is free and may take it back`);
    this.broadcastPassState();
    this._emitOwnerControls();
    this._ownerIdleOffered(info, now);
  }

  /**
   * Once per idle offer: main's onOwnerIdleOffered(session) hears it (the
   * seam for Cloud's notify {kind: radio_free}, a later PR). The session:
   * the pass code, the guest's call, the session token of the guest's device
   * that was on the air (null when it is not connected) and when.
   */
  _ownerIdleOffered(info, now) {
    let sessionId = null;
    if (this._wss) {
      for (const c of this._wss.clients) {
        if (c._passSession && c._authenticated && !c._passStandby && c.readyState === WebSocket.OPEN) { sessionId = c._passSession.sessionId || null; break; }
      }
    }
    this.emit('pass-owner-idle-offered', {
      code: info.code || null,
      call: info.call || '',
      sessionId,
      offeredAt: new Date(now).toISOString(),
    });
  }

  /**
   * C2S pass-take-back: "Take the radio" after the owner's 5 idle minutes.
   * Granted only while this connection is told waiting/owner-idle, to the
   * guest's device that was on the air, from a client that knows pass-state.
   * Refused (anything else, a pending take, a waiting second device): the
   * current pass-state, sent again.
   */
  _passTakeBack(ws) {
    const facts = this._passFacts(ws);
    const capable = PassState.hasCapability(ws._clientCapabilities);
    if (!capable || !PassState.canTakeBack(facts)) {
      const why = !capable ? 'an older client' : !facts.ownerHolds ? 'the owner does not hold the radio'
        : facts.standby ? 'another of the guest\'s devices has the pass' : !facts.ownerIdle ? 'the owner is using the radio' : 'not offered';
      this.emit('log', `Guest Pass: pass-take-back refused (${why})`);
      this._sendPassState(ws, true);
      return false;
    }
    const info = this._passLiveInfo() || {};
    this.emit('log', `Guest Pass: ${info.call || 'the guest'} took the radio back after the owner's idle minutes`);
    return this.resumePass();
  }
  _emitOwnerControls() {
    this.emit('pass-owner-controls', this.getPassOwnerControls());
  }
  _parkGuest(c) {
    c._passParked = true;
    if (this._clients.has(c) || this._client === c) this._onClientGone(c);
    if (this._client === c) this._client = null;
    this._sendTo(c, { type: 'pass-paused', by: 'owner', at: new Date(this._passPause ? this._passPause.at : Date.now()).toISOString() });
  }
  /** Hand the radio back to the paused guest. */
  resumePass(source) {
    const p = this._passPause;
    if (!p || (source && p.source !== source) || !this._wss) return false;
    this._passPause = null;
    this._clearPassTake();
    this._clearOwnerIdle();
    // A device waiting for another of the same guest's devices stays waiting.
    const parked = [...this._wss.clients].filter((c) => c._passParked && !c._passStandby && c._passSession && c.readyState === WebSocket.OPEN);
    this.emit('log', `Guest Pass: the owner handed the rig back${parked.length ? '' : ' (the guest is not connected)'}`);
    // main first: it resumes the session and lends the station again, so
    // the call each guest is told below is the guest's.
    this.emit('pass-resumed', { guestConnected: parked.length > 0 });
    for (const c of parked) {
      c._passParked = false;
      this._admitClient(c, null);
      this._sendTo(c, { type: 'pass-resumed', settings: this._settingsFor(c), stationCallsign: String(this._passOnAirCall(c) || '') });
      this._hydratePassClient(c);
      this.emit('client-connected', { address: c._socket?.remoteAddress, pass: c._passSession.code });
    }
    this.broadcastPassState();
    this._emitOwnerControls();
    if (!parked.length) {
      const info = this._passLiveInfo() || {};
      this.emit('pass-client-disconnected', { code: info.code || null });
    }
    return true;
  }
  isPassPaused() { return !!this._passPause; }
  /** A voice macro started or stopped on the shack (any source). */
  broadcastVoiceMacroPlaying(playing, label) {
    this._sendToAll({ type: 'voice-macro-playing', playing: !!playing, label: label || '' });
  }
  /** The guest leaves on purpose: the rig is free now, the pass stays theirs. */
  _passLeave(ws) {
    const code = ws._passSession && ws._passSession.code;
    this._sendTo(ws, { type: 'pass-left' });
    Object.assign(ws, { _passSession: null, _passParked: false, _authenticated: false, _left: true });
    setTimeout(() => { try { ws.close(1000, 'pass-left'); } catch {} }, 50);
    this.emit('log', `Guest Pass: the guest left the rig (pass ${code}); it is free now`);
    this.emit('pass-guest-left', { code });
    if (this._clients.has(ws) || this._client === ws) this._onClientGone(ws);
  }
  _hydratePassClient(ws) {
    if (this._lastSpots.length > 0) this._sendTo(ws, { type: 'spots', data: this._lastSpots });
    this._sendTo(ws, { type: 'status', ...this._radioStatus });
    // JS8 hydration — guests may BROWSE (js8-thread-open is deliberately
    // ungated), and browsing needs an inbox to browse (mobile team,
    // 2026-08-09 — docs/desktop-asks/js8-mobile-gaps.md). Activity/idle
    // feeds are read-only information and hydrate for guests too.
    this._sendActivityHydration(ws);   // the router, before any content
    this._sendJs8Hydration(ws);
  }

  async _authenticatePass(ws, msg, req) {
    if (ws._authenticated) return;
    const addr = ws._socket?.remoteAddress || 'unknown';
    const passCodeMasked = (msg.passCode || '').slice(0, 4) + '****';
    this.emit('log', `Guest Pass auth attempt: code=${passCodeMasked} from=${addr}`);
    try {
      // The validator requires the 256-bit session_token from /redeem;
      // main.js does the shape-check + validate-session POST. A missing or
      // pre-009 (integer) sessionId is treated as invalid auth:
      // the validator returns null and we send auth-fail, which
      // prompts the guest's app to re-open the pass link and pick
      // up a fresh high-entropy token via /redeem.
      let profile;
      try { profile = await this._passValidator(msg.passCode, msg.sessionId); }
      catch (err) {
        // Cloud could not answer (rate limit, Cloud down, no network). The
        // pass may be fine: say so, and never in words an older phone reads
        // as revoked (#541). The guest's client asks again later.
        if (err && err.code === 'pass_check_failed') {
          this.emit('log', `Guest Pass not checked (Cloud did not answer): code=${passCodeMasked} from=${addr} — ${err.message || err}`);
          this._passRefuse(ws, passAuthFail(PASS_CHECK_FAILED_TEXT, 'pass_check_failed'));
          return;
        }
        throw err;
      }
      if (ws.readyState > WebSocket.OPEN) return; // gone meanwhile: the pass is not loaded for nobody
      if (!profile || !profile.code) {
        this.emit('log', `Guest Pass DENIED (code not found / expired / cancelled / session mismatch): code=${passCodeMasked} from=${addr}`);
        const extra = {};
        if (profile && profile.reason) extra.passReason = String(profile.reason);
        if (profile && profile.at) extra.passAt = String(profile.at);
        this._passRefuse(ws, passAuthFail('Pass not found, expired, revoked, or session not recognized', 'pass_not_valid', extra));
        return;
      }
      // The owner is operating from one of their devices with no pass on the
      // rig: a guest waits for them to leave (Casey 2026-10-27).
      if (!this._passPause && this._anyOwnerOperating() && !(this._passLiveInfo() || {}).live) {
        this.emit('log', `Guest Pass refused: code=${profile.code} — the owner is operating`);
        this._passRefuse(ws, passAuthFail('The owner is operating this radio.', 'rig_in_use', { by: 'owner', _owner: profile.owner_callsign }), profile.expires_at);
        return;
      }
      if (this._onPassAuth) {
        try { await this._onPassAuth(profile.code, msg.sessionId, profile); }
        catch (err) {
          this.emit('log', `Guest Pass DENIED (PassEnforcement.load failed): code=${profile.code} reason=${err.message || err}`);
          let fail;
          if (err && err.code === 'rig_in_use') {
            fail = passAuthFail(err.message || 'Pass load failed', 'rig_in_use', { by: err.by === 'owner' ? 'owner' : 'guest', _owner: profile.owner_callsign });
          } else if (err && err.code === 'pass_check_failed') {
            // Cloud did not answer: a failed check, not a dead pass (#541).
            fail = passAuthFail(PASS_CHECK_FAILED_TEXT, 'pass_check_failed');
          } else {
            fail = { type: 'auth-fail', reason: err.message || 'Pass load failed' };
          }
          this._passRefuse(ws, fail, profile.expires_at);
          return;
        }
        if (ws.readyState > WebSocket.OPEN) { // gone meanwhile: the usual wait for a guest to come back
          if (!this.hasActivePassClient()) this.emit('pass-client-disconnected', { code: profile.code });
          return;
        }
      }
      // A second device on the same pass session, from a client that knows
      // pass-state (#541 step 2): admitted waiting; pass-claim swaps the two.
      // An older client takes the radio from it as before (_admitClient).
      const onAirPeer = PassState.hasCapability(ws._clientCapabilities)
        ? this._passOnAirPeer(ws, profile.code, msg.sessionId) : null;
      ws._passSession = {
        code: profile.code,
        sessionId: msg.sessionId || null,
        ownerCallsign: profile.owner_callsign,
        passProfile: profile,
      };
      ws._authenticated = true;
      // The guest's activity clock; a reconnect keeps it (lib/pass-guest-activity.js).
      this._guestActivity = GuestActivity.startSession(this._guestActivity, profile.code, this._now());
      // The owner has the rig: the guest is admitted paused and gets it back
      // when the owner hands it over. A standby device is parked too: it
      // sends nothing but pass-claim / pass-leave / ping until it is on air.
      const standby = !!onAirPeer;
      if (standby) ws._passStandby = true;
      const parked = !!this._passPause || standby;
      if (parked) ws._passParked = true;
      else this._admitClient(ws, req);
      this._sendTo(ws, {
        type: 'auth-ok',
        colorblindMode: !!this._colorblindMode,
        settings: this._settingsFor(ws),
        cwAvailable: this._cwEnabled,
        cwPaddleAvailable: this._cwPaddleAvailable,
        cwPaddleReason: this._cwPaddleUnavailableReason,
        vfoLocked: !!this._vfoLocked,
        tsHost: this._altHosts.tsHost,
        tsIp: this._altHosts.tsIp,
        cloudHost: this._altHosts.cloudHost,
        tsCertPublic: !!this._tlsCertPublic,
        fingerprint: this._certFingerprint(), spki: this.certSpkiPin(),
        // Top-level stationCallsign (and settings.myCallsign above) carry
        // the ON-AIR call of the lease (lib/pass-enforcement.js identityFor):
        // the guest's account callsign, else an older pass's station_callsign,
        // else '' = no verified call, listen and log only. Always a string
        // here: null means "an older desktop" to every client. The guest's
        // device builds FT8 replies, macros and hand-logged STATION_CALLSIGN
        // from it, so it identifies under the call the shack transmits.
        stationCallsign: String(this._passOnAirCall(ws) || ''),
        passSession: {
          code: profile.code,
          sessionId: msg.sessionId || null,
          ownerCallsign: profile.owner_callsign,
          privilegeClass: profile.privilege_class,
          maxPowerW: profile.max_power_w,
          allowedModes: profile.allowed_modes,
          expiresAt: profile.expires_at,
          stationCallsign: profile.station_callsign,
          operatorCallsign: profile.operator_callsign,
          controlOperatorCallsign: profile.control_operator_callsign,
        },
      });
      // A waiting owner device hears the guest is connected again.
      this._refreshGuestWaiting();
      if (parked) {
        if (this._passPause) {
          this._sendTo(ws, { type: 'pass-paused', by: 'owner', at: new Date(this._passPause.at).toISOString() });
          this.emit('log', `Guest Pass authenticated while the owner is operating: code=${profile.code} — paused until the owner hands the rig back`);
        } else {
          this.emit('log', `Guest Pass: a second device on the same pass session (code=${profile.code}) waits; the other device keeps the radio until pass-claim`);
        }
        this._sendPassState(ws);
        return;
      }
      this._hydratePassClient(ws);
      this._sendPassState(ws);
      // A standby device of this guest now names the device that is on air.
      this.broadcastPassState();
      // The session id is HALF the guest's credential (with the code it is
      // the __Host-echocat_pass cookie value and the WS pass auth), so the
      // log keeps a prefix — enough to match a cloud row, not enough to
      // ride the pass from a pasted bug report.
      const sidTag = msg.sessionId ? String(msg.sessionId).slice(0, 8) + '…' : 'n/a';
      this.emit('log', `Guest Pass authenticated: code=${profile.code} owner=${profile.owner_callsign} guest-session=${sidTag} class=${profile.privilege_class} maxW=${profile.max_power_w} from=${addr}`);
      this.emit('client-connected', { address: ws._socket?.remoteAddress, pass: profile.code });
    } catch (err) {
      this.emit('log', `Guest Pass ERROR (validator threw): code=${passCodeMasked} from=${addr} err=${err.message || err}`);
      this._passRefuse(ws, passAuthFail(PASS_CHECK_FAILED_TEXT, 'pass_check_failed'));
    }
  }

  // ── Guest Pass states (#541 step 2, lib/pass-state.js) ───────────────
  // One pass-state per Guest Pass connection, sent on connect and on every
  // change, only to a client that said 'pass-state' in its hello.

  /** A refused Guest Pass auth: the older fields as before, plus passState
   *  (the same shape as pass-state, without `type`) for a client that knows it. */
  _passRefuse(ws, fail, endsAt) {
    if (fail && fail.code && PassState.hasCapability(ws._clientCapabilities)) {
      const ps = PassState.fromAuthFail({ code: fail.code, by: fail.by, passReason: fail.passReason, passAt: fail.passAt, endsAt });
      if (ps) { const { type: _t, ...rest } = ps; fail.passState = rest; }
    }
    this._sendTo(ws, fail);
  }

  /** The guest's device that is on the air on this pass session, other than ws. */
  _passOnAirPeer(ws, code, sessionId) {
    if (!this._wss) return null;
    const c0 = String(code || (ws._passSession && ws._passSession.code) || '').toLowerCase();
    const s0 = sessionId !== undefined ? sessionId : (ws._passSession && ws._passSession.sessionId);
    if (!c0 || !s0) return null;
    for (const c of this._wss.clients) {
      if (c === ws || !c._passSession || !c._authenticated || c._passStandby) continue;
      if (c.readyState !== WebSocket.OPEN) continue;
      if (String(c._passSession.code || '').toLowerCase() !== c0 || c._passSession.sessionId !== s0) continue;
      return c;
    }
    return null;
  }

  /** What the station knows for this connection's pass-state. */
  _passFacts(ws) {
    const info = this._passLiveInfo() || {};
    const peer = ws._passStandby ? this._passOnAirPeer(ws) : null;
    const profile = (ws._passSession && ws._passSession.passProfile) || {};
    const pause = this._passPause || null;
    return {
      ownerHolds: !!pause,
      ownerIdle: !!(pause && pause.idle),          // step 4 (#200): the 5-minute idle offer
      take: this._passTake || null,                // step 3 (#200): a pending "Take the radio"
      message: (pause && pause.message) || '',
      standby: !!ws._passStandby,
      sameSession: !!peer,
      onAirDevice: peer ? PassState.deviceName(peer._clientPlatform) : '',
      expiring: !!info.expiring,
      endsAt: info.endsAt || profile.expires_at || null,
    };
  }

  /** Send this connection its pass-state if it changed (force: send anyway). */
  _sendPassState(ws, force) {
    if (!ws || !ws._passSession || ws.readyState !== WebSocket.OPEN) return;
    if (!PassState.hasCapability(ws._clientCapabilities)) return;
    const ps = PassState.forConnection(this._passFacts(ws));
    if (!ps) return;
    if (!force && PassState.same(ps, ws._lastPassState)) return;
    ws._lastPassState = ps;
    this._sendTo(ws, ps);
  }

  /** main and the pause / resume / claim paths: re-send every pass-state that changed. */
  broadcastPassState() {
    if (!this._wss) return;
    for (const c of this._wss.clients) {
      if (c._passSession && c._authenticated) this._sendPassState(c);
    }
  }

  /**
   * C2S pass-claim: "Use it here instead". Granted only for the same pass
   * session while this device waits for the other one (other-device), never
   * while the owner holds the radio or a take is pending. Granted: the two
   * swap with no redial; the old device waits, naming the new one (an older
   * client there is displaced with kicked, as before). Refused: the current
   * pass-state, sent again.
   */
  _passClaim(ws) {
    const facts = this._passFacts(ws);
    const peer = ws._passStandby ? this._passOnAirPeer(ws) : null;
    // The device on air left without a successor: the radio is free for this one.
    const orphan = ws._passStandby && !peer && !facts.ownerHolds && !facts.take;
    if (!orphan && !PassState.canClaim(facts)) {
      this.emit('log', `Guest Pass: pass-claim refused (${facts.ownerHolds ? 'the owner holds the radio' : facts.take ? 'the owner is taking the radio' : 'not waiting for another device'})`);
      this._sendPassState(ws, true);
      return;
    }
    if (peer) {
      if (PassState.hasCapability(peer._clientCapabilities)) this._standbyGuest(peer);
      else this._displaceOne(peer, ws, null);
    }
    this._putPassOnAir(ws);
    this.emit('log', `Guest Pass: the guest moved the radio to another of their devices (${ws._clientPlatform || 'unknown'})`);
    this.broadcastPassState();
  }

  /** This guest device waits for another of the same guest's devices. */
  _standbyGuest(c) {
    c._passStandby = true;
    c._passParked = true;
    if (this._clients.has(c) || this._client === c) this._onClientGone(c);
    if (this._client === c) this._client = null;
  }

  /** A waiting guest device goes on the air (claim, or the one on air left). */
  _putPassOnAir(ws) {
    ws._passStandby = false;
    if (this._passPause) return; // stays parked: the owner has the radio
    ws._passParked = false;
    this._admitClient(ws, null);
    this._hydratePassClient(ws);
    this.emit('client-connected', { address: ws._socket?.remoteAddress, pass: ws._passSession.code });
  }

  /** The device on air on a pass session closed: a device of the same guest
   *  that was waiting for it takes its place. */
  _promotePassStandby(gone) {
    if (!this._wss || !gone || !gone._passSession || gone._passStandby) return;
    const code = String(gone._passSession.code || '').toLowerCase();
    const sid = gone._passSession.sessionId;
    let next = null;
    for (const c of this._wss.clients) {
      if (c === gone || !c._passSession || !c._authenticated || c.readyState !== WebSocket.OPEN) continue;
      if (String(c._passSession.code || '').toLowerCase() !== code || c._passSession.sessionId !== sid) continue;
      if (!c._passStandby) return; // another device of this guest is on air already
      if (!next) next = c;
    }
    if (!next) return;
    this.emit('log', `Guest Pass: the guest's device on the air left; their other device takes the radio`);
    this._putPassOnAir(next);
    this.broadcastPassState();
  }

  // Called by main.js when PassEnforcement emits 'ended' (expiry,
  // revoke, owner_override). Tells every pass-authed client the session
  // is over so the mobile UI can flip the banner + show PassEndedModal.
  // Connections are NOT force-closed here — mobile decides whether to
  // disconnect or remain on LAN/cloud as a free-tier client (if it has
  // its own pairing).
  /** Tell the connected client why it cannot operate here, then close it.
   *  Used while this desktop is itself driving a remote shack: it has no
   *  radio to offer (docs/remote-desktop-parity-spec.md, A8). `retry: false`
   *  says redialling will not help until something changes here (#301). */
  refuseCurrentClient(reason) {
    const ws = this._client;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    this._sendTo(ws, { type: 'rig-blocked', reason: String(reason || 'This radio is not available'), retry: false });
    setTimeout(() => { try { ws.close(1008, 'no radio here'); } catch {} }, 750);
    return true;
  }

  /** main: () => reason string while this desktop has no radio to share, else null. */
  setNoRadioCheck(fn) { this._noRadioFn = typeof fn === 'function' ? fn : null; }
  _noRadioReason() {
    try { return this._noRadioFn ? (this._noRadioFn() || null) : null; } catch { return null; }
  }
  /** Refuse a socket that just authenticated: auth-ok (so the app knows the
   *  pairing is good, not a bad token), the reason, then close. No state push,
   *  and the client already attached is left alone. */
  _refuseNoRadio(ws, reason) {
    this._sendTo(ws, this._ownerAuthOk(ws));
    this._sendTo(ws, { type: 'rig-blocked', reason: String(reason), retry: false });
    this.emit('log', `Device refused before the state push: ${reason}`);
    setTimeout(() => { try { ws.close(1008, 'no radio here'); } catch {} }, 750);
  }

  broadcastPassEnded(reason, code = null) {
    let n = 0;
    const endedCodes = new Set();
    if (code) endedCodes.add(String(code).toLowerCase());
    for (const client of this._wss.clients) {
      if (client._passSession && client.readyState === WebSocket.OPEN) {
        // An expired or cancelled pass is over: say so in pass-state first
        // (#541 step 2). Any other ending closed one session; the pass is good.
        if (PassState.hasCapability(client._clientCapabilities)) {
          const profile = client._passSession.passProfile || {};
          const over = PassState.fromPassEnded(reason, { endsAt: profile.expires_at });
          if (over) this._sendTo(client, over);
        }
        this._sendTo(client, { type: 'pass-ended', reason, code: client._passSession.code });
        if (client._passSession.code) endedCodes.add(String(client._passSession.code).toLowerCase());
        n++;
        // The lease is over: the socket goes with it. Until 2026-10-27 the
        // guest stayed connected, authenticated, with PassEnforcement back
        // at idle — full control of the rig with no limits and the owner's
        // call on the air. A guest who wants back in redeems again.
        client._passSession = null;
        client._passParked = false;
        client._authenticated = false;
        try { client.close(protocol.CLOSE_CODES.PASS_ENDED, 'pass-ended'); } catch { /* already closing */ }
      }
    }
    // No guest any more: nothing is paused or pending, and an owner device
    // that was waiting to take over operates now.
    this._passPause = null;
    this._guestActivity = null;
    this._clearPassTake();
    this._clearOwnerIdle();
    this._emitOwnerControls();
    for (const client of [...this._wss.clients]) {
      if (client._ownerWaiting) this._admitWaitingOwner(client, { type: 'pass-guest-gone', reason });
    }
    // A guest who left (on purpose, or gone past the reconnect hold, or
    // replaced by the next guest) still holds a valid pass, and a browser
    // guest keeps its sign-in to come back while it lasts. Only an expired,
    // revoked or owner-ended pass forgets the browser.
    if (reason === 'left' || reason === 'disconnected' || reason === 'superseded') {
      if (n > 0) this.emit('log', `Broadcast pass-ended reason=${reason} clients=${n} (browser sign-ins kept)`);
      return;
    }
    // ECHOCAT Web: forget the browser sign-ins for the ended pass so a
    // reload lands on the connect page ("Your Guest Pass has ended")
    // instead of a dead SPA. With no code known at all, clear the lot —
    // the WS re-validates with the cloud anyway, so this only costs a
    // live guest one re-validation on reconnect.
    let purged = 0;
    for (const [sid, sess] of this._passGateSessions) {
      if (!endedCodes.size || endedCodes.has(sess.code)) { this._passGateSessions.delete(sid); purged++; }
    }
    if (n > 0 || purged > 0) this.emit('log', `Broadcast pass-ended reason=${reason} clients=${n} webSessions=${purged}`);
  }

  _handlePtt(state) {
    if (this._pttSafetyTimer) {
      clearTimeout(this._pttSafetyTimer);
      this._pttSafetyTimer = null;
    }

    if (state) {
      // Start safety timer
      this._pttSafetyTimer = setTimeout(() => {
        console.log('[Echo CAT] PTT safety timeout — forcing RX');
        this._pttActive = false;
        this._pttOwnerWs = null;
        this.emit('ptt', { state: false });
        this._broadcastClientsList();
        // Notify phone
        if (this._client && this._client.readyState === WebSocket.OPEN) {
          this._sendToAll({
            type: 'ptt-timeout',
            message: 'PTT safety timeout reached — auto-RX',
          });
        }
      }, this._pttSafetyTimeout * 1000);
    }

    this._pttActive = state;
    this.emit('ptt', { state });
  }

  /**
   * Politely displace the currently-connected client in favor of a
   * newly-authenticated one. Called from inside the auth-ok handler
   * (so we have the new client's hello info to send to the displaced
   * device). Sends `{type:'kicked', reason, byPlatform, byVersion,
   * byHost, byName?}` to the old client so it can show a meaningful "another
   * device took over" banner instead of mystery-error reconnecting.
   * K3SBP 2026-05-30.
   */
  _displaceCurrentClient(newWs, newReq) {
    if (!this._client || this._client.readyState !== WebSocket.OPEN) return;
    if (this._client === newWs) return;
    if (this._clients.has(this._client)) { this._displaceOne(this._client, newWs, newReq); return; }
    const payload = this._kickedPayload(newWs, newReq);
    try { this._sendToAll(payload); } catch {}
    if (this._client._heartbeat) {
      clearInterval(this._client._heartbeat);
      this._client._heartbeat = null;
    }
    try { this._client.close(); } catch {}
    this._onClientDisconnected();
  }

  _onClientDisconnected() {
    // Force CW key up if keyer was active (safety)
    if (this._cwPaddleWatchdog) { clearTimeout(this._cwPaddleWatchdog); this._cwPaddleWatchdog = null; }
    // "Repeats a held contact" belongs to THAT client. Left set, the next
    // client that does not (the native app, an older page) would get the
    // hold-aware watchdog rules without the holds that feed them.
    this._cwPaddleHoldAware = false;
    if (this._cwKeyer) {
      this._cwKeyer.stop();
    }
    // Elements already queued from this client are dropped with it.
    if (this._cwPlayout) this._cwPlayout.stop();
    // Always force key-up through the output callback — keyer.stop() only emits
    // key-up if it wasn't already idle, but the radio may still be in TX
    if (this._cwKeyerOutput) {
      this._cwKeyerOutput({ down: false, timestamp: Date.now() });
    }
    // Force RX if PTT was active
    if (this._pttActive) {
      this._pttActive = false;
      if (this._pttSafetyTimer) {
        clearTimeout(this._pttSafetyTimer);
        this._pttSafetyTimer = null;
      }
      this.emit('ptt', { state: false });
      console.log('[Echo CAT] Client disconnected while TX — forcing RX');
    }
    this._client = null;
    this._clients.clear();
    this._pttOwnerWs = null;
    this.emit('client-disconnected');
    console.log('[Echo CAT] Client disconnected');
  }

  // Force PTT release from external source (e.g. CAT disconnected during TX)
  forcePttRelease(message = 'Radio connection lost — PTT released') {
    if (this._pttSafetyTimer) {
      clearTimeout(this._pttSafetyTimer);
      this._pttSafetyTimer = null;
    }
    this._pttActive = false;
    this._pttOwnerWs = null;
    this._broadcastClientsList();
    // Notify phone to update its PTT UI state
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({
        type: 'ptt-force-rx',
        message,
      });
    }
  }

  // --- Broadcasting ---

  /** Push the active rig's presets + family map to every client (S2C
   *  rig-presets {presets, byMode, rigId, caps}); hydrated at connect. */
  sendRigPresets(payload) {
    const p = payload || {};
    this._lastRigPresets = {
      type: 'rig-presets',
      presets: Array.isArray(p.presets) ? p.presets : [],
      byMode: (p.byMode && typeof p.byMode === 'object') ? p.byMode : {},
      rigId: p.rigId || null,
      caps: p.caps || {},
      details: p.details || {}, // id → { text, skipped }: one wording on every surface
    };
    this._sendToAll(this._lastRigPresets);
  }

  /** S2C worked-overlay: the shack's map-tint switches, scope, dial band/mode
   *  and the status of every state and DXCC entity under that scope
   *  (lib/worked-overlay.js); hydrated at connect, pushed on every change. */
  sendWorkedOverlay(payload) {
    const p = payload || {};
    this._lastWorkedOverlay = {
      type: 'worked-overlay',
      show: { states: !!(p.show && p.show.states), countries: !!(p.show && p.show.countries) },
      scope: p.scope || 'band-mode',
      band: p.band || '',
      mode: p.mode || '',
      confirmedOnly: !!p.confirmedOnly,
      states: (p.states && typeof p.states === 'object') ? p.states : {},
      countries: (p.countries && typeof p.countries === 'object') ? p.countries : {},
      counts: (p.counts && typeof p.counts === 'object') ? p.counts : {},
    };
    this._sendToAll(this._lastWorkedOverlay);
  }

  /** The polygons GET /geo/worked-overlay.json serves (main hands in a getter). */
  setWorkedOverlayGeo(getter) { this._workedOverlayGeo = typeof getter === 'function' ? getter : null; }

  // ── Winlink (owner devices only; a Guest Pass never sees the mailbox) ──
  _sendToOwners(obj) {
    for (const c of this._openClients()) if (!c._passSession) this._sendTo(c, obj);
  }

  /** S2C winlink-state — the one payload every surface renders. */
  broadcastWinlinkState(payload) {
    this._winlinkState = { type: 'winlink-state', ...(payload || {}) };
    this._sendToOwners(this._winlinkState);
  }

  /** S2C winlink-mailbox {box, messages} — cached per folder for hydration. */
  broadcastWinlinkMailbox(m) {
    if (!m || !m.box) return;
    if (!this._winlinkMailboxes) this._winlinkMailboxes = {};
    this._winlinkMailboxes[m.box] = { type: 'winlink-mailbox', box: m.box, messages: Array.isArray(m.messages) ? m.messages : [], total: Number.isInteger(m.total) ? m.total : undefined };
    if (m.box === 'deleted') { for (const c of this._openClients()) if (this._knowsDeletedFolder(c)) this._sendTo(c, this._winlinkMailboxes[m.box]); return; }
    this._sendToOwners(this._winlinkMailboxes[m.box]);
  }

  // The Deleted folder (#475) is pushed only to a device whose hello lists
  // 'mail-folders-v2': an older phone knows four folders and is never sent a
  // fifth. Any device that asks for it (winlink-list {box:'deleted'}) gets it.
  _knowsDeletedFolder(c) {
    return !!c && !c._passSession && Array.isArray(c._clientCapabilities) && c._clientCapabilities.includes('mail-folders-v2');
  }

  /** S2C winlink-session {session} — progress, PTT, prompt, countdown. */
  broadcastWinlinkSession(session) {
    this._winlinkSession = { type: 'winlink-session', session: session || {} };
    this._sendToOwners(this._winlinkSession);
  }

  winlinkWatcherCount() {
    let n = 0;
    for (const c of this._clients) if (c._winlinkWatch && c.readyState === WebSocket.OPEN && c._authenticated && !c._passSession) n++;
    return n;
  }

  /** S2C winlink-spectrum — to the devices that asked; dropped when their socket is behind. */
  broadcastWinlinkSpectrum(frame) {
    if (!frame) return;
    const msg = { type: 'winlink-spectrum', ...frame };
    for (const c of this._clients) {
      if (!c._winlinkWatch || c.readyState !== WebSocket.OPEN || !c._authenticated || c._passSession) continue;
      try { if (c.bufferedAmount > 8192) continue; } catch {}
      this._sendTo(c, msg);
    }
  }

  _sendWinlinkHydration(ws) {
    if (!ws || ws._passSession || !this._winlinkState) return;
    this._sendTo(ws, this._winlinkState);
    for (const m of Object.values(this._winlinkMailboxes || {})) if (m.box !== 'deleted' || this._knowsDeletedFolder(ws)) this._sendTo(ws, m);
    if (this._winlinkSession) this._sendTo(ws, this._winlinkSession);
  }

  /** Push the current VFO profile list to the connected phone. */
  sendVfoProfiles(profiles) {
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'vfo-profiles', profiles: Array.isArray(profiles) ? profiles : [] });
    }
  }

  // `spots` is the full list; `ownerFilter(spots)` gives it with the
  // operator's own hide choices applied (#1291, lib/spot-hide-rules.js). The
  // operator's own devices get that list; a Guest Pass device gets the full
  // list, since the owner's worked parks and choices are not the guest's.
  broadcastSpots(spots, ownerFilter) {
    this._lastSpots = spots;
    let own = null;
    if (typeof ownerFilter === 'function') { try { own = ownerFilter(spots); } catch { own = null; } }
    this._lastOwnerSpots = Array.isArray(own) ? own : null;
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      const list = this._openClients();
      if (!list.length) { this._sendTo(this._client, { type: 'spots', data: this._spotsFor(this._client) }); return; }
      for (const c of list) this._sendTo(c, { type: 'spots', data: this._spotsFor(c) });
    }
  }

  /** The spot list for one device: the owner's view, or the full list for a guest (#1291). */
  _spotsFor(ws) {
    if (ws && ws._passSession) return this._lastSpots;
    return this._lastOwnerSpots || this._lastSpots;
  }

  /**
   * Other-VFO frequency while split is on (0 = split off / hide). Cached so
   * a client that connects MID-SPLIT sees VFO B immediately instead of
   * waiting for the next change (LZ3AW item 5 — the message was pushed for
   * months but never cached, and the web client never rendered it).
   */
  /** Solar/space-weather blob - cached so a connecting client gets pills
   *  immediately instead of waiting up to an hour for the next fetch. */
  sendSolarData(payload) {
    this._solarData = payload || null;
    if (this._solarData) this.sendToClient({ type: 'solar-data', ...this._solarData });
  }

  /** SHA-256 of the cert's SubjectPublicKeyInfo DER, lower-hex — the SPKI
   *  pin (cert-pin-spki-migration Phase 2a). Stable across cert reissues
   *  now that the keypair persists; changes only on a genuine key reset. */
  certSpkiPin() {
    try {
      if (!this._tlsCertPem) return '';
      const x509 = new (require('crypto').X509Certificate)(this._tlsCertPem);
      const spki = x509.publicKey.export({ type: 'spki', format: 'der' });
      return require('crypto').createHash('sha256').update(spki).digest('hex');
    } catch { return ''; }
  }

  sendFreqOther(hz) {
    this._freqOther = Number(hz) || 0;
    this.sendToClient({ type: 'freq-other', value: this._freqOther });
  }

  /** The callsign being worked (CW-macro {call}); cached so a connect hydrates it. */
  sendTypedCall(call) {
    this._typedCall = String(call || '');
    this.sendToClient({ type: 'typed-call', call: this._typedCall });
  }

  /** The tune itself (case 'tune'), also run late for a held tune (#146). */
  _handleTune(ws, msg, now) {
    // Coerce freqKhz to a number at the protocol boundary. The iOS
    // app sends it as a JSON string, and downstream consumers expect
    // a Number — kiwiSdr.tune() calls freqKhz.toFixed(3) and crashed
    // the main process with "freqKhz.toFixed is not a function"
    // (K3SBP 2026-05-14). Reject malformed values outright rather
    // than passing NaN down the chain.
    const freqKhz = Number(msg.freqKhz);
    if (!isFinite(freqKhz) || freqKhz <= 0) return;
    // VFO lock
    if (this._vfoLocked) {
      this._sendTo(ws, { type: 'tune-blocked', reason: 'VFO Locked — Unlock VFO to change frequency' });
      return;
    }
    // Suppress freq snap-back: arm match-based suppression so subsequent
    // status broadcasts echo the client's tune target back until the rig
    // confirms it (or the safety timeout expires).
    this._postTuneFreqTarget = Math.round(freqKhz * 1000);
    this._postTuneFreqDeadline = now + 3000;
    this.emit('tune', {
      freqKhz,
      mode: msg.mode, sstv: msg.sstv === true, // sstv: the SSTV view's own pick
      bearing: msg.bearing,
      // A Channels tap names its channel (#308): one with a memory number is recalled.
      channelId: typeof msg.channelId === 'string' ? msg.channelId.slice(0, 64) : undefined,
      // A band button or typed frequency (#445): in voice SSB the shack
      // picks the band's sideband (lib/ssb-sideband.js). Dial and scope
      // tunes leave it unset and keep the mode.
      pickSideband: msg.pickSideband === true,
    });
    // Echo the target back to the client immediately instead of waiting for
    // the next CAT poll (500ms rigctld / 1000ms serial). Display-only clients
    // (the native mobile app) otherwise only see the frequency move once per
    // poll — reading as "the readout only updates when I stop spinning"
    // (N3VD/W7RTA). The web client already updates its own readout locally in
    // dpTune, which is why it looked fast. This empty push reuses the existing
    // _postTuneFreqTarget substitution in broadcastRadioStatus: _radioStatus.freq
    // still holds the old polled value, so the target is injected AND the pin
    // stays armed until the rig confirms (≤25 Hz) or the 3s deadline.
    this.broadcastRadioStatus({});
  }

  sendToClient(msg) {
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll(msg);
    }
  }

  /** Only the Guest Pass sessions (a refused key-down is the guest's news, not the owner's). */
  sendToPassSessions(msg) {
    for (const c of this._clients) {
      if (c._passSession && c.readyState === WebSocket.OPEN) this._sendTo(c, msg);
    }
  }

  /** One device only: the one that last operated (forwarded QSOs, log errors).
   *  With several devices connected, a forwarded QSO sent to all of them was
   *  logged by each — the same contact twice in one Cloud account. */
  sendToActor(msg) {
    const ws = (this._actorWs && this._actorWs.readyState === WebSocket.OPEN) ? this._actorWs : this._client;
    if (ws && ws.readyState === WebSocket.OPEN) this._sendTo(ws, msg);
  }

  /** Send to the device whose request is being handled (call synchronously from its handler). */
  sendToAsker(msg) {
    const ws = this._replyWs();
    if (ws && ws.readyState === WebSocket.OPEN) this._sendTo(ws, msg);
  }

  /** The reply to a request goes to the device that asked. */
  _replyWs() {
    const ws = this._requestWs;
    return (ws && ws.readyState === WebSocket.OPEN && this._clients.has(ws)) ? ws : this._client;
  }

  setMultiClient(on) {
    this._multiClient = !!on;
    this.emit('log', 'ECHOCAT: more than one device at a time is ' + (this._multiClient ? 'ON' : 'off'));
  }

  /** Every authenticated, open client. */
  _openClients() {
    const out = [];
    for (const c of this._clients) if (c.readyState === WebSocket.OPEN && c._authenticated) out.push(c);
    if (this._client && this._client.readyState === WebSocket.OPEN && this._client._authenticated && !out.includes(this._client)) out.push(this._client);
    return out;
  }

  _hasCap(ws, cap) {
    return !!ws && Array.isArray(ws._clientCapabilities) && ws._clientCapabilities.includes(cap);
  }

  // ── APRS phase 6 (lib/aprs-echocat.js): only to clients whose hello listed 'aprs' ──
  /** S2C aprs-state to every 'aprs' client, with what that device may do. */
  broadcastAprsState(state) {
    const { areaBy, ...rest } = state || {};
    this._aprsState = { type: 'aprs-state', ...rest };
    this._aprsAreaBy = areaBy && typeof areaBy === 'object' ? areaBy : {}; // Map view: each device's own area
    for (const c of this._openClients()) this._sendAprsStateTo(c);
  }
  _sendAprsStateTo(ws) {
    if (!this._aprsState || !this._hasCap(ws, 'aprs')) return;
    // A Guest Pass never beacons or changes the iGate: both act under the owner's callsign.
    const owner = !ws._passSession;
    const rf = this._aprsState.beacon && this._aprsState.beacon.rf;
    // mayBeaconRf: an owner device, and one press may send now (2026-11-21).
    // feed.area (Map view, 2026-11-22): this device's own area {n, s, e, w, capped}, or null.
    const area = (this._aprsAreaBy || {})[this._scopeClientId(ws)] || null;
    const feed = { ...(this._aprsState.feed || {}), area };
    this._sendTo(ws, { ...this._aprsState, feed, mayBeacon: owner, mayIgate: owner, mayBeaconRf: owner && !!(rf && rf.ready) });
  }
  /** S2C aprs-stations: to one device by id (its snapshot), or null = every subscribed 'aprs' device. */
  /** One APRS message to one device (an aprs-beacon-rf refusal), subscribed or not. */
  sendAprsTo(clientId, msg) {
    let n = 0;
    for (const c of this._openClients()) {
      if (!this._hasCap(c, 'aprs') || this._scopeClientId(c) !== clientId) continue;
      this._sendTo(c, msg);
      n++;
    }
    return n;
  }
  sendAprsStations(clientId, msg) {
    let n = 0;
    for (const c of this._openClients()) {
      if (!this._hasCap(c, 'aprs') || !c._aprsSubscribed) continue;
      if (clientId != null && this._scopeClientId(c) !== clientId) continue;
      this._sendTo(c, msg);
      n++;
    }
    return n;
  }

  _sendToAll(obj) {
    const list = this._openClients();
    if (!list.length) { if (this._client) this._sendTo(this._client, obj); return; }
    for (const c of list) this._sendTo(c, obj);
  }

  /** Another live device that is transmitting right now (PTT held, or CW
   *  keyed within the last 2 s), or null. */
  _otherTransmitter(ws) {
    const live = (c) => c && c !== ws && c.readyState === WebSocket.OPEN && this._clients.has(c);
    if (this._pttActive && live(this._pttOwnerWs)) return this._pttOwnerWs;
    if (live(this._cwOwnerWs) && (this._cwKeyDown || Date.now() - this._cwLastKeyAt < 2000)) return this._cwOwnerWs;
    return null;
  }

  /** FT8 changed hands with the shack's own window: tell the device that ran it. */
  sendToJtcatOwner(msg) {
    const ws = (this._jtcatWs && this._jtcatWs.readyState === WebSocket.OPEN) ? this._jtcatWs
      : ((this._actorWs && this._actorWs.readyState === WebSocket.OPEN) ? this._actorWs : null);
    if (ws) this._sendTo(ws, msg);
  }

  /** For auth-ok: which OTHER owner device the audio bridge streams to, so a
   *  client can skip its automatic audio start rather than take the audio
   *  from it (the app starts audio on auth-ok, before clients-list arrives).
   *  null when nobody holds it, when it is this same device reconnecting, or
   *  when the holder is a Guest Pass. Missing (older desktop) = old behaviour. */
  _audioHeldByFor(ws) {
    const h = this._audioWs;
    if (!h || h === ws || h.readyState !== WebSocket.OPEN || h._passSession) return null;
    if (ws && ws._pairedDevice && h._pairedDevice && ws._pairedDevice.id === h._pairedDevice.id) return null;
    return this._clientLabel(h);
  }

  _clientLabel(ws) {
    if (!ws) return { id: '', name: 'Another device', platform: '' };
    const platform = ws._clientPlatform || '';
    const name = (ws._pairedDevice && ws._pairedDevice.name) || RemoteServer._platformName(platform);
    return { id: ws._clientId || '', name, platform };
  }

  static _platformName(platform) {
    const p = String(platform || '').toLowerCase();
    if (p.startsWith('desktop')) return 'A POTACAT desktop';
    if (p === 'ios') return 'An iPhone or iPad';
    if (p === 'android') return 'An Android device';
    if (p === 'web') return 'A web browser';
    return 'Another device';
  }

  /** The id main counts a band-scope watcher by (#358): the connection's
   *  client id, made here for a socket that has none yet. */
  _scopeClientId(ws) {
    if (!ws) return '';
    if (!ws._scopeClientId) ws._scopeClientId = ws._clientId || ('s' + (++this._clientSeq));
    return ws._scopeClientId;
  }

  /** Let a new client in. Exclusive (displace the rest) unless multi-client
   *  is on and neither side is a Guest Pass; the same device reconnecting
   *  always replaces its own stale socket. */
  _admitClient(ws, req) {
    const wasAdmitting = this._admitting;
    this._admitting = ws;
    try { this._admitClientInner(ws, req); } finally { this._admitting = wasAdmitting || null; }
  }
  _admitClientInner(ws, req) {
    ws._clientId = ws._clientId || ('c' + (++this._clientSeq));
    ws._connectedAtMs = ws._connectedAtMs || Date.now();
    const shared = this._multiClient && !ws._passSession;
    for (const c of [...this._clients]) {
      if (c === ws) continue;
      if (c.readyState !== WebSocket.OPEN) { this._clients.delete(c); continue; }
      const sameDevice = !!(c._pairedDevice && ws._pairedDevice && c._pairedDevice.id === ws._pairedDevice.id);
      if (ws._passSession && !c._passSession) this._ownerWaitBehindGuest(c);
      else if (!shared || c._passSession || sameDevice) this._displaceOne(c, ws, req);
    }
    // A client admitted before this list existed (the primary).
    if (this._client && this._client !== ws && !this._clients.has(this._client) && this._client.readyState === WebSocket.OPEN) {
      if (ws._passSession && !this._client._passSession) this._ownerWaitBehindGuest(this._client);
      else if (!shared || this._client._passSession) this._displaceOne(this._client, ws, req);
      else this._clients.add(this._client);
    }
    this._clients.add(ws);
    this._client = ws;
    this._releasePttHeldByOwnStaleSocket(ws);
    this._broadcastClientsList();
  }

  /** How a connection identifies itself for #941: its hello id, how it
   *  authenticated (the owner, or one Guest Pass), and its paired device. */
  _pttIdentity(ws) {
    const pass = ws._passSession;
    return {
      id: ws._pttClientId || '',
      scope: pass ? 'pass:' + String(pass.code || '') : 'owner',
      deviceId: (ws._pairedDevice && ws._pairedDevice.id) || '',
    };
  }

  /** #941: the same client came back on a new connection while its old one
   *  (dead, but not yet dropped by the heartbeat) still holds PTT. Unkey now
   *  and close the old socket. Never keys; a different id or none does nothing. */
  _releasePttHeldByOwnStaleSocket(ws) {
    if (!ws || !ws._authenticated || !(ws === this._client || this._clients.has(ws))) return false;
    const holder = this._pttOwnerWs;
    if (!holder || holder === ws) return false;
    if (!PttClientId.releasesStaleHolder({ pttActive: !!this._pttActive, holder: this._pttIdentity(holder), newcomer: this._pttIdentity(ws) })) return false;
    this._pttOwnerWs = null;
    this._pttActive = false;
    if (this._pttSafetyTimer) { clearTimeout(this._pttSafetyTimer); this._pttSafetyTimer = null; }
    this.emit('ptt', { state: false });
    this.emit('log', 'PTT released: the same client reconnected');
    if (holder._heartbeat) { clearInterval(holder._heartbeat); holder._heartbeat = null; }
    holder._displaced = true;
    try { holder.terminate(); } catch {}
    if (holder === this._client || this._clients.has(holder)) this._onClientGone(holder);
    return true;
  }

  /** The `kicked` message naming who took the rig (lib/kicked-by.js). */
  _kickedPayload(newWs, newReq) {
    const reqHost = newReq && newReq.socket
      ? KickedBy.peerHost(newReq.headers, newReq.socket.remoteAddress) : '';
    return KickedBy.kickedPayload({
      platform: newWs._clientPlatform,
      version: newWs._clientVersion,
      host: newWs._peerHost || reqHost,
      guestCall: newWs._passSession ? this._passOnAirCall(newWs) : '',
      pairedName: newWs._pairedDevice && newWs._pairedDevice.name,
      thisComputer: !!newWs._fromThisComputer,
    });
  }

  _displaceOne(old, newWs, newReq) {
    try {
      this._sendTo(old, this._kickedPayload(newWs, newReq));
    } catch {}
    if (old._heartbeat) { clearInterval(old._heartbeat); old._heartbeat = null; }
    old._displaced = true;
    try { old.close(); } catch {}
    this._onClientGone(old);
  }

  /** A client left (closed or displaced). The last one out runs the full
   *  disconnect (PTT forced off, CW stopped, main told); with others still
   *  connected, only what THIS one held is released. */
  _onClientGone(ws) {
    const watchedWinlink = !!ws._winlinkWatch;
    this._clients.delete(ws);
    if (watchedWinlink) { ws._winlinkWatch = false; this.emit('winlink-watch', { count: this.winlinkWatcherCount() }); }
    // Its Mail tab closes with it: main stops counting it as an open mail view.
    if (ws._winlinkMailView) { ws._winlinkMailView = false; this.emit('winlink-mail-view', { open: false, gone: true, clientId: this._scopeClientId(ws) }); }
    // Its band scope view goes with it, goodbye said or not (#358): main
    // counts the devices still watching and stops the scope after the last.
    if (ws._scopeWatching || ws._scopeClientId) {
      ws._scopeWatching = false;
      this.emit('scope-client-gone', { clientId: this._scopeClientId(ws) });
    }
    // Its APRS view goes with it (phase 6): main stops the feed after the last
    // device, and listening this device turned on.
    if (ws._aprsSubscribed) {
      ws._aprsSubscribed = false;
      this.emit('aprs-client-gone', { clientId: this._scopeClientId(ws) });
    }
    if (this._actorWs === ws) this._actorWs = null;
    if (this._requestWs === ws) this._requestWs = null;
    if (this._audioWs === ws) this._audioWs = null;
    this._lastActionNote.delete(ws);
    const others = [...this._clients].filter(c => c.readyState === WebSocket.OPEN && c._authenticated);
    if (!others.length) {
      this._pttOwnerWs = null;
      this._cwOwnerWs = null;
      this._onClientDisconnected();
      return;
    }
    if (this._pttOwnerWs === ws) {
      this._pttOwnerWs = null;
      if (this._pttActive) {
        this._pttActive = false;
        if (this._pttSafetyTimer) { clearTimeout(this._pttSafetyTimer); this._pttSafetyTimer = null; }
        this.emit('ptt', { state: false });
        console.log('[Echo CAT] The transmitting device disconnected — forcing RX');
      }
    }
    if (this._cwOwnerWs === ws) {
      this._cwOwnerWs = null;
      if (this._cwPaddleWatchdog) { clearTimeout(this._cwPaddleWatchdog); this._cwPaddleWatchdog = null; }
      if (this._cwKeyer) this._cwKeyer.stop();
      if (this._cwPlayout) this._cwPlayout.stop();
      if (this._cwKeyerOutput) this._cwKeyerOutput({ down: false, timestamp: Date.now() });
    }
    if (this._client === ws) this._client = others[others.length - 1];
    this._broadcastClientsList();
  }

  /** Presence: who is connected, who holds PTT. Each device is told which row is itself. */
  _broadcastClientsList() {
    const list = this._openClients();
    if (!list.length) return;
    const rows = list.map(c => ({
      ...this._clientLabel(c),
      version: c._clientVersion || '',
      since: c._connectedAtMs || null,
      keyed: !!(this._pttActive && this._pttOwnerWs === c),
      // The device the audio bridge is streaming to (one peer): a client can
      // skip its own auto-start while another of the owner's devices listens.
      audio: this._audioWs === c,
      guest: !!c._passSession,
      // A guest row's pass code and on-air call, for owner devices only
      // (lib/clients-list.js): a guest never sees them.
      ownerOnly: c._passSession ? ClientsList.guestRowExtras(c._passSession, this._passOnAirCall(c)) : undefined,
    }));
    for (const c of list) {
      this._sendTo(c, { type: 'clients-list', clients: ClientsList.rowsFor(rows, { id: c._clientId, guest: !!c._passSession }), multi: this._multiClient });
    }
  }

  /** Attribution: with more than one device connected, tell the others what
   *  this one just did (a knob turn is throttled to one note a second). */
  _noteClientAction(ws, msg) {
    if (!this._multiClient) return;
    const others = this._openClients().filter(c => c !== ws);
    if (!others.length) return;
    if (!NOTED_ACTIONS.has(msg.type)) return;
    const now = Date.now();
    if (now - (this._lastActionNote.get(ws) || 0) < 1000) return;
    this._lastActionNote.set(ws, now);
    const note = { type: 'client-action', by: this._clientLabel(ws), action: msg.type };
    if (msg.type === 'tune') note.freqKhz = String(msg.freqKhz || '');
    if (msg.mode) note.mode = String(msg.mode);
    if (msg.type === 'switch-rig') note.rigId = String(msg.rigId || '');
    for (const c of others) this._sendTo(c, note);
  }

  /** The owner's claimed SSTV style packs. Not sent to a Guest Pass client. */
  sendSstvPackClaims(payload) {
    if (!payload || !this._client || this._client._passSession) return;
    this.sendToClient({
      type: 'sstv-pack-claims',
      claimed: Array.isArray(payload.claimed) ? payload.claimed : [],
      active: payload.active || '',
      lookShuffle: Number.isFinite(payload.lookShuffle) ? payload.lookShuffle : 0,
    });
  }

  /**
   * Architecture B (v1.9): expose the active client's context so
   * main.js's saveQsoRecord can decide whether to forward an
   * auto-logged QSO (qso-attributed) or surface log-error per the
   * hard rule. Returns null when no authenticated client is
   * connected; otherwise an object with platform + capability + pass
   * session context.
   *
   * The platform string is what the client put in its hello (e.g.
   * 'ios', 'android', 'desktop-darwin', 'desktop-win32'). The
   * capabilities list comes from the same hello. _passSession is
   * set on a successful Guest Pass auth.
   */
  activeClientContext() {
    // The device that last OPERATED: forwarded QSOs, log errors and the Log-as
    // check belong to it, never to whichever device connected last.
    const c = (this._actorWs && this._actorWs.readyState === WebSocket.OPEN && this._actorWs._authenticated) ? this._actorWs : this._client;
    if (!c || c.readyState !== WebSocket.OPEN || !c._authenticated) return null;
    return {
      platform: c._clientPlatform || '',
      version: c._clientVersion || '',
      capabilities: c._clientCapabilities ? c._clientCapabilities.slice() : [],
      passSession: c._passSession || null,
      // Bug-report inputs. remoteAddress is masked to /24 by the snapshot
      // assembler, not here — other callers want the real address.
      remoteAddress: c._remoteAddress || null,
      connectedAtMs: c._connectedAtMs || null,
    };
  }

  /** Record an authenticated client's disconnect for the bug report's
   *  reconnect counter, and prune anything older than an hour. */
  _noteClientDisconnect() {
    const now = Date.now();
    this._recentClientDisconnects.push(now);
    const cutoff = now - 3600000;
    while (this._recentClientDisconnects.length && this._recentClientDisconnects[0] < cutoff) {
      this._recentClientDisconnects.shift();
    }
  }

  /** Authenticated client drops in the last hour. The desktop half of the bug
   *  report hard-coded 0 here, so it contradicted its own log — KQ4DX's report
   *  claimed "Reconnects last hour: 0" above three logged 1006 closes, which
   *  makes the reader distrust every other number on the page. */
  reconnectsLastHour() {
    const cutoff = Date.now() - 3600000;
    return this._recentClientDisconnects.filter((t) => t >= cutoff).length;
  }

  /**
   * Architecture B (v1.9): the host couldn't deliver a forwarded
   * QSO to the client (no capability, sendToClient threw, WS
   * dropped). Surface the loss to the operator via a log-error
   * envelope so the client can render the verbose modal — the user
   * is expected to write the QSO down by hand. Casey's hard rule
   * (2026-06-05): never fall back to writing the guest's QSO into
   * the host's own ADIF. See brief-b-additions.md §3 for the
   * client-side modal spec.
   *
   * Returns true if the envelope was queued for send, false if no
   * client is connected (in which case the QSO is fully lost — the
   * operator never sees the modal and only the server log records
   * the drop).
   */
  sendLogError(qso, opts) {
    opts = opts || {};
    if (!this._client || this._client.readyState !== WebSocket.OPEN) {
      console.error('[architecture-b] cannot deliver log-error: client gone',
        { callsign: qso && qso.callsign, reason: opts.reason });
      return false;
    }
    try {
      this.sendToActor({
        type: 'log-error',
        qso: qso || {},
        reason: opts.reason || 'unknown',
        message: opts.message || '',
      });
      return true;
    } catch (err) {
      console.error('[architecture-b] sendLogError threw:', err);
      return false;
    }
  }

  broadcastRadioStatus(status) {
    this._radioStatus = { ...this._radioStatus, ...status };
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      const out = { type: 'status', ...this._radioStatus };
      // Match-based freq suppression: while armed, replace freq with the
      // client's target until the rig's polled freq confirms (≤25 Hz off)
      // or the safety deadline expires. The rest of the snapshot (mode,
      // smeter, swr, etc.) still flows live regardless.
      if (this._postTuneFreqTarget > 0) {
        const now = Date.now();
        const polled = this._radioStatus.freq;
        if (polled > 0 && Math.abs(polled - this._postTuneFreqTarget) <= 25) {
          // Rig caught up — release; pass the (matching) polled value through.
          this._postTuneFreqTarget = 0;
          this._postTuneFreqDeadline = 0;
        } else if (now >= this._postTuneFreqDeadline) {
          // Hard timeout — let reality through.
          this._postTuneFreqTarget = 0;
          this._postTuneFreqDeadline = 0;
        } else {
          out.freq = this._postTuneFreqTarget;
        }
      }
      this._sendToAll(out);
    }
  }

  sendSourcesToClient(sources) {
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'sources', data: sources });
    }
  }

  /** The desktop's hidden-spots list (lib/spot-hides.js shape, null = forever).
   *  Kept for hydrate; pushed to the connected client on every change. */
  sendSpotHides(hides, skips) {
    this._spotHides = hides || {};
    this._spotSkips = Array.isArray(skips) ? skips : [];
    if (this._client && this._client.readyState === WebSocket.OPEN) this._echoSpotHides(this._client);
  }

  _echoSpotHides(ws) {
    if (this._spotHides) this._sendTo(ws, { type: 'spot-hides', hides: this._spotHides, skips: this._spotSkips || [] });
  }

  /** The operators set up on this machine ({active, profiles}) — the client's
   *  "Log as" chooser (KD9WI 2026-10-16). Kept for hydrate; pushed on change. */
  sendOperators(payload) {
    this._operators = payload && Array.isArray(payload.profiles) ? { active: String(payload.active || ''), profiles: payload.profiles.slice() } : null;
    if (this._client && this._client.readyState === WebSocket.OPEN) this._echoOperators(this._client);
  }

  _echoOperators(ws) {
    if (!this._operators || ws._passSession) return; // a guest logs to the guest's own book, never for the owner's other operators
    this._sendTo(ws, { type: 'operators', active: this._operators.active, profiles: this._operators.profiles });
  }

  sendFiltersToClient(filters) {
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'echo-filters', data: filters });
    }
  }

  sendRigsToClient(rigs, activeRigId) {
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'rigs', data: rigs, activeRigId });
    }
  }

  sendLogResult(result) {
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'log-ok', ...result });
    }
  }

  // --- #146: "move the radio for this activation?" ---
  _openTuneAsk(ws, want) {
    const now = Date.now();
    for (const [k, p] of this._tuneAsks) {
      // A socket that closed keeps its question only when its device can come back for it.
      if (now - p.createdAt > ActivationTuneAsk.ASK_TTL_MS || (p.ws.readyState !== WebSocket.OPEN && !p.askerKey)) this._tuneAsks.delete(k);
    }
    const id = 'tq' + now.toString(36) + '-' + (++this._tuneAskSeq);
    this._tuneAsks.set(id, { ws, askerKey: this._tuneAskerKey(ws), want, rigIds: [], createdAt: now, sent: false, ask: null });
    return id;
  }

  /** The paired device's identity ('' for a shared-token, LAN-cookie or Guest Pass session). */
  _tuneAskerKey(ws) {
    if (!ws || ws._passSession || !ws._pairedDevice) return '';
    return ActivationTuneAsk.askerKey(ws._pairedDevice.id);
  }

  /** The asking device is back on a new socket: send its open question again
   *  (same id, the time that is left). Called after hydrate and after hello,
   *  since a LAN connection authenticates before its hello is read. */
  _resendTuneAsks(ws) {
    if (!ws || !ws._authenticated || ws._ownerWaiting || ws.readyState !== WebSocket.OPEN) return;
    if (!Array.isArray(ws._clientCapabilities) || !ws._clientCapabilities.includes(ActivationTuneAsk.CAP)) return;
    const key = this._tuneAskerKey(ws);
    if (!key) return;
    const now = Date.now();
    for (const [id, p] of this._tuneAsks) {
      if (p.askerKey !== key || p.sentWs === ws) continue;
      const msg = ActivationTuneAsk.resendAsk(p, id, now);
      if (!msg) { if (p.ask) this._tuneAsks.delete(id); continue; }
      p.ws = ws;
      p.sentWs = ws;
      this._sendTo(ws, msg);
      this.emit('log', `Activation: re-sent the open "move the radio?" question to the reconnected device (${Math.round(msg.expiresInMs / 1000)} s left)`);
    }
  }

  /** Send the question (from lib/activation-tune-ask.js decide().ask) to the device that started the activation. */
  sendActivationTuneAsk(id, ask) {
    const p = this._tuneAsks.get(id);
    if (!p || (p.ws.readyState !== WebSocket.OPEN && !p.askerKey)) { this._tuneAsks.delete(id); return false; }
    p.rigIds = (ask.rigs || []).map(r => String(r.id));
    if (ask.activeRigId && !p.rigIds.includes(ask.activeRigId)) p.rigIds.push(ask.activeRigId);
    p.sent = true;
    p.ask = { ...ask };
    // A device that dropped in between gets it when it reconnects (_resendTuneAsks).
    if (p.ws.readyState === WebSocket.OPEN) { p.sentWs = p.ws; this._sendTo(p.ws, { type: 'activation-tune-ask', id, ...ask }); }
    return true;
  }

  /** No question: tell that device in words (tune-blocked, which every app shows) and close it. */
  sendActivationTuneNotice(id, text) {
    const p = this._tuneAsks.get(id);
    this._tuneAsks.delete(id);
    if (p && p.ws.readyState === WebSocket.OPEN && text) this._sendTo(p.ws, { type: 'tune-blocked', reason: text });
  }

  dropActivationTuneAsk(id) { this._tuneAsks.delete(id); }

  broadcastActivatorState(state) {
    this._activatorState = state;
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      // Per client, skipped when the connect burst already carried this very state.
      const key = this._keyOf(state);
      for (const c of this._clients) if (c.readyState === WebSocket.OPEN) this._sendIfNew(c, 'activator-state', { type: 'activator-state', ...state }, key);
    }
  }

  setColorblindMode(enabled) {
    this._colorblindMode = !!enabled;
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'colorblind-mode', enabled: this._colorblindMode });
    }
  }

  setVfoLocked(locked) {
    this._vfoLocked = !!locked;
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'vfo-lock-state', locked: this._vfoLocked });
    }
  }

  /** A cheap identity for a connect-time payload: count plus serialized length (a logged QSO or park changes both). */
  _keyOf(v) {
    try { const s = JSON.stringify(v); return (Array.isArray(v) ? v.length : 1) + ':' + s.length; } catch { return String(Date.now()); }
  }

  sendWorkedParks(refs) {
    this._workedParks = refs;
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      const key = this._keyOf(refs);
      for (const c of this._clients) if (c.readyState === WebSocket.OPEN) this._sendIfNew(c, 'worked-parks', { type: 'worked-parks', refs }, key);
    }
  }

  /**
   * The worked history changed (or main re-sends it on connect).
   * opts.fullLogChange: the whole log was re-read (import, edit, delete,
   * reload) rather than one QSO appended.
   *
   * A client whose hello lists 'worked-incremental' (#731) builds its worked
   * map from the full list once per connection and merges each new QSO from
   * worked-today / qso-added, so it gets the full list again only after a
   * full-log change, never after each logged QSO (on a weak cell link that
   * was the whole history after every contact). A client without the flag
   * keeps the older rule: a full resend after every logged QSO, nothing on a
   * full-log change.
   */
  sendWorkedQsos(entries, opts) {
    const fullLogChange = !!(opts && opts.fullLogChange);
    const ws = this._client;
    const open = !!(ws && ws.readyState === WebSocket.OPEN);
    const incremental = open && Array.isArray(ws._clientCapabilities)
      && ws._clientCapabilities.includes('worked-incremental');
    this._workedQsos = entries;
    this._workedQsosCache = null; // entries reference changed → re-serialize
    // The same list again (main re-sends it on every connect, right after
    // the connect burst carried it) is not a live update: the per-WS dedupe
    // is reset only when the list CHANGED (a logged QSO changes its key).
    const key = this._keyOf(entries);
    const changed = key !== this._workedQsosKey;
    this._workedQsosKey = key;
    if (open && !fullLogChange) {
      // A live update (a just-logged QSO) re-sends the list; a
      // worked-incremental client merges it from worked-today instead.
      if (!incremental) {
        if (changed) this._client._workedQsosSent = false;
      }
      this._sendWorkedQsosCapped(ws);
    }
    if (fullLogChange) {
      this._workedTodayCache = null;
      if (!incremental) return; // an older client: nothing new, as before
      ws._workedQsosSent = false;
      this._sendWorkedQsosCapped(ws);
      this._sendWorkedToday(ws);
      return;
    }
    // Always also push a today-only summary. This one is bounded
    // (typically <500 QSOs/day → a few KB) so it never gets capped,
    // unlike the full worked-qsos payload which is skipped for active
    // loggers above 256 KB. This is what powers the "✓ worked today"
    // dim in ECHOCAT web + iOS spot rows when the full history can't
    // be delivered.
    this._workedTodayCache = null;
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendWorkedToday(this._client);
    }
  }

  _buildWorkedTodaySummary() {
    const today = utcYyyymmdd(Date.now());
    // Keyed by UTC day: a list built yesterday is not today's after midnight.
    if (this._workedTodayCache && this._workedTodayCacheDay === today) return this._workedTodayCache;
    const out = [];
    const entries = this._workedQsos;
    if (entries) {
      // Shapes: main.js sends [...workedQsos.entries()], an array of
      // [call, logs] tuples; also accepted are an array of log records and a
      // { call: [logs] } object. The tuple shape was the one NOT handled, so
      // this summary was empty on every send from 69fd28c2 on (K8IKO
      // 2026-10-01: a station logged at the desktop never dimmed in ECHOCAT).
      const visit = (call, log) => {
        if (!log) return;
        const date = String(log.date || log.qsoDate || '').replace(/-/g, '');
        if (date !== today) return;
        out.push({
          call: String(call || log.callsign || '').toUpperCase(),
          ref: String(log.ref || log.sigInfo || log.potaRef || log.sotaRef || log.wwffRef || log.llotaRef || '').toUpperCase(),
          band: String(log.band || '').toUpperCase(),
          mode: String(log.mode || '').toUpperCase(),
          date,
        });
      };
      if (Array.isArray(entries)) {
        for (const e of entries) {
          if (Array.isArray(e) && Array.isArray(e[1])) { for (const log of e[1]) visit(e[0], log); }
          else visit(e?.callsign, e);
        }
      } else if (typeof entries === 'object') {
        for (const [call, logs] of Object.entries(entries)) {
          if (Array.isArray(logs)) for (const log of logs) visit(call, log);
        }
      }
    }
    this._workedTodayCache = out;
    this._workedTodayCacheDay = today;
    return out;
  }

  _sendWorkedToday(ws) {
    const entries = this._buildWorkedTodaySummary();
    this._sendTo(ws, { type: 'worked-today', entries });
  }

  /**
   * DXpedition / contest-station callsigns + their metadata (sources, kind,
   * entity, dates) — what the desktop's DX Expeditions spot sources and DXP
   * badge run on. Cached and replayed at connect; public information, so a
   * Guest Pass gets it too.
   */
  setExpeditions(payload) {
    this._expeditions = payload && Array.isArray(payload.callsigns) ? payload : null;
    if (this._expeditions && this.hasClient()) this._sendToAll({ type: 'expedition-callsigns', ...this._expeditions });
  }

  // Auto-pushed worked-qsos can be huge for active loggers — K0OTC's
  // ~19k-callsign ADIF serialized to multiple MB and hit the iOS
  // WebSocket frame ceiling, causing a connect/disconnect loop right
  // after auth. Skip the auto-push when serialization exceeds 1 MB;
  // small logs are unaffected. Phones that need the full per-call
  // history can request it via a dedicated message later.
  /**
   * Everything a freshly-authenticated client needs to render current state,
   * in router-first order. ONE implementation for BOTH auth paths: the
   * no-token/LAN path used to carry only a subset (it predated the JTCAT
   * caches), so a LAN web client reconnected into blank digital panes while
   * a paired phone got full hydration — and every new cached feed had to be
   * added in two places or it silently drifted (it did). Add new hydration
   * HERE and nowhere else.
   */
  _hydrateClient(ws) {
    if (this._lastSpots.length > 0) {
      this._sendTo(ws, { type: 'spots', data: this._spotsFor(ws) });
    }
    this._sendTo(ws, { type: 'status', ...this._radioStatus });
    if (this._freqOther) this._sendTo(ws, { type: 'freq-other', value: this._freqOther });
    if (this._typedCall) this._sendTo(ws, { type: 'typed-call', call: this._typedCall });
    if (this._solarData) this._sendTo(ws, { type: 'solar-data', ...this._solarData });
    if (this._expeditions) this._sendTo(ws, { type: 'expedition-callsigns', ...this._expeditions });
    this._echoSpotHides(ws);
    this._echoOperators(ws);
    if (this._lastWorkedOverlay) this._sendTo(ws, this._lastWorkedOverlay);
    if (this._lastTunedSpot) this._sendTo(ws, this._lastTunedSpot);
    if (this._lastSwrGuardState) this._sendTo(ws, this._lastSwrGuardState);
    this._sendWinlinkHydration(ws);
    this._sendAprsStateTo(ws); // APRS phase 6: 'aprs' clients only
    // Router + inbox hydrate right after status on EVERY path — the client
    // routes on activity-state before content lands, which is only true if
    // nothing piles up in front of it.
    this._sendActivityHydration(ws); // the router, before any content
    this._sendJs8Hydration(ws);
    if (this._activatorState) {
      this._sendIfNew(ws, 'activator-state', { type: 'activator-state', ...this._activatorState }, this._keyOf(this._activatorState));
    }
    if (this._sessionContacts.length > 0) {
      this._sendTo(ws, { type: 'session-contacts', contacts: this._sessionContacts });
    }
    if (this._workedParks) {
      this._sendIfNew(ws, 'worked-parks', { type: 'worked-parks', refs: this._workedParks }, this._keyOf(this._workedParks));
    }
    this._sendVoiceMacroHydration(ws);
    if (this._workedQsos) {
      this._sendWorkedQsosCapped(ws);
    }
    // Always send the today-only summary, even when the full worked-qsos
    // push got capped. Powers the row-dim in ECHOCAT web + iOS.
    this._sendWorkedToday(ws);
    // Cached JTCAT state: a client reconnecting after suspend/lock (or a
    // LAN browser refresh) immediately sees whatever the engine was doing
    // instead of waiting for the next live event.
    if (this._jtcatState) this._sendTo(ws, { type: 'jtcat-status', ...this._jtcatState });
    if (this._jtcatQsoState) this._sendJtcatQsoState(ws, this._jtcatQsoState);
    if (this._jtcatUltracatState) this._sendTo(ws, { type: 'jtcat-ultracat-state', ...this._jtcatUltracatState });
    if (this._jtcatSpotTargetState) this._sendTo(ws, { type: 'jtcat-spot-target', ...this._jtcatSpotTargetState });
    if (this._jtcatChaseTarget) this._sendTo(ws, { type: 'jtcat-chase-target', ...this._jtcatChaseTarget });
    if (this._jtcatTxStatus) this._sendTo(ws, { type: 'jtcat-tx-status', ...this._jtcatTxStatus });
    // MSK144 (#685): the settings in force, so the strip is right at once.
    if (this._jtcatMsk144State) this._sendTo(ws, { type: 'jtcat-msk144-state', ...this._jtcatMsk144State });
    if (this._jtcatDecodeBuffer.length > 0) {
      this._sendTo(ws, { type: 'jtcat-decode-batch', entries: this._jtcatDecodeBuffer });
    }
    // WSPR: re-populate the spot list + restore the beacon toggle so a phone
    // that switched tabs / reconnected doesn't come back blank or lying.
    if (this._jtcatWsprSpots) this._sendTo(ws, { type: 'jtcat-wspr-spots', ...this._jtcatWsprSpots });
    if (this._jtcatWsprBeaconState) this._sendTo(ws, { type: 'jtcat-wspr-beacon-state', ...this._jtcatWsprBeaconState });
    // PSK31: replay the recent RX text tail so the pane isn't blank.
    if (this._jtcatPskTail) {
      this._sendTo(ws, { type: 'jtcat-psk-rx', chars: this._jtcatPskTail, replay: true, ...(this._jtcatPskMeta || {}) });
    }
    // JTTY: the recent message rows, so the pane is not blank after a suspend.
    if (this._jtcatJttyRecent.length) {
      this._sendTo(ws, { type: 'jtcat-jtty-rx', updates: this._jtcatJttyRecent.slice(), replay: true, epoch: this._jtcatJttyEpoch || undefined });
    }
    if (this._directoryData.nets.length || this._directoryData.swl.length || (this._directoryData.landmarks || []).length) {
      this._sendTo(ws, this._directoryMessage(this._directoryData));
    }
    if (this._donorCallsigns.length > 0) {
      this._sendTo(ws, { type: 'donor-callsigns', callsigns: this._donorCallsigns });
    }
    this._resendTuneAsks(ws); // #146: an open "move the radio?" question follows its device
    this._logInitialPayloadSizes();
  }

  _sendWorkedQsosCapped(ws) {
    if (!this._workedQsos || !ws || ws._passSession || ws._left) return; // may send a cached copy
    // Capable clients (hello capability 'chunked-worked-qsos') get the whole
    // history in byte-bounded chunks instead of nothing. The 256 KB cap below
    // exists so a big log can't 1009-kill an iOS socket, but for an active
    // logger it meant worked-qsos was SKIPPED ENTIRELY — and with an empty
    // map the client can't mark a single spot, which is why the worked
    // checkmark never appeared for LZ3AW across three releases while the
    // rendering code for it was there the whole time. Same transport the
    // logbook already uses (chunkQsosBySize / all-qsos), so an oversized
    // history now arrives in pieces rather than being dropped.
    if (Array.isArray(ws._clientCapabilities)
        && ws._clientCapabilities.includes('chunked-worked-qsos')) {
      if (ws._workedQsosSent) return;
      ws._workedQsosSent = true;
      const entries = Array.isArray(this._workedQsos) ? this._workedQsos : [];
      const chunks = chunkQsosBySize(entries, ALL_QSOS_CHUNK_BYTES);
      const total = entries.length;
      if (chunks.length === 0) {
        this._sendTo(ws, { type: 'worked-qsos', entries: [], chunk: 0, totalChunks: 1, total: 0 });
        return;
      }
      for (let i = 0; i < chunks.length; i++) {
        this._sendTo(ws, { type: 'worked-qsos', entries: chunks[i], chunk: i, totalChunks: chunks.length, total });
      }
      this.emit('log', `worked-qsos sent in ${chunks.length} chunk(s), ${total} calls`);
      return;
    }
    // Both the auth-ok path and the main.js client-connected handler call
    // this on the same connection, which means we stringify a multi-MB map
    // twice for a single reconnect. Cache the result per-connection — the
    // worked-qsos data doesn't change mid-session — and reuse it.
    let cached = this._workedQsosCache;
    const sameRef = cached && cached.source === this._workedQsos;
    if (!sameRef) {
      // 256 KB. 1 MB was empirically still too large for iOS RN
      // WebSocket — Scott WG9I's ~5000-QSO / 1100-park log fit under
      // the previous 1 MB cap and still produced a 1009 close right
      // after auth on iOS. Tightening until we ship chunked transport.
      const MAX_BYTES = 256_000;
      const payload = { type: 'worked-qsos', entries: this._workedQsos };
      let json;
      try { json = JSON.stringify(payload); } catch { return; }
      const callCount = (this._workedQsos.length != null)
        ? this._workedQsos.length
        : (typeof this._workedQsos === 'object' ? Object.keys(this._workedQsos).length : '?');
      cached = {
        source: this._workedQsos,
        json,
        oversized: json.length > MAX_BYTES,
        bytes: json.length,
        callCount,
        cap: MAX_BYTES,
      };
      this._workedQsosCache = cached;
      if (cached.oversized) {
        this.emit('log', `Skipping worked-qsos auto-push — ${cached.bytes} bytes / ${callCount} calls exceeds ${MAX_BYTES}-byte cap. Phone will not see per-call QSO history.`);
      }
    }
    // Dedupe within a single connection: only send (or skip-notify) once
    // per WS instance. Without this, the auth-ok path AND the
    // client-connected handler both fire, sending the same payload twice
    // back-to-back on every reconnect — wasteful and a likely contributor
    // to the iOS reconnect loop on big logs.
    if (ws._workedQsosSent) return;
    ws._workedQsosSent = true;
    if (cached.oversized) {
      ws._workedQsosSkippedForSize = true; // a later hello with chunked-worked-qsos re-sends
      this._sendTo(ws, { type: 'worked-qsos-skipped', reason: 'size', bytes: cached.bytes, cap: cached.cap });
      return;
    }
    // Mirror the _sendTo diagnostic for this direct-send path. Without
    // this log line, a worked-qsos send sized between the 256 KB cap
    // and any future iOS limit wouldn't appear in the per-message log
    // and we'd miss it when triaging a 1009.
    const now = Date.now();
    if (!ws._connectedAtMs) ws._connectedAtMs = now;
    if (now - ws._connectedAtMs < 2000) {
      this.emit('log', `push msg=worked-qsos bytes=${cached.bytes}`);
    }
    if (cached.bytes > 8 * 1024 * 1024) {
      this.emit('log', `CRITICAL WS payload: msg=worked-qsos bytes=${cached.bytes} (>8MiB) — almost certainly the iOS 1009 trigger`);
    }
    try { ws.send(cached.json); } catch {} // already serialized — reuse it
  }

  // One-shot diagnostic: log the byte size of every initial-state
  // payload we just blasted at a freshly-authed client. Lets us catch
  // whichever message is provoking iOS WS code=1009 without making
  // testers reproduce + send logs every time the offender changes.
  _logInitialPayloadSizes() {
    const sizes = [];
    const measure = (label, obj) => {
      if (obj == null) return;
      try { sizes.push(`${label}=${Buffer.byteLength(JSON.stringify(obj))}`); } catch {}
    };
    // auth-ok carries the entire settings object on every connect/reconnect.
    // Walt KK4DF on v1.5.19 was hitting iOS WS 1009 within 70ms of connect
    // even with worked-qsos skipped — auth-ok with rich settings (sstv
    // templates, customCatButtons, remoteCwMacros) is the leading suspect
    // for accounts with heavy customization. Measure both the full auth-ok
    // and just the settings sub-object so the offender is unambiguous.
    measure('auth-ok', {
      type: 'auth-ok',
      colorblindMode: !!this._colorblindMode,
      settings: this._remoteSettings,
      cwAvailable: this._cwEnabled,
      cwPaddleAvailable: this._cwPaddleAvailable,
      cwPaddleReason: this._cwPaddleUnavailableReason,
      vfoLocked: !!this._vfoLocked,
    });
    if (this._remoteSettings) measure('  └ settings', this._remoteSettings);
    if (this._lastSpots && this._lastSpots.length) measure('spots', { type: 'spots', data: this._lastSpots });
    measure('status', { type: 'status', ...this._radioStatus });
    if (this._activatorState) measure('activator-state', this._activatorState);
    if (this._sessionContacts && this._sessionContacts.length) measure('session-contacts', { contacts: this._sessionContacts });
    if (this._workedParks) measure('worked-parks', { refs: this._workedParks });
    // worked-qsos: reuse the cache built by _sendWorkedQsosCapped so
    // we don't re-stringify multiple MB just to log a size.
    if (this._workedQsosCache && this._workedQsosCache.bytes != null) {
      sizes.push(`worked-qsos=${this._workedQsosCache.bytes}${this._workedQsosCache.oversized ? '(skipped)' : ''}`);
    }
    if (this._jtcatDecodeBuffer && this._jtcatDecodeBuffer.length) measure('jtcat-decode-batch', { entries: this._jtcatDecodeBuffer });
    if (this._directoryData && (this._directoryData.nets.length || this._directoryData.swl.length)) measure('directory', this._directoryData);
    if (this._donorCallsigns && this._donorCallsigns.length) measure('donor-callsigns', { callsigns: this._donorCallsigns });
    console.log(`[Echo CAT] Initial payload sizes: ${sizes.join(' ')}`);
  }

  setRemoteSettings(obj) {
    this._remoteSettings = obj;
    // The paddle keyer here and the browser's local sidetone keyer must
    // agree on mode and paddle swap. The browser reads both from these
    // settings; this keyer only ever heard the mode when the page sent
    // cw-config (a button click) and never heard swap, so with swap on — or
    // iambic A set on the desktop — the sidetone played different elements
    // from what the radio sent (LZ3AW round 6: "local side tone doesn't
    // work correctly").
    if (obj && ['iambicA', 'iambicB', 'ultimatic', 'straight'].includes(obj.cwKeyerMode)) {
      this._cwMode = obj.cwKeyerMode;
      if (this._cwKeyer) this._cwKeyer.setMode(this._cwMode);
    }
    if (obj && 'cwSwapPaddles' in obj) {
      this._cwSwapPaddles = !!obj.cwSwapPaddles;
      if (this._cwKeyer) this._cwKeyer.setSwapPaddles(this._cwSwapPaddles);
    }
    this._cachedInlinedHtml = null;
    // Push updated settings live to connected ECHOCAT client — when they
    // CHANGED. main re-sends them on every connect, 40 ms after auth-ok
    // carried the same 145 KB (BUG-K3SBP-20261024-0CD289).
    // Each device gets ITS view (below): one object built for this._client went to
    // every client, so a guest beside an owner's phone got the owner's
    // settings, SDR passwords included, and an owner beside a guest got the
    // guest's.
    let json = '';
    try { json = JSON.stringify(obj); } catch { json = ''; }
    const changed = json !== this._remoteSettingsJson;
    this._remoteSettingsJson = json;
    if (changed && this._client && this._client.readyState === WebSocket.OPEN) {
      const list = this._openClients();
      if (!list.length) list.push(this._client);
      for (const c of list) this._sendTo(c, { type: 'settings-update', settings: this._settingsFor(c) });
    }
  }

  /**
   * Voice macros for hydration: `{manifest: [{idx, label, hash, bytes}],
   * labels, audioOf(idx) → base64|null}`. A client that declared the
   * 'voice-macro-manifest' capability gets the manifest and asks for a slot's
   * audio (`voice-macro-get`) only when its own copy's hash differs; an older
   * client gets every recording, as before.
   */
  setVoiceMacros(store) {
    this._voiceMacros = store && Array.isArray(store.manifest) ? store : null;
  }
  _sendVoiceMacroHydration(ws) {
    const vm = this._voiceMacros;
    if (!vm) return;
    const caps = Array.isArray(ws._clientCapabilities) ? ws._clientCapabilities : [];
    if (caps.includes('voice-macro-manifest')) {
      this._sendTo(ws, { type: 'voice-macro-manifest', macros: vm.manifest.map((m) => ({ idx: m.idx, label: m.label || '', hash: m.hash || '', bytes: m.bytes || 0 })) });
    } else {
      for (const m of vm.manifest) {
        const audio = typeof vm.audioOf === 'function' ? vm.audioOf(m.idx) : null;
        if (audio) this._sendTo(ws, { type: 'voice-macro-sync', idx: m.idx, label: m.label || '', audio, hash: m.hash || '' });
      }
    }
    if (Array.isArray(vm.labels) && vm.labels.length) this._sendTo(ws, { type: 'voice-macro-labels', labels: vm.labels });
  }
  _sendVoiceMacro(ws, idx) {
    const vm = this._voiceMacros;
    const m = vm && vm.manifest.find((x) => x.idx === idx);
    const audio = m && typeof vm.audioOf === 'function' ? vm.audioOf(idx) : null;
    if (!m || !audio) { this._sendTo(ws, { type: 'voice-macro-delete', idx }); return; }
    this._sendTo(ws, { type: 'voice-macro-sync', idx, label: m.label || '', audio, hash: m.hash || '' });
  }

  /** Send `msg` to `ws` unless this very payload (by `key`) already went to it — the connect burst and main's connect pushes overlap. */
  _sendIfNew(ws, type, msg, key) {
    if (!ws) return;
    if (!ws._sentKeys) ws._sentKeys = {};
    if (ws._sentKeys[type] === key) return;
    ws._sentKeys[type] = key;
    this._sendTo(ws, msg);
  }

  /** The settings a client sees. A guest composes SSTV on their own device
   *  with their own templates, so the owner's (photos included) stay home. */
  /**
   * The lease (docs/share-my-rig-lease-plan.md): main sets the guest's call
   * while a session runs with a verified identity, null otherwise. Under it
   * the guest operates the station's modes as the station (JS8, JTTY, WSPR,
   * presets, TX drive and EQ) and the JS8 store main hands over is the
   * guest's own; the owner's history from before the lease is dropped here.
   */
  setLeaseCall(call) {
    const next = call ? String(call).toUpperCase() : null;
    if (next === this._leaseCall) return;
    this._leaseCall = next;
    this._js8ActivityTail = [];
    this._js8MailList = [];
  }
  /** A guest who may NOT operate the station's modes: a pass session with
   *  no lease identity (an unverified guest listens). Owners are never locked. */
  _guestLocked(ws) {
    return !!(ws && ws._passSession) && !this._leaseCall;
  }

  /** A guest's save-settings that touches the SDR list: the entries are the
   *  owner's to add or change (#543, lib/guest-sdr.js), so say so in words. */
  _refuseGuestSdrEdit(ws, msg) {
    if (GuestSdr.isSdrSettingsWrite(msg && msg.settings)) this._guestRefuse(ws, 'save-settings', msg.reqId, PassWording.SDR_NOT_OWNERS);
  }

  /** #974: who a waiting SSTV picture's Send now / Cancel came from (null = the owner). */
  _sstvGuestOf(ws) {
    return ws && ws._passSession ? { code: ws._passSession.code, call: this._passOnAirCall(ws) } : null;
  }

  /** A Guest Pass asked for something outside the pass: tell the device
   *  (`refused`, so it is never a silent drop) and the log — once per type
   *  per socket per 10 s, so a chatty client cannot flood the log. */
  _guestRefuse(ws, what, reqId, text) {
    const of = String(what || 'unknown');
    const out = { type: 'refused', reason: 'guest-pass', of, text: text || guestRefusedText(of) };
    if (reqId !== undefined && reqId !== null) out.reqId = String(reqId);
    try { this._sendTo(ws, out); } catch {}
    if (!ws._guestRefusedAt) ws._guestRefusedAt = new Map();
    const now = Date.now();
    const last = ws._guestRefusedAt.get(of) || 0;
    if (now - last < 10000) return;
    ws._guestRefusedAt.set(of, now);
    this.emit('log', `Guest Pass: ${of} refused`);
  }

  /** The call a Guest Pass session transmits under (lib/pass-enforcement.js
   *  onAirCallFor): the guest's verified call, else an older pass's station
   *  call, else none. */
  _passOnAirCall(ws) {
    const host = (this._remoteSettings && this._remoteSettings.myCallsign) || '';
    const profile = ws && ws._passSession && ws._passSession.passProfile;
    return onAirCallFor(profile, host);
  }

  _settingsFor(ws) {
    const s = this._remoteSettings || {};
    if (!ws || !ws._passSession) return s;
    // A Guest Pass sees neither the owner's SSTV templates, watchlist nor contest history,
    // and never the owner's out-of-band spot hiding: a guest may listen to any
    // spot (lib/pass-enforcement.js gates transmit, not tuning), so the
    // owner's licence class must not hide spots from them.
    const { sstvTemplates, sstvTextElements, watchlist, contestHistory, ...rest } = s;
    if (rest.hideOutOfBand) rest.hideOutOfBand = false;
    // The guest's device reads myCallsign for "to me" matching, replies and
    // macros: it is the on-air call, on every push, not just at auth-ok. An
    // empty one is the truth for an unverified guest (listen only), never
    // the owner's call.
    rest.myCallsign = this._passOnAirCall(ws);
    // Every registered settings secret is left out, and each SDR receiver
    // arrives without its inline station password (lib/settings-secrets.js
    // stripForGuest). The guest picks a receiver by id or host:port; the
    // station connects with the owner's own entry (lib/guest-sdr.js).
    return stripForGuest(rest);
  }

  // TX EQ + compressor state — pushed to mobile any time desktop's
  // settings.txEqEnabled / settings.txEqPreset changes (Settings dialog,
  // VFO popout dropdown, or mobile itself echoing back). Mobile keeps
  // its own EQ UI in sync from this message; no polling required.
  /** Shack-side TX drive percent (0-200). Desktop is authoritative; this is
   *  sent on every change AND at connect so a client never renders a stale
   *  slider (the jtcatUseDataMode display-lie lesson). */
  broadcastTxDriveState(value) {
    const v = Number(value);
    if (!Number.isFinite(v)) return;
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'tx-drive-state', value: v });
    }
  }

  /** Shack-side receive level in dB (-20..+20) — on every change AND at connect. */
  broadcastRxLevelState(value) {
    const v = Number(value);
    if (!Number.isFinite(v)) return;
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'rx-level-state', value: v });
    }
  }

  /** The synced tuning step in Hz — on every change and at connect. */
  broadcastTuneStep(hz) {
    const v = Number(hz);
    if (!Number.isFinite(v) || v <= 0) return;
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'tune-step', hz: v });
    }
  }

  /** Step tuning lands on the step grid (#1290): on every change and at connect. */
  broadcastTuneSnap(on) {
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'tune-snap', on: on === true });
    }
  }

  /** One band-scope frame. Each device gets it peak-held to the points it
   *  asked for (scope-subscribe bins, 256 when it named none, never more than
   *  the source has) at its own pace: payload.gapMs on the LAN, cloudGapMs
   *  over POTACAT Cloud, averaged by a due-time so 66 ms out of a 50 ms
   *  source is 15 fps, not 10. A payload that already carries `bins` is
   *  sent as it is. */
  broadcastScopeFrame(payload) {
    if (!payload || !(payload.bins || payload.wf1)) return;
    const list = this._openClients();
    const clients = list.length ? list : (this._client && this._client.readyState === WebSocket.OPEN ? [this._client] : []);
    if (!clients.length) return;
    const now = Date.now();
    const byWidth = new Map();
    for (const c of clients) {
      const gap = c._fromTunnel ? (payload.cloudGapMs || 100) : (payload.gapMs || 100);
      const due = c._scopeDue || 0;
      if (now < due) continue;
      c._scopeDue = due && now - due < gap ? due + gap : now + gap;
      let bins = payload.bins;
      if (!bins) {
        const width = Math.min(c._scopeBins || 256, payload.wf1.length);
        bins = byWidth.get(width);
        if (!bins) { bins = Array.from(ScopeAxis.downsampleBins(payload.wf1, width)); byWidth.set(width, bins); }
      }
      this._sendTo(c, { type: 'scope-frame', bins, seq: payload.seq, kind: payload.kind });
    }
  }

  /** Whether the desktop SSTV decoder runs, and who opened its window.
   *  Sent on every change and at connect; the app's truth for Start/Stop RX. */
  broadcastSstvDecoderState(state) {
    if (!state) return;
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({
        type: 'sstv-decoder-state',
        running: !!state.running,
        windowOpen: !!state.windowOpen,
        openedBy: state.openedBy || null,
      });
    }
  }

  /** Band-scope axis + helper status; sent on change and on subscribe. */
  broadcastScopeState(state) {
    if (!state) return;
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      // frameMs is the pace THIS device gets (LAN and Cloud differ).
      const { frameMsCloud, ...rest } = state;
      const list = this._openClients();
      if (!list.length || frameMsCloud == null) { this._sendToAll({ type: 'scope-state', ...rest }); return; }
      for (const c of list) {
        this._sendTo(c, { type: 'scope-state', ...rest, ...(c._fromTunnel ? { frameMs: frameMsCloud } : {}) });
      }
    }
  }

  broadcastTxEqState(payload) {
    if (!payload) return;
    this._lastTxEqState = {
      type: 'tx-eq-state',
      enabled: !!payload.enabled,
      preset: payload.preset || 'ragchew',
      // null if user has never touched Custom — mobile UI shows
      // sliders at zeroes in that case and persists on first edit.
      customParams: payload.customParams || null,
    };
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll(this._lastTxEqState);
    }
  }

  /** A Guest Pass tried to change or save the host's TX EQ: say so, and put
   *  its controls back on the real state. */
  _refuseTxEq(ws) {
    this._sendTo(ws, { type: 'tx-eq-refused', reason: 'guest-pass' });
    if (this._lastTxEqState) this._sendTo(ws, this._lastTxEqState);
  }

  /** S2C tuned-spot {ops}: the activator card for the dial (the desktop VFO
   *  window's vfo-tuned-spot). Sent only when it changed; hydrated at connect. */
  sendTunedSpot(payload) {
    const ops = payload && Array.isArray(payload.ops) ? payload.ops : [];
    const msg = { type: 'tuned-spot', ops };
    const key = JSON.stringify(ops);
    if (key === this._lastTunedSpotKey) return;
    this._lastTunedSpotKey = key;
    this._lastTunedSpot = msg;
    this._sendToAll(msg);
  }

  /** S2C swr-guard-state: the SWR guard's card. Sent only when it changed;
   *  hydrated at connect. */
  sendSwrGuardState(state) {
    if (!state) return;
    const msg = {
      type: 'swr-guard-state',
      tripped: !!state.tripped, message: state.message || '',
      swr: (typeof state.swr === 'number' && Number.isFinite(state.swr)) ? state.swr : null,
      limit: Number(state.limit) || 0, band: state.band || '', atuFailed: !!state.atuFailed,
    };
    const key = JSON.stringify(msg);
    if (key === this._lastSwrGuardKey) return;
    this._lastSwrGuardKey = key;
    this._lastSwrGuardState = msg;
    this._sendToAll(msg);
  }

  broadcastDirectory(data) {
    this._directoryData = data;
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll(this._directoryMessage(data));
    }
  }

  _directoryMessage(data) {
    return {
      type: 'directory',
      nets: data.nets,
      swl: data.swl,
      // Per docs/desktop-handoffs/sync-user-defined-nets.md: mobile
      // shipped the consumer first (NetEntry.isUser flag + (name,
      // freq) dedupe), so as long as we send userNets in this
      // payload, the phone's Dir tab shows the user's My Net
      // Reminders with a "MY" badge automatically.
      userNets: data.userNets || [],
      // The Landmarks tab (lib/landmarks.js; potacat-app
      // docs/desktop-handoffs/directory-landmarks.md). Additive: an older
      // app ignores the three fields.
      landmarks: data.landmarks || [],
      landmarkCategories: data.landmarkCategories || [],
      ncdxf: data.ncdxf || null,
      // Channels: the operator's saved frequency chart (lib/channels.js; potacat-app
      // docs/desktop-handoffs/channels.md). Additive: an older app ignores it.
      channels: data.channels || [],
      // Favourites (#329, lib/favorites.js): the ids this operator starred.
      // Additive: an older app ignores them. Stars change with C2S favorite-set.
      landmarkFavorites: data.landmarkFavorites || [],
      channelFavorites: data.channelFavorites || [],
    };
  }

  broadcastDonorCallsigns(callsigns) {
    this._donorCallsigns = callsigns;
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'donor-callsigns', callsigns });
    }
  }

  broadcastClusterState(connected) {
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'cluster-state', connected });
    }
  }

  sendSessionContacts() {
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'session-contacts', contacts: this._sessionContacts });
    }
  }

  addSessionContact(contact) {
    this._contactNr++;
    const c = { nr: this._contactNr, ...contact };
    this._sessionContacts.push(c);
    return c;
  }

  getSessionContacts() {
    return this._sessionContacts;
  }

  resetSessionContacts() {
    this._sessionContacts = [];
    this._contactNr = 0;
  }

  sendParkResults(results) {
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'park-results', results });
    }
  }

  sendNearbyParkResults(results) {
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'nearby-park-results', results });
    }
  }

  /** To the device that asked, like all-qsos: it is the owner's log, not for a guest. */
  sendPastActivations(activations) { this._sendLogReply({ type: 'past-activations', data: activations }); }

  /** If the device that asked has gone, nobody gets it: no falling back to another device. */
  _sendLogReply(msg) {
    const ws = this._replyWs();
    if (ws && (!this._requestWs || ws === this._requestWs)) this._sendTo(ws, msg);
  }

  /** Reply to a request-diagnostic. main.js gathers + builds the snapshot
   *  (lib/diagnostic-snapshot.js) and hands the finished message here. */
  sendDiagnosticSnapshot(snapshot) {
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll(snapshot);
    }
  }

  sendCallLookup(data) {
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'call-lookup', ...data });
    }
  }

  /** An award table to the device that asked (it may have been built after an await). */
  sendAwardTable(ws, payload) {
    if (ws && ws.readyState === WebSocket.OPEN && this._clients.has(ws)) this._sendTo(ws, { type: 'award-table', ...payload });
  }

  /** To the device that asked, as sendPastActivations. */
  sendActivationMapData(data) { this._sendLogReply({ type: 'activation-map-data', data }); }

  sendAllQsos(qsos) {
    const ws = this._replyWs();
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const list = Array.isArray(qsos) ? qsos : [];
    const total = list.length;
    const chunked = Array.isArray(ws._clientCapabilities)
      && ws._clientCapabilities.includes('chunked-all-qsos');

    if (chunked) {
      const chunks = chunkQsosBySize(list, ALL_QSOS_CHUNK_BYTES);
      // Always send at least one message (empty log → one empty chunk) so the
      // phone can complete the set and clear its loading state. Records carry
      // their upstream `idx`, so update-qso/delete-qso stay valid across chunks.
      if (chunks.length === 0) {
        this._sendTo(ws, { type: 'all-qsos', data: [], chunk: 0, totalChunks: 1, total: 0 });
        return;
      }
      for (let i = 0; i < chunks.length; i++) {
        this._sendTo(ws, { type: 'all-qsos', data: chunks[i], chunk: i, totalChunks: chunks.length, total });
      }
      return;
    }

    // Legacy single-frame clients: bound the payload by BYTES, not records.
    // The old 2000-record cap still serialized to ~9.6MB for verbose logs
    // (~4.8KB/record) — over the iOS RN WebSocket frame ceiling, closing the
    // socket with 1006/1009 on every QSO save (BUG-N3VD-20260701-E442B8).
    // Most-recent records keep their original `idx`, so edit/delete still
    // reference the correct full-log position; `truncated` lets the UI say so.
    let slice = total > ALL_QSOS_LEGACY_MAX ? list.slice(total - ALL_QSOS_LEGACY_MAX) : list;
    let json = null;
    for (;;) {
      const payload = { type: 'all-qsos', data: slice, total, truncated: slice.length < total };
      try { json = JSON.stringify(payload); } catch { return; }
      if (json.length <= ALL_QSOS_LEGACY_MAX_BYTES || slice.length === 0) break;
      // Halve until it fits — ≤4 extra stringifies for a 16x overshoot.
      const keep = Math.floor(slice.length / 2);
      slice = slice.slice(slice.length - keep);
      json = null;
    }
    if (slice.length < total) {
      this.emit('log', `all-qsos legacy push truncated to newest ${slice.length}/${total} (${json.length} bytes ≤ ${ALL_QSOS_LEGACY_MAX_BYTES}-byte cap)`);
    }
    this._sendTo(ws, JSON.parse(json));
  }

  // One contact after a save, to a client whose hello has 'qso-delta'. False: it needs the whole log (all-qsos).
  sendQsoAdded(record, total) {
    const ws = this._client;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    if (!Array.isArray(ws._clientCapabilities) || !ws._clientCapabilities.includes('qso-delta')) return false;
    this._sendTo(ws, { type: 'qso-added', data: record, total });
    return true;
  }

  sendQsoUpdated(result) {
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'qso-updated', ...result });
    }
  }

  sendQsoDeleted(result) {
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'qso-deleted', ...result });
    }
  }

  relaySignalToClient(data) {
    const ws = (this._audioWs && this._audioWs.readyState === WebSocket.OPEN) ? this._audioWs : this._client;
    if (ws && ws.readyState === WebSocket.OPEN) this._sendTo(ws, { type: 'signal', data });
  }

  // --- JTCAT Broadcasting ---

  /** JTCAT followed the radio to another band (a laptop's JTCAT window follows too). */
  sendJtcatBandFollow(d) {
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-band-follow', band: d.band || '', freqKhz: d.freqKhz });
  }

  /** A QSO was logged: clients clear New call / grid / DXCC on decodes already shown. */
  sendJtcatWorkedUpdate(w) {
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-worked-update', call: w.call, grid: w.grid || '', entity: w.entity || '', band: w.band || '' });
  }

  broadcastJtcatDecode(data) {
    this._jtcatDecodeBuffer.push(data);
    if (this._jtcatDecodeBuffer.length > 10) this._jtcatDecodeBuffer.shift();
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-decode', ...data });
  }

  /**
   * MSK144 (#685): one ping, the moment it decodes inside the cycle. Not
   * buffered: the cycle's 'jtcat-decode' batch carries the same pings, so a
   * client connecting later still sees them. docs/echocat-protocol.md.
   */
  broadcastJtcatMsk144Ping(data) {
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-msk144-ping', ...data });
  }

  /** MSK144 settings in force (period, region, Sh, Tx until 73, decoder), for the web page's strip. */
  broadcastJtcatMsk144State(state) {
    this._jtcatMsk144State = state || null;
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-msk144-state', ...(state || {}) });
  }

  /** The operator changed JTCAT mode (#517): a client connecting later gets no old-mode decodes. */
  clearJtcatDecodes() {
    this._jtcatDecodeBuffer.length = 0;
    this._jtcatMsk144State = null; // a mode change; main sends a new one on entering MSK144
  }

  // PSK31 continuous RX text — ~250ms character batches from the host engine.
  // A rolling tail (last ~2000 chars) is kept so a phone that suspends mid-
  // ragchew reconnects with the recent conversation instead of a blank pane;
  // the replay arrives as one jtcat-psk-rx with replay:true.
  broadcastJtcatPskRx(batch) {
    this._jtcatPskTail = (this._jtcatPskTail + (batch.chars || '')).slice(-2000);
    this._jtcatPskMeta = { freqHz: batch.freqHz, snrDb: batch.snrDb, metric: batch.metric };
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-psk-rx', ...batch });
  }

  // JTTY message updates (~250 ms batches from main; each {id, text, complete,
  // freqHz, snrDb, utcMs}). The newest update per id replaces the older one in
  // a bounded recent list that is replayed on (re)connect as replay:true — a
  // phone that suspends mid-contest comes back to the rows, not a blank pane.
  // Ids restart at 1 with every engine, so rows are only comparable within
  // one epoch (the engine's start time, carried on every batch). A batch from
  // a new epoch empties the buffer first — a JTTY → FT8 → JTTY round trip
  // used to let the new message 1 overwrite the old row 1 and replay both
  // engines' rows mixed (potacat-meta jtty-remote-fd-exch-and-replay).
  static get JTTY_RECENT_CAP() { return 40; }
  clearJtcatJttyRecent(epoch) {
    this._jtcatJttyRecent = [];
    if (epoch) this._jtcatJttyEpoch = epoch;
  }
  broadcastJtcatJttyRx(updates, epoch) {
    const list = Array.isArray(updates) ? updates : [];
    if (epoch && epoch !== this._jtcatJttyEpoch) this.clearJtcatJttyRecent(epoch);
    for (const u of list) {
      if (!u || u.id == null) continue;
      const i = this._jtcatJttyRecent.findIndex((r) => r.id === u.id);
      if (i >= 0) this._jtcatJttyRecent[i] = u; else this._jtcatJttyRecent.push(u);
    }
    while (this._jtcatJttyRecent.length > RemoteServer.JTTY_RECENT_CAP) this._jtcatJttyRecent.shift();
    if (list.length && this.hasClient()) this._sendToAll({ type: 'jtcat-jtty-rx', updates: list, epoch: this._jtcatJttyEpoch || undefined });
  }

  /** The engine refused a JTTY message (too long, unpackable) — the composer shows why. */
  broadcastJtcatJttyRefused(d) {
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-jtty-refused', message: String((d && d.message) || ''), reason: String((d && d.reason) || 'refused') });
  }

  // ─── connect-time hydration helpers ─────────────────────────────────────
  // THREE auth paths hydrate (legacy token, hello, Guest Pass), and inline
  // copies drift — the Guest Pass JS8 gap (docs/desktop-asks) happened
  // because one path was missing one block. Feed hydration lives in these
  // helpers so a new feed added here reaches every path by construction.

  /**
   * A guest sees group nets only. Every non-group thread in the store is,
   * by construction, a private exchange between the OWNER and one station
   * (lib/js8call-threads.js threadIdFor — there is no third category), and
   * Guest Passes get shared with strangers. Casey 2026-08-09: "Guests
   * should only see JS8 messages for the guest or ALLCALL or a group they
   * are listening for. No DMs." (The "for the guest" clause is vacuous by
   * construction: the store's myCall is the owner, so guest-addressed
   * traffic never becomes a thread — docs/desktop-asks/
   * js8-guest-pass-dm-privacy.md.) Unread is RECOMPUTED over the visible
   * rows — the owner's total is itself a disclosure — and a changed-thread
   * delta the guest may not see drops BOTH fields, never `changed` with no
   * content.
   */
  _js8ThreadsForGuest(payload) {
    if (this._leaseCall) return payload; // the lease's own store (main swapped it in)
    const list = (payload.list || []).filter((t) => t.isGroup);
    const out = { list, unread: list.reduce((n, t) => n + (t.unread || 0), 0) };
    if (payload.changed && list.some((t) => t.id === payload.changed)) {
      out.changed = payload.changed;
      if (payload.thread) out.thread = payload.thread;
    }
    return out;
  }

  /** activity-state for a guest: detail.unread is the owner's private-mail
   *  counter (DMs included) — recompute it group-only from the cached list,
   *  or drop it when there is nothing to compute from. */
  _activityForGuest(state) {
    if (this._leaseCall) return state;
    if (!state || !state.detail || state.detail.unread === undefined) return state;
    const out = { ...state, detail: { ...state.detail } };
    if (this._js8Threads && Array.isArray(this._js8Threads.list)) {
      out.detail.unread = this._js8Threads.list
        .filter((t) => t.isGroup)
        .reduce((n, t) => n + (t.unread || 0), 0);
    } else {
      delete out.detail.unread;
    }
    return out;
  }

  /** JS8 inbox: state first (controls gate on it), then content. */
  /** One JS8 band-activity line (the JS8 window's Band Activity pane), with a
   *  short tail kept for hydration. A Guest Pass gets only open activity and
   *  group traffic — a directed frame is a direct message (No-DMs rule). */
  broadcastJs8Activity(entry) {
    if (!entry || typeof entry !== 'object') return;
    if (!this._js8ActivityTail) this._js8ActivityTail = [];
    this._js8ActivityTail.push(entry);
    if (this._js8ActivityTail.length > 60) this._js8ActivityTail.shift();
    for (const c of this._openClients()) {
      if (c._passSession && !this._leaseCall && !RemoteServer._js8ActivityGuestSafe(entry)) continue;
      this._sendTo(c, { type: 'js8-activity', ...entry });
    }
  }

  static _js8ActivityGuestSafe(e) {
    if (!e) return false;
    if (e.kind === 'activity') return true;
    return !!(e.to && js8IsGroupTarget(e.to));
  }

  _sendJs8Hydration(ws) {
    if (this._js8State) this._sendTo(ws, { type: 'js8-state', ...this._js8State });
    for (const e of this._js8ActivityTail || []) {
      if (ws._passSession && !this._leaseCall && !RemoteServer._js8ActivityGuestSafe(e)) continue;
      this._sendTo(ws, { type: 'js8-activity', ...e, replay: true });
    }
    if (this._js8Threads) {
      const t = ws._passSession ? this._js8ThreadsForGuest(this._js8Threads) : this._js8Threads;
      this._sendTo(ws, { type: 'js8-threads', ...t });
    }
    // The heard rail is stations audible on the band — public RF that any
    // receiver in range can copy. Not private; unfiltered for guests.
    if (this._js8Heard && this._js8Heard.length) this._sendTo(ws, { type: 'js8-heard', list: this._js8Heard });
    if (this._js8HeardBy && this._js8HeardBy.length) this._sendTo(ws, { type: 'js8-heard-by', list: this._js8HeardBy });
    // Mail hydration — owner only (DM-class; guests get nothing, not a count).
    if (this._js8MailList && this._js8MailList.length && !ws._passSession) {
      this._sendTo(ws, { type: 'js8-mail-list', messages: this._js8MailList });
    }
  }

  /** The "now" feed + idle-session results: what the station is doing
   *  (activity-state routes the app), the WSPR session's accumulated spots,
   *  and the SSTV surface (armed/decoding status, mid-decode progress, last
   *  completed image). A phone opening mid-anything lands INSIDE it. */
  _sendActivityHydration(ws) {
    if (this._activityState) {
      const a = ws._passSession ? this._activityForGuest(this._activityState) : this._activityState;
      this._sendTo(ws, { type: 'activity-state', ...a });
    }
    if (this._wsprSession) this._sendTo(ws, { type: 'wspr-session', ...this._wsprSession });
    if (this._sstvTxStatus) this._sendTo(ws, { type: 'sstv-tx-status', ...this._sstvTxStatus });
    if (this._sstvProgress) this._sendTo(ws, { type: 'sstv-rx-progress', ...this._sstvProgress });
    if (this._sstvLastImage) this._sendTo(ws, { type: 'sstv-rx-image', ...this._sstvLastImage });
  }

  // ─── JS8 (native HF messaging) ──────────────────────────────────────────
  // Everything is cached and hydrated at connect: JS8 is asynchronous
  // messaging, so a phone that suspends for an hour must come back to the
  // inbox as it now stands — state, conversation list, and heard rail —
  // not to a blank pane waiting for the next live event.

  /** Engine + station snapshot ({running, tx, txQueue, submode, heartbeat,
   *  heartbeatMin, station}). */
  /** JS8 mail is DM-class: OWNER sessions only — a Guest Pass never sees
   *  mail content or even that it exists beyond js8-state's count (No DMs). */
  broadcastJs8Mail(mail) {
    if (this.hasClient() && !this._client._passSession) {
      this._sendToAll({ type: 'js8-mail', ...mail });
    }
  }
  setJs8MailList(messages) { this._js8MailList = messages || []; }

  /** Heard-by list (heartbeat map's blue direction). Public RF — unfiltered. */
  broadcastJs8HeardBy(list) {
    this._js8HeardBy = list || [];
    if (this.hasClient()) this._sendToAll({ type: 'js8-heard-by', list: this._js8HeardBy });
  }

  broadcastJs8State(state) {
    this._js8State = state;
    if (this.hasClient()) this._sendToAll({ type: 'js8-state', ...state });
  }

  /** Conversation list push — the same payload the desktop popout gets:
   *  {list, unread, changed, thread}. The full list rides every push (rows
   *  are small and the cap is 60 threads); `thread` carries the changed
   *  thread's messages so an open view updates without a round trip. */
  broadcastJs8Threads(payload) {
    // Cache WITHOUT the changed/thread delta — hydration wants the state,
    // not a stale "this one just changed" hint from an hour ago. The cache
    // is always the OWNER's truth; guest shaping happens at send time.
    this._js8Threads = { list: payload.list, unread: payload.unread };
    if (this.hasClient()) {
      const p = this._client._passSession ? this._js8ThreadsForGuest(payload) : payload;
      this._sendToAll({ type: 'js8-threads', ...p });
    }
  }

  /** Stations audible now ({call, snr, utc, grid}), newest first. */
  broadcastJs8Heard(list) {
    this._js8Heard = list;
    if (this.hasClient()) this._sendToAll({ type: 'js8-heard', list });
  }

  /** One thread's full content — the reply to js8-thread-open. Defense in
   *  depth: the demux already refuses guest opens of non-group ids, but a
   *  DM's message history must never leave here for a pass session even if
   *  a future path forgets the gate. */
  sendJs8Thread(thread) {
    if (!this.hasClient()) return;
    if (this._client._passSession && !this._leaseCall && thread && !thread.isGroup) thread = null;
    this._sendToAll({ type: 'js8-thread', thread });
  }

  /** Send verdict (also carries refusals). reqId echoes the client's. */
  /** Reply to set-idle-rx: which fields applied and which were refused. */
  sendIdleModeResult(result) {
    if (this.hasClient()) this._sendToAll({ type: 'idle-mode-result', ...result });
  }

  sendJs8SendResult(result) {
    if (this.hasClient()) this._sendToAll({ type: 'js8-send-result', ...result });
  }

  /** Log-form prefill for a thread — the reply to js8-log-prefill. The
   *  phone opens ITS OWN log form with this and submits through the
   *  existing log-qso channel, so uuid/cloud-merge apply unchanged. */
  sendJs8LogPrefill(payload) {
    if (this.hasClient()) this._sendToAll({ type: 'js8-log-prefill', ...payload });
  }

  /** Guest Pass refusal, on the same channel a real failure uses. */
  _js8Refuse(ws, reqId) {
    this._sendTo(ws, {
      type: 'js8-send-result',
      ok: false,
      error: 'Guest Pass is receive-only for JS8 — ask the host to send.',
      reqId,
    });
  }

  // WSPR spots — only the LATEST 2-minute batch matters (each cycle replaces
  // the list), so we cache one batch and replay it on reconnect instead of a
  // growing buffer. Mobile renders the host-enriched spots as-is.
  broadcastJtcatWsprSpots(payload) {
    this._jtcatWsprSpots = payload;
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-wspr-spots', ...payload });
  }

  // Authoritative beacon on/off — cached so a (re)connecting client sets its
  // toggle from the host's truth, never optimistically.
  broadcastJtcatWsprBeaconState(state) {
    this._jtcatWsprBeaconState = state;
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-wspr-beacon-state', ...state });
  }

  broadcastJtcatCycle(data) {
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-cycle', ...data });
  }

  /** The active rig's bands ({bands: string[]|null, all}), main.js rigBandsBroadcast. */
  broadcastRigBands(payload) {
    if (this.hasClient()) this._sendToAll({ type: 'rig-bands', bands: payload.bands, all: payload.all });
  }

  broadcastJtcatTxSlotState(state) {
    // Desktop-authoritative TX slot lock (main.js applyJtcatTxSlotLock);
    // connect hydration sends it from settings directly.
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-tx-slot-state', lock: state.lock });
  }

  broadcastJtcatRxGainState(state) {
    // Desktop-authoritative synced RX gain (main.js applyJtcatRxGain). Not
    // cached here — connect hydration sends it from settings directly.
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-rx-gain-state', value: state.value });
  }

  broadcastJtcatTxGainState(state) {
    // Same arrangement for TX power (main.js applyJtcatTxGain, 2026-09-09).
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-tx-gain-state', value: state.value });
  }

  /**
   * Billing (2026-10-14): the owner's subscription state — a trial ending,
   * a failed card, a lapsed grant — to every client of theirs, so the
   * web page and the app can say so with one button. Guest Pass clients
   * are skipped: it is not their account.
   */
  /**
   * The shack's Cloud state for its own devices (ECHOCAT ask 2026-11-21, item 2;
   * capability cloud-state): {signedIn, access: 'trial'|'paid'|'none',
   * trialEndsAt?, tunnel: 'on'|'off'}. In auth-ok as `cloud`, and pushed as
   * cloud-state when it changes. Never to a Guest Pass session: it describes
   * the owner's account.
   */
  setCloudState(state) {
    const next = state && typeof state === 'object' ? state : null;
    if (JSON.stringify(next) === JSON.stringify(this._cloudState || null)) return;
    this._cloudState = next;
    if (!this._wss || !next) return;
    for (const client of this._wss.clients) {
      if (client._passSession || !client._authenticated || client.readyState !== WebSocket.OPEN) continue;
      this._sendTo(client, { type: 'cloud-state', ...next });
    }
  }
  _cloudFor(ws) { return ws && ws._passSession ? undefined : (this._cloudState || undefined); }

  broadcastCloudBilling(payload) {
    if (!this._wss) return;
    const msg = { type: 'cloud-billing-state', subscription: payload && payload.subscription ? payload.subscription : null,
      reason: payload && payload.reason, localQsos: payload && typeof payload.localQsos === 'number' ? payload.localQsos : undefined };
    for (const client of this._wss.clients) {
      if (client._passSession || client.readyState !== WebSocket.OPEN) continue;
      this._sendTo(client, msg);
    }
  }

  /**
   * The shack's Cloud session changed without a client asking: Cloud signed
   * this computer out because it was removed from the account
   * (device_revoked). The same `cloud-status` a `cloud-get-status` answers,
   * pushed to every owner client so its Cloud section shows signed out.
   * Guest Pass clients are skipped: it is not their account.
   */
  broadcastCloudStatus(payload) {
    if (!this._wss) return;
    const msg = { type: 'cloud-status', loggedIn: !!(payload && payload.loggedIn) };
    for (const client of this._wss.clients) {
      if (client._passSession || client.readyState !== WebSocket.OPEN) continue;
      this._sendTo(client, msg);
    }
  }

  broadcastCloudCheckout(payload) {
    if (!this._wss) return;
    const msg = { type: 'cloud-checkout-state', phase: (payload && payload.phase) || 'idle', plan: payload && payload.plan,
      stripeConfigured: payload ? payload.stripeConfigured : undefined };
    for (const client of this._wss.clients) {
      if (client._passSession || client.readyState !== WebSocket.OPEN) continue;
      this._sendTo(client, msg);
    }
  }

  broadcastCwConfig({ wpm }) {
    // Desktop-authoritative synced CW speed (main.js applyCwWpm). Keep our
    // cached wpm + iambic keyer in step and echo cw-config-ack so the phone's
    // CW bar tracks a desktop-side change. Mode is preserved — the phone owns
    // it via its own cw-config, so we hand back the last mode it told us.
    this._cwWpm = wpm;
    if (this._cwKeyer) this._cwKeyer.setWpm(wpm);
    if (this.hasClient()) this._sendToAll({ type: 'cw-config-ack', wpm, mode: this._cwMode });
  }

  broadcastJtcatTxStatus(data) {
    // Cache for reconnect replay — phone falling asleep mid-FT8 used
    // to come back with no idea whether the engine was TXing or RXing
    // until the next cycle boundary up to 15s later. (iOS handoff #1.)
    this._jtcatTxStatus = data;
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-tx-status', ...data });
  }

  // The cache holds the real state; each client gets its own view of it
  // (lib/jtcat-qso-view.js, #807): a client whose hello does not declare
  // 'jtcat-qso-logged' (ECHOCAT phone 1.5.x and older, which toasts "QSO
  // Logged" on the change into '73' / 'cq-rr73') sees that phase only once
  // the QSO is really logged. main.js re-broadcasts after the write.
  broadcastJtcatQsoState(qso) {
    this._jtcatQsoState = qso;
    this._jtcatQsoShown = JtcatQsoView.rememberShown(this._jtcatQsoShown, qso);
    if (!this.hasClient()) return;
    const list = this._openClients();
    if (!list.length) { if (this._client) this._sendJtcatQsoState(this._client, qso); return; }
    for (const c of list) this._sendJtcatQsoState(c, qso);
  }

  _sendJtcatQsoState(ws, qso) {
    const view = JtcatQsoView.qsoStateFor(qso, { knowsLogged: this._hasCap(ws, JtcatQsoView.CAP), shown: this._jtcatQsoShown });
    this._sendTo(ws, { type: 'jtcat-qso-state', ...view });
  }

  // A JTCAT contact was written to the log: who, and the park(s) it was
  // logged at ("at US-1111 and US-2222"; parksNote names any read from the
  // activator's own spot comment, lib/nfer-refs.js). Not cached: it is news.
  // Only to a client whose hello declared the 'jtcat-qso-logged' capability:
  // an older phone build logs an unknown type as unparseable, once per
  // contact. Never to a Guest Pass session: the log is the owner's.
  broadcastJtcatQsoLogged(data) {
    let sent = 0;
    for (const c of this._openClients()) {
      if (c._passSession) continue;
      if (!Array.isArray(c._clientCapabilities) || !c._clientCapabilities.includes('jtcat-qso-logged')) continue;
      this._sendTo(c, { type: 'jtcat-qso-logged', ...data });
      sent++;
    }
    return sent;
  }

  broadcastJtcatAutoCqState(state) {
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-auto-cq-state', ...state });
  }

  // Spot Target state — cached for connect hydration (a reconnecting phone
  // adopts the current banner state silently; toasts only on live pushes).
  // A 'cleared' push drops the cache: no target = nothing to hydrate, the
  // banner's default state is hidden.
  broadcastJtcatSpotTarget(state) {
    this._jtcatSpotTargetState = (state && state.status !== 'cleared') ? state : null;
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-spot-target', ...state });
  }

  // ULTRACAT / Full Auto CQ state — cached so a (re)connecting client learns
  // the current unlock + run state without waiting for the next change.
  broadcastJtcatUltracatState(state) {
    this._jtcatUltracatState = state;
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-ultracat-state', ...state });
  }

  // Chase target — cached so a (re)connecting client re-learns the current tag.
  broadcastJtcatChaseTarget(state) {
    this._jtcatChaseTarget = state;
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-chase-target', ...state });
  }

  broadcastJtcatStatus(data) {
    this._jtcatState = data;
    // When the engine stops, drop the cached decode buffer so a phone
    // reconnecting later doesn't get stale decodes from a previous run
    // replayed as if fresh. (Field names are inconsistent across callers
    // — `running:false` from teardown, `state:'running'` from start —
    // so treat anything that isn't an explicit running signal as stopped.)
    const running = data && (data.running === true || data.state === 'running');
    if (!running) {
      this._jtcatDecodeBuffer.length = 0;
      this._jtcatWsprSpots = null;        // don't replay stale spots after stop
      this._jtcatWsprBeaconState = null;  // beacon is off once the engine stops
      this._jtcatPskTail = '';            // ditto for PSK RX text
      this._jtcatPskMeta = null;
    }
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-status', ...data });
  }

  /** FTx mode hop QSY'd the rig — clients follow the mode + dial. */
  broadcastJtcatModeHopped(payload) {
    if (this.hasClient()) this._sendToAll({ type: 'jtcat-mode-hopped', ...payload });
  }

  broadcastJtcatSpectrum(bins, source) {
    if (!this.hasClient()) return;
    // Waterfall frames are decorative and replaceable — never let them queue
    // behind a congested socket (10 fps into a stalled phone link piles up
    // fast, and everything real then waits behind the backlog). Drop when
    // more than ~two frames' worth is unsent.
    try { if (this._client._socket && this._client.bufferedAmount > 8192) return; } catch {}
    // source: 'engine' (the FT8/JS8 engine's audio) | 'rx' (the radio's RX
    // audio with no engine running, cap 'rx-spectrum').
    this._sendToAll({ type: 'jtcat-spectrum', bins, source: source || 'engine' });
  }

  hasLogClient() { return this.hasClient() && this._openClients().some((c) => !c._passSession); } // the owner's logbook is not a guest's
  hasClient() {
    return !!(this._client && this._client.readyState === WebSocket.OPEN && this._client._authenticated);
  }

  // --- SSTV broadcasts ---

  broadcastSstvRxImage(data) {
    const payload = {
      image: data.base64 || data.dataUrl || '',
      mode: data.mode,
      width: data.width,
      height: data.height,
      timestamp: Date.now(),
      // Where it was heard (the dial when the picture began) and the radio's
      // mode then; filename = its gallery record, for sstv-gallery-set-call etc.
      freqHz: Number.isFinite(data.freqHz) && data.freqHz > 0 ? data.freqHz : null,
      rigMode: typeof data.rigMode === 'string' ? data.rigMode : '',
      filename: data.filename || null,
    };
    if (data.weak) payload.weak = true;
    // Cache the last completed picture for hydration — a phone opening
    // between decodes sees what the idle session last produced instead of
    // a blank pane (Casey 2026-08-09). Cached even with no client
    // connected: the whole point is results accumulated while nobody
    // was watching.
    this._sstvLastImage = payload;
    if (this.hasClient()) this._sendToAll({ type: 'sstv-rx-image', ...payload });
  }

  broadcastSstvTxStatus(data) {
    this._sstvTxStatus = data;
    if (this.hasClient()) this._sendToAll({ type: 'sstv-tx-status', ...data });
  }

  /**
   * A decode ended with no picture (lock lost, or the quality gate threw it
   * away). Clients that saw progress showed "Receiving" with SEND disabled
   * until a picture came, so an abandoned decode left them stuck there, and
   * the cached progress put every client that connected later in the same
   * place (boblk9tc, ECHOCAT Web: "stays locked on receive, I am not able to
   * get the send tab").
   */
  broadcastSstvRxEnded(data) {
    this._sstvProgress = null;
    if (this.hasClient()) this._sendToAll({ type: 'sstv-rx-ended', reason: (data && data.reason) || '' });
  }

  broadcastSstvProgress(data) {
    // Cache only while a decode is running; a finished decode's 100% is
    // stale information the moment the image lands.
    this._sstvProgress = data && data.mode === 'decoding' ? data : null;
    if (this.hasClient()) this._sendToAll({ type: 'sstv-rx-progress', ...data });
  }

  // ─── Activity ("now") feed ──────────────────────────────────────────────

  /** What the station is doing right now — the router for a mobile app
   *  opening into the running activity. Cached + hydrated FIRST. */
  broadcastActivityState(state) {
    this._activityState = state;   // cache = owner truth; shape at send time
    if (this.hasClient()) {
      const a = this._client._passSession ? this._activityForGuest(state) : state;
      this._sendToAll({ type: 'activity-state', ...a });
    }
  }

  /** The WSPR session's accumulated spots (not just the last 2-minute
   *  batch — jtcat-wspr-spots keeps its shipped replace-the-list semantics;
   *  this is the new session-scope feed). */
  broadcastWsprSession(payload) {
    this._wsprSession = payload;
    if (this.hasClient()) this._sendToAll({ type: 'wspr-session', ...payload });
  }

  broadcastSstvWfBins(bins) {
    if (this.hasClient()) this._sendToAll({ type: 'sstv-wf-bins', bins });
  }

  sendSstvGallery(images, requestId, total, error) {
    const msg = { type: 'sstv-gallery', images, requestId, total };
    if (error) msg.error = error;
    if (this.hasClient()) this._sendToAll(msg);
  }

  sendSstvGalleryImage(payload) {
    if (this.hasClient()) this._sendToAll({ type: 'sstv-gallery-image', ...payload });
  }

  // Live compose sync: desktop pushes its current background + text layers so
  // the phone's compose view mirrors what the user built on the desktop.
  broadcastSstvComposeState(state) {
    if (this.hasClient()) this._sendToAll({ type: 'sstv-compose-state', ...state });
  }

  // --- CW Keyer ---

  /**
   * Register the callback that receives raw key events from the iambic keyer.
   * This is the abstraction point for different radio CW implementations.
   * @param {function} callback - receives { down: boolean, timestamp: number }
   */
  setCwKeyerOutput(callback) {
    this._cwKeyerOutput = callback || null;
  }

  /** How long one key-line change took (main.js); joins the playout's per-over line (#244). */
  noteCwKeyLineSetMs(ms) {
    if (this._cwPlayout) this._cwPlayout.noteLineSetMs(ms);
  }

  /**
   * Enable or disable remote CW keying.
   * When enabled, creates an IambicKeyer and wires it to the output callback.
   */
  setCwEnabled(enabled) {
    this._cwEnabled = !!enabled;
    if (enabled) {
      this._initCwKeyer();
    } else {
      this._destroyCwKeyer();
    }
    // Notify connected phone
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'cw-available', enabled: this._cwEnabled });
    }
  }

  /**
   * Tell the phone whether paddle keying actually reaches the radio.
   * Macros and text-send go through different code paths (CI-V 0x17,
   * hamlib send_morse) and stay enabled even when this is false — only
   * the iambic-keyer paddle path is gated by this flag.
   *
   * Used to suppress phone-side local sidetone when desktop has detected
   * that DTR keying isn't working (e.g. Linux cdc_acm rejected TIOCMSET
   * and pyserial fallback couldn't be spawned). Without this, the user
   * hears phantom sidetone with no radio output and assumes POTACAT is
   * broken — confusing per KM4CFT 2026-04-29.
   */
  setCwPaddleAvailable(available, reason) {
    this._cwPaddleAvailable = !!available;
    this._cwPaddleUnavailableReason = available ? null : (reason || null);
    // Unavailable ends any keying in progress. The client stops its own
    // sidetone on this message and sends no release, so a keyer left running
    // here kept the radio keyed with nothing to stop it (LZ3AW, 1.10.25).
    if (!available) this._releaseCwPaddle();
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({
        type: 'cw-paddle-available',
        available: this._cwPaddleAvailable,
        reason: this._cwPaddleUnavailableReason,
      });
    }
  }

  _initCwKeyer() {
    this._destroyCwKeyer();
    this._cwKeyer = new IambicKeyer();
    this._cwKeyer.setWpm(this._cwWpm);
    this._cwKeyer.setMode(this._cwMode);
    this._cwKeyer.setSwapPaddles(!!this._cwSwapPaddles);

    this._cwKeyer.on('key', (evt) => {
      // Keying proves the contact is still held. Clients that send hold
      // keepalives re-arm the watchdog themselves and keep its strict
      // window; everyone else is kept on the air from here (see
      // _armCwPaddleWatchdog).
      if (this._cwPaddleWatchdog && !this._cwPaddleHoldAware) this._armCwPaddleWatchdog();
      this._emitCwKey(evt);
    });

    this._cwPlayout = new CwKeyPlayout({
      output: (evt) => this._emitCwKey(evt),
      log: (line) => this.emit('log', line),
    });
  }

  /** One key edge to the radio, from the shack keyer or the cw-key playout. */
  _emitCwKey(evt) {
    // Track last key direction so the watchdog can avoid sending a
    // redundant key-up to the radio when it's already in RX. The previous
    // unconditional force key-up was hitting the rig's CW key line a
    // second time and resetting the BK-IN timer (~+1.5 s extra delay
    // perceived as a 4 s break-in by KM4CFT).
    this._lastCwKeyDown = !!evt.down;
    this._cwKeyDown = !!evt.down;
    if (evt.down) this._cwLastKeyAt = Date.now();
    // Forward to radio via output callback
    if (this._cwKeyerOutput) {
      this._cwKeyerOutput(evt);
    }
    // Send cw-state back to phone for sidetone indicator
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'cw-state', keying: evt.down });
    }
  }

  /**
   * Force a paddle release if the client's key-up never arrives (an Android
   * Bluetooth MIDI note-off, or a browser tab killed mid-press).
   *
   * It fires 1.5 s after the last paddle message — and until 2026-09-19 that
   * was the ONLY thing that re-armed it. A held paddle sends exactly one
   * message: press. The keyer then generates elements on its own, so a
   * squeeze, a long dah, or a steady string of dits went quiet a second and a
   * half in, mid-character, and only a fresh press revived it — LZ3AW's
   * TinyMidi paddle "stops transmitting after a few seconds", which survived
   * the 1.10.18 fix because that one addressed the link watchdog instead.
   *
   * A client that repeats a held contact (hold keepalive) re-arms this the
   * honest way and keeps the strict 1.5 s guarantee. A client that does not
   * (the native app, an older build) re-arms it from the keyer's own key
   * events instead: the keyer only emits while a contact is genuinely held,
   * so keying survives, and a lost key-up is still caught — by the keyer's
   * own 10 s maximum-streak stop (lib/keyer.js), after which no more key
   * events arrive and this fires 1.5 s later.
   */
  _armCwPaddleWatchdog() {
    if (this._cwPaddleWatchdog) clearTimeout(this._cwPaddleWatchdog);
    this._cwPaddleWatchdog = setTimeout(() => this._releaseCwPaddle(), 1500);
  }

  /** Release both contacts, stop the keyer, and key the radio up. */
  _releaseCwPaddle() {
    if (this._cwPaddleWatchdog) { clearTimeout(this._cwPaddleWatchdog); this._cwPaddleWatchdog = null; }
    if (this._cwKeyer) {
      this._cwKeyer.paddleDit(false);
      this._cwKeyer.paddleDah(false);
      this._cwKeyer.stop();
    }
    if (this._cwPlayout) this._cwPlayout.stop();
    // Only fire a redundant key-up at the radio if we actually emitted a
    // key-down without a matching key-up. stop() above will emit one if
    // state was non-IDLE, so this only kicks in when stop()'s internal
    // check missed something. (Unconditional key-ups hit the CW key line a
    // second time and reset the rig's BK-IN timer — KM4CFT 2026-04-23.)
    if (this._cwKeyerOutput && this._lastCwKeyDown) {
      this._cwKeyerOutput({ down: false, timestamp: Date.now() });
      this._lastCwKeyDown = false;
    }
    // Let the phone update its sidetone / key indicator too.
    if (this._client && this._client.readyState === WebSocket.OPEN) {
      this._sendToAll({ type: 'cw-state', keying: false });
    }
  }

  _destroyCwKeyer() {
    if (this._cwPaddleWatchdog) { clearTimeout(this._cwPaddleWatchdog); this._cwPaddleWatchdog = null; }
    if (this._cwPlayout) { this._cwPlayout.stop(); this._cwPlayout = null; }
    if (this._cwKeyer) {
      this._cwKeyer.stop();
      this._cwKeyer.removeAllListeners();
      this._cwKeyer = null;
    }
  }

  // --- Helpers ---

  _sendTo(ws, obj) {
    if (ws && (ws._left || (ws._passSession && !isForGuest(obj && obj.type)))) return; // closing, or the owner's logbook
    let wire;
    try { wire = JSON.stringify(obj); }
    catch { return; }
    const bytes = wire.length;
    const type = (obj && obj.type) || 'unknown';

    // Per-message diagnostic for the initial-state push window. Walt KK4DF
    // 2026-05-14: client closes with code=1009 mid-burst, the after-the-
    // fact _logInitialPayloadSizes() summary either fires after the close
    // handler races ahead or runs but doesn't surface the offender (e.g.
    // pre-v1.5.20 builds didn't include auth-ok in the summary). Logging
    // each send inline gives us the offender unambiguously — the last
    // `push msg=...` line before `WS close: code=1009` is the message
    // that tripped the iOS receive cap. Limit to the first 2s post-
    // connect so steady-state traffic (spot batches, status pushes, jtcat
    // decode batches) doesn't flood the verbose log.
    //
    // Routed via emit('log') so it lands in the user-visible CAT log (not
    // just stdout) — Walt's 2026-06-08 follow-up showed his copy/paste of
    // the CAT log had `WS close: code=1009` but no push lines because the
    // earlier `console.log` only surfaced in dev console. emit('log')
    // already prefixes "[Echo CAT] " at main.js:6360, so don't double-add.
    //
    // High-rate streams are EXCLUDED from that window even though they fall
    // inside it. The bridge's TX peak meter pushes ~33/sec and WebRTC signalling
    // fires a candidate at a time, so a single connect burns ~100 log lines on
    // traffic that can never be a 1009 offender (tx-meter is 29-51 bytes). The
    // ring holds 600 lines, so three reconnects — routine on iOS, which drops
    // the socket on backgrounding — evicted every line of real CAT history
    // before the operator could report anything. KQ4DX 2026-08-10: a bug report
    // whose entire desktop log was tx-meter pushes and memory stats, with the
    // actual fault (a rig never reporting its mode) scrolled away hours earlier.
    // Keep them out of the ring; the size warnings below still apply to every
    // message type, so nothing large can hide here.
    const now = Date.now();
    if (!ws._connectedAtMs) ws._connectedAtMs = now;
    // #776: the line also names the message's five largest fields in KB
    // (auth-ok's settings split by key), so a slow connect over Cloud shows
    // what to trim. Connect window only, like the line itself.
    if (now - ws._connectedAtMs < 2000 && !RemoteServer.PUSH_LOG_EXCLUDED.has(type)) {
      this.emit('log', PayloadFieldSizes.formatPushSizeLine(type, bytes, obj));
    }
    // Two-tier warning so the operator can tell "concerning" from "definitely
    // breaking iOS." 256 KB catches runaway settings (sstvTemplates with
    // imported large image, remoteCwMacros that ballooned, coalesced batches
    // that should be chunked). 8 MiB is the critical line — even with iOS
    // build 27's 32 MiB WS receive cap, a single message that close to the
    // ceiling is almost certainly the 1009 culprit (WS frame overhead +
    // base64 encoding can push the wire size another 35% past the JSON
    // length). Both warnings always fire regardless of timing window.
    if (bytes > 8 * 1024 * 1024) {
      this.emit('log', `CRITICAL WS payload: msg=${type} bytes=${bytes} (>8MiB) — almost certainly the iOS 1009 trigger; cap or chunk this message type`);
    } else if (bytes > 256 * 1024) {
      this.emit('log', `LARGE WS payload: msg=${type} bytes=${bytes} — likely 1009 trigger on iOS`);
    }

    try { ws.send(wire); }
    catch {}
  }

  static generateToken() {
    // No look-alike characters (lib/echocat-token.js): a 5 read as an S.
    return EchocatToken.generateToken();
  }

  // Filter out interfaces that exist only on this host and can't be
  // reached by another device on the network. K3SBP 2026-05-05 had
  // Hyper-V's Default Switch (192.168.126.x) and a WSL2 vEthernet
  // (172.28.48.x) appearing in the ECHOCAT IP list — neither is a
  // routable target for a phone. Match by interface name first, then
  // by MAC OUI as a backup (virtual NICs use vendor-assigned OUI
  // Is this socket source address a genuine same-LAN peer (RFC1918)?
  // Used to scope the tap-to-pair tunnel gate: traffic arriving through
  // the Cloud Tunnel always reaches us from LOOPBACK (cloudflared's
  // local proxy), so an internet attacker can never present a private
  // LAN source address. Loopback is deliberately NOT private here for
  // that reason. CGNAT/Tailscale (100.64/10) is excluded too — mDNS
  // discovery doesn't cross the tailnet, so a tap-to-pair from there
  // is not a flow we recognize. K3SBP 2026-06-12.
  // Tailscale's CGNAT range (100.64/10). A SOCKET whose source is in this
  // range reached us over the tailnet interface: tunnel traffic always
  // arrives from loopback (cloudflared's local proxy), so a public visitor —
  // even one behind their own carrier-grade NAT — can never present one of
  // these to us directly.
  static _isTailnetAddress(addr) {
    let ip = String(addr || '');
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return false;
    const [a, b] = [parseInt(m[1], 10), parseInt(m[2], 10)];
    return a === 100 && b >= 64 && b <= 127;
  }

  /**
   * The peers tap-to-pair will raise an Approve modal for: same LAN, or the
   * operator's own tailnet.
   *
   * The tailnet half is LZ3AW's item 11, "ECHOCAT Tailscale pairing from
   * external network not work". The gate asked _isPrivateLanAddress, which
   * excludes 100.64/10 on the reasoning that mDNS discovery doesn't cross the
   * tailnet — true, but tap-to-pair does not need mDNS: the phone already has
   * the host (that is how it got here), and pairing over the tailnet is the
   * whole point of running one. So a Tailscale peer was told "Tap-to-pair
   * only works from your home network" whenever the Cloud Tunnel was on.
   *
   * This is not a loosening of the trust model. Everything the original gate
   * defends against still holds: a stranger on the internet reaches us only
   * through cloudflared, i.e. from LOOPBACK, which is not trusted here and
   * never has been. A device on the tailnet is one the operator's own
   * Tailscale ACLs let in — and the 60-second human Approve on the desktop
   * remains the actual trust decision, unchanged.
   *
   * Calls go through RemoteServer.* rather than a captured reference so the
   * gate tests can steer the source classification.
   */
  static _isTrustedPeerAddress(addr) {
    return RemoteServer._isPrivateLanAddress(addr) || RemoteServer._isTailnetAddress(addr);
  }

  static _isPrivateLanAddress(addr) {
    let ip = String(addr || '');
    if (ip.startsWith('::ffff:')) ip = ip.slice(7); // IPv6-mapped IPv4
    const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return false; // IPv6 LAN sources are out of scope for now
    const [a, b] = [parseInt(m[1], 10), parseInt(m[2], 10)];
    if (a === 10) return true;                    // 10/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
    if (a === 192 && b === 168) return true;      // 192.168/16
    return false;                                  // incl. 127/8, 100.64/10
  }

  /**
   * Did this HTTP request arrive over the Cloud Tunnel (i.e. from the
   * public internet), as opposed to a direct LAN / Tailscale / local
   * connection? Used to gate the public stub: the goal is that ANYONE
   * on the LAN or the tailnet gets the real ECHOCAT web UI, and only
   * public visitors hitting <callsign>.potacat.com get the stub.
   *
   * Primary signal: the Cloudflare edge stamps every proxied request
   * with Cf-Connecting-Ip / Cf-Ray and cloudflared forwards them — a
   * direct connection never carries these. (Before 2026-06-13 the gate
   * fired on `_tunnelExposed` alone, so enabling the Cloud Tunnel ALSO
   * stubbed the plain LAN/Tailscale web URL — the free path for users
   * who don't pay for the app or cloud. Regression report 2026-06-13.)
   *
   * Also treat a plainly-public IPv4 source as tunnel/public (a manual
   * router port-forward the tunnel didn't create). Loopback, RFC1918,
   * Tailscale CGNAT (100.64/10) and link-local sources are direct. IPv6
   * sources are not classified here (the 'lan' listener binds 0.0.0.0, so
   * none arrive today); the tailnet's fd7a:115c:a1e0::/48 would count as
   * direct.
   *
   * What a public source gets: with the Cloud Tunnel on, the tunnel gate
   * (cookie or token). With the tunnel off, WebGate.publicDirectMode: the
   * token screen when an ECHOCAT token is set, otherwise HTTP 403 and a
   * refused upgrade. (Until 2026-11-22 the tunnel-off case fell through to
   * local-trust auto-auth, although this comment said the token was
   * still required.)
   *
   * A Host of potacat.com or *.potacat.com (the Cloud Tunnel's names;
   * cloudflared keeps the Host the visitor dialled) is tunnel traffic too,
   * with or without Cloudflare's headers: a tunnel hop that lost them fails
   * closed instead of looking like this PC (K3SBP 2026-11-26; launcher.js
   * isTunnelRequest has the same rule).
   */
  static _isTunnelOrPublicRequest(headers, remoteAddress) {
    if (headers && (headers['cf-ray'] || headers['cf-connecting-ip'])) return true;
    if (headers && WebGate.isTunnelHostname(headers.host)) return true;
    let ip = String(remoteAddress || '');
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return false; // ::1, IPv6 LAN, or unknown — not a clear public source
    const a = parseInt(m[1], 10), b = parseInt(m[2], 10);
    if (a === 127) return false;                        // loopback
    if (a === 10) return false;                         // 10/8
    if (a === 172 && b >= 16 && b <= 31) return false;  // 172.16/12
    if (a === 192 && b === 168) return false;           // 192.168/16
    if (a === 100 && b >= 64 && b <= 127) return false; // Tailscale CGNAT 100.64/10
    if (a === 169 && b === 254) return false;           // link-local
    return true;                                         // public IPv4 reaching us directly
  }

  // ranges). Tailscale stays — its 100.x is intentionally routable.
  // VPN overlay adapters (ZeroTier/Hamachi/WireGuard/OpenVPN/...). These look
  // like ordinary private IPv4 interfaces and CAN own a default route (ZeroTier
  // "allow default route override" — common in Icom RS-BA1 remote setups), so
  // the routed-address backstop won't catch them. K6RBJ's QR advertised his
  // ZeroTier IP as "the LAN" and no phone could reach it (2026-06-12). Windows
  // names them "ZeroTier One [nwid]" / "Hamachi"; Linux uses zt<hash>. Always
  // dropped, regardless of routing.
  static _isVpnOverlay(name) {
    const lname = (name || '').toLowerCase();
    return /zerotier|^zt[a-z0-9]|hamachi|wireguard|wintun|openvpn|nordlynx|^tap|^tun\d/.test(lname);
  }

  // Hypervisor adapters (Hyper-V vEthernet, WSL, VMware, VirtualBox, Parallels,
  // Docker) by interface name or MAC OUI. NOTE: a Hyper-V EXTERNAL virtual
  // switch is bridged to the physical NIC and carries the host's real LAN IP +
  // default route — it must NOT be blanket-dropped. So callers only use this as
  // a fallback when the routing table is unavailable; on Windows the route-owner
  // check distinguishes a bridged External switch (kept) from the internal/NAT
  // Default switch (dropped). (Don K4PEZ: physical Ethernet bridged to a Hyper-V
  // external vSwitch showed "No local network detected".)
  static _isHypervisorAdapter(name, mac) {
    const lname = (name || '').toLowerCase();
    if (/vethernet|hyper-?v|wsl|virtualbox|vbox|vmware|vmnet|parallels|docker/.test(lname)) {
      return true;
    }
    if (mac) {
      const oui = mac.toLowerCase().replace(/[:-]/g, '').slice(0, 6);
      // 00155d = Microsoft Hyper-V, 005056/000c29 = VMware,
      // 080027 = VirtualBox, 001c42 = Parallels
      if (['00155d', '005056', '000c29', '080027', '001c42'].includes(oui)) {
        return true;
      }
    }
    return false;
  }

  // On Windows, list IPv4 addresses that own a default route. An
  // interface without a default route can't reach anything off this
  // host (Hyper-V Default Switch, USB tethering devices that haven't
  // been plugged in, ad-hoc adapters), so it's not a valid pair
  // target. Returns null on non-Windows or when the probe fails;
  // callers fall back to name/MAC filtering.
  //
  // Uses `route print -4 0.0.0.0` because it's ~80x faster than the
  // PowerShell Get-NetIPConfiguration equivalent (50ms vs 4s on a
  // typical machine — PS startup dominates). Output format:
  //   Network Destination   Netmask   Gateway   Interface   Metric
  //         0.0.0.0       0.0.0.0   192.168.1.1  192.168.1.42   25
  // We pull the 4th column (Interface, the local IP that owns the
  // route).
  //
  // Cached for 30s to keep cost off the hot path.
  static _getRoutedAddresses() {
    if (process.platform !== 'win32') return null;
    if (RemoteServer._gwCache && (Date.now() - RemoteServer._gwCacheTime) < 30000) {
      return RemoteServer._gwCache;
    }
    try {
      const { execSync } = require('child_process');
      const out = execSync('route print -4 0.0.0.0', { timeout: 3000, encoding: 'utf-8' });
      const ips = new Set();
      for (const line of out.split(/\r?\n/)) {
        const m = line.trim().match(/^0\.0\.0\.0\s+0\.0\.0\.0\s+\S+\s+(\d+\.\d+\.\d+\.\d+)/);
        if (m) ips.add(m[1]);
      }
      RemoteServer._gwCache = ips;
      RemoteServer._gwCacheTime = Date.now();
      return ips;
    } catch {
      RemoteServer._gwCache = null;
      return null;
    }
  }

  /**
   * The LAN address to ADVERTISE to clients, from a getLocalIPs() list.
   *
   * getLocalIPs() deliberately sorts TAILSCALE FIRST (the tailnet leg is the
   * whole reason it survives the routing filter), so `ips[0]` is the 100.x
   * overlay address on any Tailscale-equipped desktop. Anything that means
   * "the address a phone on the same WiFi should dial" must therefore pick
   * the first NON-tailscale entry, and must return EMPTY rather than fall
   * back to the overlay: the tailnet leg has its own fields (tsHost/tsIp),
   * and a tailnet address delivered as the LAN address makes the client's
   * LAN attempt fail against an unreachable overlay and silently promote
   * cloud (K6RBJ 2026-08-26 — "always says Cloud connected, even at home on
   * wifi", desktop Tailscale DISCONNECTED, its adapter address still first
   * in the list). The pairing QR learned this in June (HI3NLER) and the
   * cloud heartbeat did not; one definition so they cannot drift again.
   */
  static lanAddress(ips) {
    const list = ips || RemoteServer.getLocalIPs();
    if (!Array.isArray(list)) return '';
    const lan = list.find((ip) => ip && !ip.tailscale && ip.address);
    return lan ? lan.address : '';
  }

  static getLocalIPs() {
    const interfaces = os.networkInterfaces();
    const ips = [];
    // Try to get Tailscale MagicDNS hostname via the shared probe
    // (handles macOS PATH quirks / app-bundle binary location).
    const ts = tailscaleStatus();
    const tailscaleHostname = ts ? ts.hostname : null;

    const routedIPs = RemoteServer._getRoutedAddresses();

    for (const [name, addrs] of Object.entries(interfaces)) {
      for (const addr of addrs) {
        if (addr.family !== 'IPv4' || addr.internal) continue;
        const isTailscale = addr.address.startsWith('100.');
        // Don't filter Tailscale even though it has no default route —
        // it's the whole point of being there.
        if (!isTailscale) {
          // VPN overlays are always dropped — they can falsely own a default
          // route, so the routing check below can't be trusted for them.
          if (RemoteServer._isVpnOverlay(name)) continue;
          if (routedIPs) {
            // Windows: trust the routing table. Owning a default route means the
            // adapter actually reaches the LAN — true for a Hyper-V EXTERNAL
            // switch bridged to the physical NIC (Don K4PEZ), false for the
            // internal/NAT Default switch, VMware host-only, and phantom NICs
            // (K3SBP 2026-05-05: "Ethernet 6" USB NCM, 192.168.126.11, no
            // gateway). This one check supersedes the name/MAC heuristic.
            if (!routedIPs.has(addr.address)) continue;
          } else {
            // No routing table (non-Windows or probe failed): fall back to the
            // name/MAC hypervisor heuristic so Docker/VMware bridges still drop.
            if (RemoteServer._isHypervisorAdapter(name, addr.mac)) continue;
          }
        }
        ips.push({
          name,
          address: addr.address,
          tailscale: isTailscale,
          tailscaleHostname: isTailscale ? tailscaleHostname : null,
        });
      }
    }
    // Tailscale IPs first
    ips.sort((a, b) => (b.tailscale ? 1 : 0) - (a.tailscale ? 1 : 0));
    return ips;
  }
}

module.exports = {
  RemoteServer,
  getOrCreateTlsCert, // exported for the cert-san-policy integration tests
  tailscaleStatus,
  refreshTailscaleStatus,
  tailscaleProbeState,
  tailnetIpFromInterfaces,
  tailscaleExecOptions,
  summarizeTailscaleProbe,
  describeTailscaleFallback,
  loginShellFor,
  parseCommandV,
  tailscaleCandidates,
  classifyTailscaleStatus,
  probeTailscale,
  describeTailscaleNotReady,
  issueTailscaleCert,
  describeTailscaleCertError,
  tailscaleCertRenewalDue,
  renewTailscaleCertIfDue,
  loadCachedTailscaleCert,
  _resetTailscaleProbeForTests,
  _derInt: derInt, // test/tls-der-int-test.js
};
