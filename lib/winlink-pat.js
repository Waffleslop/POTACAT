// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// Winlink via Pat — process helpers and wire parsers (pure, unit-tested).
//
// Pat (https://github.com/la5nta/pat, MIT, LA5NTA) is the Winlink client.
// POTACAT runs it as a SEPARATE PROCESS ("pat http") per operator profile and
// talks to it only over its local HTTP JSON API and /ws websocket — never
// linked, never a B2F implementation of our own (Casey, 2026-10-22).
//
// Pat's HTTP API has NO authentication, so it is only ever bound to 127.0.0.1
// on a port POTACAT chooses. For radio sessions Pat does the Winlink protocol
// and the modem (ARDOP / Mercury / VARA) does the audio; PTT and QSY come back
// into POTACAT through the loopback rigctld shim (lib/rigctld-server.js) that
// the config below points Pat's hamlib_rigs at.
//
// Operating rules this module enforces by construction (Part 97 — a client
// station needs its control operator present):
//   - buildPatArgs never passes --listen and never --send-only;
//     buildPatConfig always writes listen: [] and schedule: {}.
//   - Pat listens only when the listening policy says so (Casey, 2026-12-08:
//     "Answer Winlink calls when idle", per rig, off by default). That one path
//     adds --listen ardop, through lib/winlink-auto-control.js patListenArgs,
//     and only for a channel that passes its 47 CFR 97.221 check; main.js
//     winlinkListenPat is its only caller (test/winlink-listen-guard-test.js).
//     Every other Pat is a client.
//   - RF connects are started only by an operator's Connect (main.js); the
//     telnet auto-check is internet-only.
//
// Wire facts are from Pat v1.0.0's source (api/api.go, api/mailbox.go,
// api/types, api/wshub.go, app/rmslist.go, app/freq.go, cfg/config.go):
//   - /ws frames are objects with ONE key: Status, Progress, Notification,
//     Prompt, PromptAbort, UpdateMailbox, Ping, LogLine (or {MyCall} first).
//     A Ping must be answered {"Pong":true} or Pat drops the socket after
//     4 min + 10 s. A prompt is answered {"prompt_response":{id,value}}.
//   - An RMS entry's `url` already carries the DIAL frequency (centre −
//     1500 Hz for ARDOP/VARA, app/freq.go Dial()), so a gateway connect uses
//     that URL verbatim; Pat QSYs before and QSXes back after the session.

'use strict';

const { freqToBand } = require('./bands');

const PAT_DEFAULTS = Object.freeze({
  httpPortRange: [8590, 8599],
  shimPortRange: [4540, 4549],
  ardopPort: 8515,
  varaPort: 8300,
  varaFmPort: 8310,
  ardopBw: 500,
  agwPort: 8010,
  varaBw: 2300,
  telnetAlias: 'telnet://{mycall}:CMSTelnet@cms.winlink.org:8772/wl2k',
  // POTACAT's hosted VOACAP (cloud handoff 2026-10-23): Pat POSTs a VOACAP
  // input deck to <base>/predict and reads the output file back, exactly as it
  // would run a local voacapl. Nothing to install for the operator.
  predictionUrl: 'https://api.potacat.com/v1/voacap',
});

/**
 * Pat's propagation engine for this launch. Pat ranks gateways by predicted
 * link quality only when it has an engine; with none the list is by distance.
 * A VOACAP the operator installed themselves (c:\itshfbc on Windows, voacapl
 * elsewhere) is used as-is; everyone else gets POTACAT's hosted one; off =
 * Pat's 'disabled' (distance only, no request leaves the machine).
 */
function predictionConfig({ enabled = true, localVoacap = false, serviceUrl = '', serviceUp = true } = {}) {
  if (!enabled) return { engine: 'disabled' };
  if (localVoacap) return { engine: 'voacap' };
  if (serviceUp === false) return { engine: 'disabled' }; // checked and not there (#278): nearest first, no request per gateway
  const url = String(serviceUrl || '').trim().replace(/\/+$/, '') || PAT_DEFAULTS.predictionUrl;
  return { engine: 'voacap-api', voacap_api: { base_url: url } };
}

/**
 * One word for Pat's 0–100 link-quality index, the same on every surface.
 * Pat's index weights VOACAP reliability (≥ 85 % is the knee) and SNR; above
 * 65 the path is open with margin, under 35 it is marginal or closed now.
 */
function qualityWord(q) {
  if (q === null || q === undefined || q === '') return null;
  const n = Number(q);
  if (!Number.isFinite(n)) return null;
  return n >= 65 ? 'Good' : n >= 35 ? 'Fair' : 'Poor';
}

/**
 * The hosted engine's answer to GET <base>/version (Pat's own check of the
 * same endpoint), as what POTACAT does about it. A service that does not
 * answer 200 is left out of Pat's config for this run: Pat would otherwise
 * ask it once per gateway (1256 failed requests and 34 s for one VARA HF
 * list, #278) and still list them nearest first.
 * @returns {{use:boolean, why:string}}
 */
function voacapServiceVerdict({ status, error } = {}) {
  if (status === 200) return { use: true, why: '' };
  if (status) return { use: false, why: `it answered HTTP ${status}` };
  return { use: false, why: error ? `it could not be reached (${String(error).slice(0, 80)})` : 'it did not answer' };
}

/** The one line under the gateway list that says how it is ordered. */
/**
 * Is this a gateway-list error from Pat failing to parse its own cached list
 * (Go's encoding/json messages)? The cache is rewritten in place, so a torn
 * write leaves it unparseable for good; main.js re-downloads it once.
 */
function isCorruptCacheError(message) {
  const m = String(message || '');
  return /invalid character .* (after|in|looking for)|unexpected end of JSON input|cannot unmarshal|unexpected EOF/i.test(m);
}

/** @param {{ predicted?: boolean, count?: number, hf?: boolean }} [o] */
function rankingNote({ predicted, count, hf = true } = {}) {
  if (!count) return '';
  if (predicted) return 'Best predicted path first, for right now';
  return hf ? 'Nearest first. No propagation prediction came back.' : 'Nearest first';
}

/** The radio transports POTACAT offers, in display order. */
const WINLINK_MODES = Object.freeze(['telnet', 'ardop', 'packet', 'mercury', 'vara', 'varafm']);

/** Platform-correct Pat executable name. */
function patBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'pat.exe' : 'pat';
}

/**
 * Ordered candidate locations for the Pat binary (most specific first). The
 * bare name (PATH) is NOT included — findPat() falls back to it last, like
 * findRigctld()/findMercury().
 * @param {{ settings?: any, isPackaged?: boolean, resourcesPath?: string, appDir?: string, platform?: string }} [o]
 */
function patPathCandidates({ settings, isPackaged, resourcesPath, appDir, platform = process.platform } = {}) {
  const bin = patBinaryName(platform);
  const isWin = platform === 'win32';
  const sep = isWin ? '\\' : '/';
  const join = (...parts) => parts.join(sep);
  const out = [];
  if (settings && settings.winlinkPatPath) out.push(settings.winlinkPatPath);
  if (isPackaged && resourcesPath) out.push(join(resourcesPath, 'bin', bin));
  else if (appDir) out.push(join(appDir, 'assets', 'pat', bin));
  if (isWin) {
    out.push('C:\\Program Files\\pat\\pat.exe', 'C:\\Program Files (x86)\\pat\\pat.exe');
  } else {
    out.push('/usr/bin/pat', '/usr/local/bin/pat', '/opt/homebrew/bin/pat');
  }
  return out;
}

/**
 * CLI args for `pat http`. Every path is POTACAT's (per operator profile), so
 * two operators on one PC never share a mailbox. Never --listen (only the
 * listening policy adds it, see header), never --send-only.
 */
function buildPatArgs({ configPath, mboxDir, logPath, eventLogPath, formsDir } = {}) {
  const args = [];
  if (configPath) args.push('--config', configPath);
  if (mboxDir) args.push('--mbox', mboxDir);
  if (logPath) args.push('--log', logPath);
  if (eventLogPath) args.push('--event-log', eventLogPath);
  if (formsDir) args.push('--forms', formsDir);
  args.push('http');
  return args;
}

// ── the ARDOP link timeout (#425) ────────────────────────────────────────────
// Upstream Pat sets the modem's ARQTIMEOUT to 90 s every time it opens the
// modem and has no setting for it. POTACAT's build of Pat
// (third_party/pat/potacat-arq-timeout.patch) reads this variable when it
// opens the modem and, for a whole number from 30 to 240, sets the timeout
// again to that value. POTACAT offers 90 (upstream's) to 180 and starts at
// 120, ardopcf's own default. A Pat without the patch (the operator's own
// copy) ignores the variable and stays at 90; the session summary says which
// value the modem was really given (lib/winlink-diag.js reads it from the
// modem's log).
const ARDOP_ARQ_TIMEOUT = Object.freeze({ env: 'POTACAT_ARDOP_ARQ_TIMEOUT', def: 120, min: 90, max: 180, upstream: 90 });

/** The setting as whole seconds: the default when unset or not a number, otherwise held to 90..180. */
function ardopArqTimeoutS(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return ARDOP_ARQ_TIMEOUT.def;
  const n = Number(v);
  if (!Number.isFinite(n)) return ARDOP_ARQ_TIMEOUT.def;
  return Math.min(ARDOP_ARQ_TIMEOUT.max, Math.max(ARDOP_ARQ_TIMEOUT.min, Math.round(n)));
}

/** The environment Pat is started with: the caller's, plus the ARDOP link timeout. */
function patSpawnEnv(baseEnv, { arqTimeoutS } = {}) {
  return { ...(baseEnv || {}), [ARDOP_ARQ_TIMEOUT.env]: String(ardopArqTimeoutS(arqTimeoutS)) };
}

function _int(v, fallback) {
  const n = parseInt(v, 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Maidenhead to the 6 characters Pat accepts as a locator. */
function patLocator(grid) {
  const g = String(grid || '').trim();
  return /^[A-Ra-r]{2}\d{2}([A-Xa-x]{2})?/.test(g) ? g.slice(0, 6) : '';
}

// ── Mercury gateways: only when the operator has chosen Mercury ──────────────
// Winlink lists a gateway that runs Mercury as a VARA channel with service
// code MERCURY. Mercury phase 0 (docs/mercury-phase0-tester-guide.md): the
// tester runs Mercury in VARA HF's place, so "chosen" is Use VARA HF on plus
// "The modem on this port is Mercury (experimental)" ticked (Casey 2026-11-22:
// MERCURY-tagged gateways show only when the operator has chosen Mercury).

/** Use VARA HF on (the old hidden winlinkShowVara counts) and the Mercury box ticked. */
function mercuryChosen(s) {
  s = s || {};
  const varaHf = s.enableVaraHf != null ? s.enableVaraHf === true : s.winlinkShowVara === true;
  return varaHf && s.winlinkVaraIsMercury === true;
}

// ── Other service codes (docs/winlink-custom-gateways-plan.md 2.2) ──────────
// A club or group that keeps its gateways off the public list gives its
// members a code; Winlink lists those gateways only to a client that asks for
// it. Settings > Station > Winlink, "Other service codes" (winlinkServiceCodes).
// PUBLIC is always asked for; MERCURY follows the Mercury box, never the field.
const SERVICE_CODE_MAX_LEN = 20;
const SERVICE_CODES_MAX = 10;

/**
 * The operator's codes from the field: upper-cased, split on commas or
 * spaces, letters, digits and hyphen only, at most 20 characters, duplicates
 * removed, at most 10. PUBLIC and MERCURY are left out (always first / the
 * Mercury box decides). Anything else is dropped, never repaired.
 */
function normalizeServiceCodes(text) {
  const raw = Array.isArray(text) ? text.join(' ') : String(text == null ? '' : text);
  const out = [];
  for (const tok of raw.toUpperCase().split(/[\s,;]+/)) {
    if (!tok || tok.length > SERVICE_CODE_MAX_LEN || !/^[A-Z0-9-]+$/.test(tok)) continue;
    if (tok === 'PUBLIC' || tok === 'MERCURY' || out.includes(tok)) continue;
    out.push(tok);
    if (out.length >= SERVICE_CODES_MAX) break;
  }
  return out;
}

/** What Settings saves (and shows again): the normalised codes, one space between. */
function serviceCodesText(text) {
  return normalizeServiceCodes(text).join(' ');
}

/**
 * The service codes Pat downloads: PUBLIC first, then the operator's own
 * codes, then MERCURY when Mercury is chosen. Neither: PUBLIC only, as before.
 */
function patServiceCodes({ mercury = false, extra = '' } = {}) {
  return ['PUBLIC', ...normalizeServiceCodes(extra), ...(mercury ? ['MERCURY'] : [])];
}

/**
 * The rows a mode's list shows. Chosen: the VARA HF list is the MERCURY
 * gateways only (a Mercury modem cannot talk to a VARA gateway). Every other
 * list, and every list when not chosen, has no MERCURY row, even one from a
 * list Pat downloaded earlier.
 * @param {any[]} list
 * @param {{ mode?: string, mercury?: boolean }} [o]
 */
function gatewaysForChoice(list, { mode, mercury = false } = {}) {
  if (!Array.isArray(list)) return [];
  const isMercury = (g) => g && g.serviceCode === 'MERCURY';
  if (mercury && (mode === 'vara' || mode === 'mercury')) return list.filter(isMercury);
  return list.filter((g) => !isMercury(g));
}

// ── Gateways that need their own modem ───────────────────────────────────────
// Winlink lists a gateway that runs a community-built modem under a standard
// mode (VARA, VARA FM, ARDOP, Packet); only its service code says which modem
// it really runs, and a standard ARDOP, VARA or packet modem cannot connect to
// it. These codes are the known ones; source: https://rmsradar.ku0hn.radio/clients.html
// (checked 2026-11-22 against Winlink's gateway list). MERCURY is not here: it
// has its own rule (gatewaysForChoice). Any other code, including one the
// operator typed in Other service codes, is an ordinary gateway list.
const OWN_MODEM_CODES = ['DATA2G', 'MODEM73', 'VARDEFM', 'IONHF'];

/**
 * The list a mode shows, with gateways that need their own modem moved after
 * the standard ones (grouped by code, Pat's order kept inside each group) and
 * marked `ownModem: '<code>'`. Connect stays allowed: the operator decides. A
 * row with no code (an unpatched Pat) or any other code is left as it was.
 */
function groupOwnModemGateways(list) {
  if (!Array.isArray(list)) return [];
  const standard = [];
  const groups = new Map();
  for (const g of list) {
    const code = g && OWN_MODEM_CODES.includes(g.serviceCode) ? g.serviceCode : '';
    if (!code) { standard.push(g); continue; }
    if (!groups.has(code)) groups.set(code, []);
    groups.get(code).push({ ...g, ownModem: code });
  }
  return standard.concat(...groups.values());
}

// ── When to download a fresh gateway list (plan 2.1) ─────────────────────────
// Pat keeps one gateway-list file and never fetches it again while it exists
// (pat internal/cmsapi GetGatewayStatusCached: no age check), so POTACAT
// decides when to ask for force-download. A forced download that fails leaves
// Pat's file as it was (Pat returns the error and writes nothing).
const LIST_MAX_AGE_MS = 24 * 3600 * 1000;
/** After a forced download failed (no internet in the field), the automatic reasons wait this long. */
const LIST_RETRY_MS = 3600 * 1000;

/**
 * Why the next list request should force a download, or '' for none.
 * - 'refresh': the operator pressed Refresh. Always.
 * - 'codes':   the service codes changed since the last download (`lastCodes`,
 *              'PUBLIC' when never recorded).
 * - 'first':   no download recorded on this profile (`fetchedAt` unset).
 * - 'daily':   the last download is more than 24 hours old (or in the future:
 *              the clock was wrong then).
 * 'first' and 'daily' are judged only when `now` is given. 'codes', 'first'
 * and 'daily' wait an hour after a forced download failed (`failedAt`).
 * @param {{ codes?: string[], lastCodes?: string, fetchedAt?: number, now?: number, refresh?: boolean, failedAt?: number }} [o]
 */
function listDownloadReason({ codes, lastCodes, fetchedAt, now, refresh = false, failedAt = 0 } = {}) {
  if (refresh === true) return 'refresh';
  const timed = typeof now === 'number' && Number.isFinite(now);
  const sinceFail = timed ? now - Number(failedAt) : -1;
  if (Number(failedAt) > 0 && sinceFail >= 0 && sinceFail < LIST_RETRY_MS) return '';
  if ((codes || []).join(',') !== String(lastCodes || 'PUBLIC')) return 'codes';
  if (!timed) return '';
  const at = Number(fetchedAt);
  if (!(at > 0)) return 'first';
  if (now - at > LIST_MAX_AGE_MS || at - now > 60000) return 'daily';
  return '';
}

/** True when the next list request should force a download (listDownloadReason). */
function listNeedsDownload(o = {}) {
  return listDownloadReason(o) !== '';
}

/** A forced download failed: ask again without forcing (Pat's own list), unless Pat never answered at all. */
function listFallsBackToCache(message) {
  return !/did not answer within/i.test(String(message || ''));
}

/**
 * The one [Winlink] line for each forced download. The codes themselves are
 * never written (a club's code is not public; an open question for Casey in
 * the plan): only how many.
 */
function listDownloadLogLine(reason, { ok = true, codeCount = 1, fetchedAt = 0, now = Date.now(), error = '', fellBack = false } = {}) {
  const n = Math.max(1, Number(codeCount) || 1);
  const why = reason === 'refresh' ? 'Refresh pressed'
    : reason === 'codes' ? 'the service codes changed'
    : reason === 'first' ? 'no download recorded on this profile yet'
    : reason === 'daily' ? `the last download was ${Math.round((now - Number(fetchedAt)) / 3600000)} h ago`
    : String(reason || 'asked');
  const codes = `${n} service code${n === 1 ? '' : 's'}`;
  if (ok) return `gateway list: downloaded a fresh list from Winlink (${why}; ${codes})`;
  return `gateway list: could not download a fresh list (${why}; ${codes}): ${error || 'unknown error'}${fellBack ? ' (showing the list Pat already has)' : ''}`;
}

/**
 * The config.json POTACAT writes for Pat (regenerated on every launch and
 * before every radio session — "do not edit", like mercury.ini).
 *
 * `shimPort` present = radio transports configured, all keyed through the
 * POTACAT shim (`ptt_ctrl: true`, rig "potacat"). Absent = the internet-only
 * shape: no hamlib rigs, no modems.
 *
 * @param {object} o
 * @param {string} o.mycall
 * @param {string} [o.password]
 * @param {string} [o.grid]
 * @param {number} o.httpPort
 * @param {number} [o.shimPort]
 * @param {object} [o.transport] {ardopPort, ardopBw, varaAddr, varaBw, varaFmAddr, agwPort}
 * @param {boolean} [o.mercury] the operator has chosen Mercury (mercuryChosen): Pat also downloads MERCURY gateways
 * @param {string} [o.serviceCodes] Settings' Other service codes (winlinkServiceCodes), normalised here
 */
function buildPatConfig({ mycall, password, grid, httpPort, shimPort, transport = {}, prediction = null, gpsdAddr = '', mercury = false, serviceCodes = '' } = {}) {
  const cfg = {
    mycall: String(mycall || '').toUpperCase(),
    secure_login_password: password || '',
    locator: patLocator(grid),
    http_addr: `127.0.0.1:${_int(httpPort, PAT_DEFAULTS.httpPortRange[0])}`,
    // MERCURY only when the operator has chosen Mercury (mercuryChosen); the
    // VARA HF list then shows those gateways, tagged (normalizeRmslist serviceTag).
    // The operator's Other service codes sit between PUBLIC and MERCURY.
    service_codes: patServiceCodes({ mercury, extra: serviceCodes }),
    auto_download_size_limit: -1,
    connect_aliases: { telnet: PAT_DEFAULTS.telnetAlias },
    listen: [],
    schedule: {},
    hamlib_rigs: {},
    // #346: forms get the Settings grid's centre from POTACAT's GPSd stand-in
    // (lib/winlink-gpsd.js), and only that: a 127.0.0.1 address or nothing.
    // Pat's other GPSd uses stay off: the web GUI proxy (enable_http) and the
    // hourly locator update (update_locator). cfg/config.go GPSdConfig.
    gpsd: /^127\.0\.0\.1:\d{1,5}$/.test(String(gpsdAddr || ''))
      ? { enable_http: false, allow_forms: true, use_server_time: false, update_locator: false, addr: String(gpsdAddr) }
      : { enable_http: false, allow_forms: false, use_server_time: false, update_locator: false, addr: '' },
  };
  if (prediction && prediction.engine) cfg.prediction = prediction;
  if (shimPort) {
    const ardopBw = [200, 500, 1000, 2000].includes(Number(transport.ardopBw)) ? Number(transport.ardopBw) : PAT_DEFAULTS.ardopBw;
    const varaBw = [500, 2300, 2750].includes(Number(transport.varaBw)) ? Number(transport.varaBw) : PAT_DEFAULTS.varaBw;
    cfg.hamlib_rigs = { potacat: { address: `127.0.0.1:${shimPort}`, network: 'tcp' } };
    cfg.ardop = {
      addr: `127.0.0.1:${_int(transport.ardopPort, PAT_DEFAULTS.ardopPort)}`,
      rig: 'potacat', ptt_ctrl: true,
      arq_bandwidth: { Forced: false, Max: ardopBw },
      cwid_enabled: true,
    };
    // Packet: Pat's AX.25 over Dire Wolf's AGWPE port. Pat uses the rig only
    // to QSY; Dire Wolf keys (through the same shim — lib/direwolf-process.js).
    cfg.ax25 = { engine: 'agwpe', rig: 'potacat', beacon: { every: 0, message: '', destination: '' } };
    cfg.agwpe = { addr: `127.0.0.1:${_int(transport.agwPort, PAT_DEFAULTS.agwPort)}`, radio_port: 0 };
    cfg.varahf = {
      addr: transport.varaAddr || `127.0.0.1:${PAT_DEFAULTS.varaPort}`,
      rig: 'potacat', ptt_ctrl: true, bandwidth: varaBw,
    };
    // VARA FM (the operator's own, Windows): its own port — VARA FM ships on
    // 8300 like VARA HF, so POTACAT's default is 8310 and the copy says to set
    // that in VARA FM. No bandwidth: FM is narrow/wide in VARA FM's own setting.
    cfg.varafm = {
      addr: transport.varaFmAddr || `127.0.0.1:${PAT_DEFAULTS.varaFmPort}`,
      rig: 'potacat', ptt_ctrl: true,
    };
  }
  return cfg;
}


/**
 * Winlink's password rule, enforced BEFORE the registration round trip
 * (N0KAH 2026-10-23: the copy said only "6 to 12" and Winlink refused his
 * dash). 6 to 12 characters; letters (case kept), digits, and the symbols
 * Winlink names: . ! @ # $ % ^ & * ( ) _ — nothing else, no space, no dash.
 * `WINLINK_PASSWORD_RE` and `WINLINK_PASSWORD_HINT` are copied verbatim
 * into renderer/winlink-popout.js and renderer/remote.js.
 */
const WINLINK_PASSWORD_RE = /^[A-Za-z0-9.!@#$%^&*()_]{6,12}$/;
const WINLINK_PASSWORD_HINT = '6 to 12 characters: letters, numbers and . ! @ # $ % ^ & * ( ) _ (no dash, no space)';
function passwordProblem(pw) {
  const s = String(pw == null ? '' : pw);
  if (s.length < 6 || s.length > 12) return 'The Winlink password must be ' + WINLINK_PASSWORD_HINT;
  const bad = s.match(/[^A-Za-z0-9.!@#$%^&*()_]/);
  if (bad) return (bad[0] === ' ' ? 'A space' : '"' + bad[0] + '"') + ' is not allowed in a Winlink password. Allowed: letters, numbers and . ! @ # $ % ^ & * ( ) _';
  return '';
}

/** Callsign-ish: a gateway call with optional -SSID. */
function _isGatewayCall(c) {
  return /^[A-Z0-9]{1,3}[0-9][A-Z0-9]{0,4}(-\d{1,2})?$/i.test(String(c || ''));
}

/**
 * The Pat connect URL for a session. Mercury speaks VARA's TNC protocol, so a
 * Mercury session uses Pat's varahf transport (pointed at Mercury's port by
 * buildPatConfig's transport.varaAddr). `dialKhz` is the RADIO DIAL, which is
 * what Pat's rmslist `dial` and `url` already carry.
 *
 * `via` (#585): packet digipeaters, up to 2, each a call. They go before the
 * target (wl2k-go transport/url.go: scheme:///digi1/digi2/target), which Pat's
 * AGWPE port dials as the target via those digipeaters. Ignored for every other
 * scheme (Pat refuses digipeaters there). A bad via call gives null.
 */
function connectUrl({ mode, gateway, dialKhz, bw, via } = {}) {
  if (mode === 'telnet') return 'telnet';
  if (!_isGatewayCall(gateway)) return null;
  const scheme = mode === 'ardop' ? 'ardop' : mode === 'packet' ? 'ax25' : (mode === 'mercury' || mode === 'vara') ? 'varahf' : mode === 'varafm' ? 'varafm' : null;
  if (!scheme) return null;
  let path = '';
  if (scheme === 'ax25' && Array.isArray(via) && via.length) {
    if (via.length > 2 || !via.every(_isGatewayCall)) return null;
    path = via.map((c) => String(c).toUpperCase() + '/').join('');
  }
  const params = [];
  if (scheme === 'varahf' && bw) params.push(`bw=${Number(bw)}`);
  const f = Number(dialKhz);
  if (Number.isFinite(f) && f > 0) params.push(`freq=${+f.toFixed(2)}`);
  return `${scheme}:///${path}${String(gateway).toUpperCase()}${params.length ? '?' + params.join('&') : ''}`;
}

/**
 * The URL for a session to a gateway picked from the list. Winlink's own row
 * URL is used when it names the SAME gateway on the transport this mode uses
 * — it carries what the gateway offers (ARDOP "bw=2000MAX" from the list).
 * Anything else (no row URL, another call, another scheme, a host part) is
 * ignored and the URL is built from the parts. The operator's own bandwidth
 * (`ardopBw` for ARDOP, `bw` for VARA HF) caps what the row offers (#663).
 *
 * A gateway the operator typed in (#585) has no row URL. Main passes what the
 * SAVED entry holds (never the request): `via`, its packet digipeaters, and
 * `mineBw`, the ARDOP bandwidth it offers, which the operator's own caps as
 * any row's does. A row URL with a path is matched by its last segment, the
 * target; the digipeaters only ever come from `via`.
 */
function sessionUrl({ mode, gateway, dialKhz, bw, ardopBw, rowUrl, via, mineBw } = {}) {
  if (mode === 'packet' && Array.isArray(via) && via.length) return connectUrl({ mode, gateway, dialKhz, via });
  const built = connectUrl({ mode, gateway, dialKhz, bw });
  if (built && mode === 'ardop' && !rowUrl && ARDOP_BWS.includes(Number(mineBw))) {
    const q = built.indexOf('?');
    rowUrl = q < 0 ? `${built}?bw=${Number(mineBw)}MAX` : `${built.slice(0, q)}?bw=${Number(mineBw)}MAX&${built.slice(q + 1)}`;
  }
  if (!built || mode === 'telnet' || !rowUrl) return built;
  const want = built.slice(0, built.indexOf(':///') + 4) + String(gateway).toUpperCase();
  const m = /^([a-z0-9]+):\/\/\/(?:[A-Z0-9-]+\/){0,2}([A-Z0-9-]+)(\?[A-Za-z0-9=&.%-]*)?$/i.exec(String(rowUrl));
  if (!m) return built;
  if (`${m[1].toLowerCase()}:///${m[2].toUpperCase()}` !== want) return built;
  // Mercury rides Pat's varahf transport; its bw values are VARA's.
  const row = `${want}${m[3] || ''}`;
  if (mode === 'ardop') return capUrlBandwidth(row, ardopBw, ARDOP_BWS, (n) => `${n}MAX`);
  if (mode === 'vara') return capUrlBandwidth(row, bw, VARA_BWS, (n) => String(n));
  return row;
}

const ARDOP_BWS = [200, 500, 1000, 2000];
const VARA_BWS = [500, 2300, 2750];

/**
 * The operator's bandwidth is the most a session may use (#663). Pat applies a
 * URL's `bw` for the dial (ARDOP: an ARQBW command, so "bw=2000MAX" from the
 * gateway list sent a 2000 Hz connect request over the operator's 500 Hz). A
 * gateway offering less keeps its own value (its MAX or FORCED included); a
 * wider one comes down to the operator's. No operator value, no change.
 */
function capUrlBandwidth(url, choice, allowed, spell) {
  const op = Number(choice);
  if (!allowed.includes(op)) return url;
  const q = url.indexOf('?');
  const base = q < 0 ? url : url.slice(0, q);
  const params = q < 0 ? [] : url.slice(q + 1).split('&').filter(Boolean);
  const i = params.findIndex((p) => /^bw=/i.test(p));
  if (i >= 0) {
    const n = parseInt(params[i].slice(3), 10);
    if (Number.isFinite(n) && n > 0 && n <= op) return url;
    params[i] = `bw=${spell(op)}`;
  } else {
    params.unshift(`bw=${spell(op)}`);
  }
  return `${base}?${params.join('&')}`;
}

function _freq(v) {
  if (v && typeof v === 'object') return Number(v.hz) || 0;
  return Number(v) || 0;
}

/**
 * Pat's /api/rmslist array → POTACAT gateway rows. Pat sorts (by predicted
 * link quality, else distance) and that order is kept; `band` filters by the
 * DIAL frequency's band.
 */
function serviceCodeFields(v) {
  const code = String(v == null ? '' : v).trim().toUpperCase();
  const ok = /^[A-Z0-9_-]{1,20}$/.test(code); // a Winlink service code is a short word
  return { serviceCode: ok ? code : '', serviceTag: ok && code !== 'PUBLIC' ? code : '' };
}

function normalizeRmslist(list, { band } = {}) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const r of list) {
    if (!r || !r.callsign) continue;
    const freqHz = _freq(r.freq);
    const dialHz = _freq(r.dial) || freqHz;
    const b = dialHz ? freqToBand(dialHz / 1e6) : null;
    if (band && b !== band) continue;
    out.push({
      call: String(r.callsign).toUpperCase(),
      grid: r.gridsquare || '',
      distKm: Number.isFinite(Number(r.distance)) ? Math.round(Number(r.distance)) : null,
      bearing: Number.isFinite(Number(r.azimuth)) ? Math.round(Number(r.azimuth)) : null,
      modes: r.modes || '',
      freqKhz: freqHz ? freqHz / 1000 : null,
      dialKhz: dialHz ? dialHz / 1000 : null,
      band: b,
      url: typeof r.url === 'string' ? r.url : (r.url && r.url.String) || '',
      quality: r.prediction && Number.isFinite(Number(r.prediction.link_quality)) ? Number(r.prediction.link_quality) : null,
      qualityWord: qualityWord(r.prediction && r.prediction.link_quality),
      // The channel's Winlink service code, from our Pat patch (la5nta/pat#564);
      // '' from an unpatched Pat. Winlink lists Mercury gateways as VARA with
      // code MERCURY. A code other than PUBLIC is shown after the call.
      ...serviceCodeFields(r.service_code),
    });
  }
  return out;
}

function _addr(a) {
  if (!a) return '';
  if (typeof a === 'string') return a;
  // wl2k-go fbb.Address marshals as {Proto, Addr}; SMTP addresses are full emails.
  return a.Addr || a.addr || '';
}

/** One Pat JSONMessage (list form or full form) → POTACAT's message shape. */
function normalizeMessage(m, box) {
  if (!m || !m.MID) return null;
  const files = Array.isArray(m.Files) ? m.Files : [];
  return {
    mid: String(m.MID),
    box: box || '',
    from: _addr(m.From),
    to: (Array.isArray(m.To) ? m.To : []).map(_addr).filter(Boolean),
    cc: (Array.isArray(m.Cc) ? m.Cc : []).map(_addr).filter(Boolean),
    subject: String(m.Subject || ''),
    date: m.Date || '',
    read: box === 'in' ? !m.Unread : true,
    p2pOnly: !!m.P2POnly,
    attachments: files.map((f) => ({ name: String((f && (f.Name || f.name)) || ''), size: Number((f && (f.Size || f.size)) || 0) })).filter((f) => f.name),
    ...(typeof m.Body === 'string' ? { body: m.Body } : {}),
  };
}

function normalizeMailbox(list, box) {
  return (Array.isArray(list) ? list : []).map((m) => normalizeMessage(m, box)).filter(Boolean);
}

/** Split a To/Cc field the way an operator types it: commas, semicolons, spaces. */
function splitAddresses(s) {
  return String(s || '').split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
}

/**
 * Validate and shape an outgoing message for POST /api/mailbox/out. Returns
 * {ok, error?, fields?}; `fields` are the form fields (Pat requires an
 * RFC3339 `date`).
 */
function composeFields({ to, cc, subject, body, p2p, date } = {}) {
  const toList = Array.isArray(to) ? to.flatMap(splitAddresses) : splitAddresses(to);
  const ccList = Array.isArray(cc) ? cc.flatMap(splitAddresses) : splitAddresses(cc);
  if (!toList.length) return { ok: false, error: 'Add at least one recipient' };
  const bad = [...toList, ...ccList].find((a) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a) && !/^[A-Z0-9/-]{3,}$/i.test(a));
  if (bad) return { ok: false, error: `"${bad}" is not a callsign or an email address` };
  const subj = String(subject || '').trim();
  if (!subj) return { ok: false, error: 'Add a subject' };
  const d = date ? new Date(date) : new Date();
  if (isNaN(d.getTime())) return { ok: false, error: 'Bad date' };
  return {
    ok: true,
    fields: {
      to: toList.join(','),
      cc: ccList.join(','),
      subject: subj.slice(0, 128),
      body: String(body || '').replace(/\r?\n/g, '\r\n'),
      ...(p2p ? { p2ponly: 'true' } : {}),
      date: d.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    },
  };
}

// Log lines Pat writes during a session, classified so POTACAT can say one
// actionable thing instead of relaying Pat's log. Matched case-insensitively.
const LINE_RULES = [
  { kind: 'login-failed', re: /secure login failed|invalid password|password.*(incorrect|rejected|failed)|\[\*\*\*\s*secure login/i },
  { kind: 'no-answer', re: /no answer|connect timeout|timed? ?out.*connect|connection refused|target.*not responding|i\/o timeout/i },
  { kind: 'busy', re: /waiting for clear channel|channel busy/i },
  { kind: 'transport-down', re: /dial tcp.*(refused|no connection)|unable to (connect to|open) (ardop|vara|tnc)|tnc.*not (running|reachable)/i },
  { kind: 'rig-refused', re: /unable to (get|set) rig frequency|not defined or not loaded|hamlib rig '.*' not loaded/i },
  { kind: 'exchange-done', re: /disconnected\.?$|exchange completed|session ended/i },
];

function classifyPatLine(line) {
  const s = String(line || '');
  for (const r of LINE_RULES) if (r.re.test(s)) return r.kind;
  return 'log';
}

/**
 * One /ws frame → {kind, ...}. Unknown frames are {kind:'unknown'} (Pat may
 * add types; they are ignored, never fatal).
 */
function classifyPatEvent(frame) {
  if (!frame || typeof frame !== 'object') return { kind: 'unknown' };
  if ('Ping' in frame) return { kind: 'ping' };
  if ('MyCall' in frame) return { kind: 'hello', mycall: String(frame.MyCall || '') };
  if (frame.Status) {
    const s = frame.Status;
    return { kind: 'status', connected: !!s.connected, dialing: !!s.dialing, remoteAddr: s.remote_addr || '', listeners: s.active_listeners || [] };
  }
  if (frame.Progress) {
    const p = frame.Progress;
    const total = Number(p.bytes_total) || 0;
    const done = Number(p.bytes_transferred) || 0;
    return {
      kind: 'progress', mid: p.mid || '', subject: p.subject || '',
      direction: p.receiving ? 'receiving' : p.sending ? 'sending' : '',
      bytes: done, total, pct: total ? Math.min(100, Math.round(done * 100 / total)) : 0, done: !!p.done,
    };
  }
  if (frame.Notification) return { kind: 'notification', title: frame.Notification.title || '', body: frame.Notification.body || '' };
  if (frame.Prompt) return { kind: 'prompt', id: frame.Prompt.id, prompt: frame.Prompt.kind, message: frame.Prompt.message || '', options: frame.Prompt.options || [] };
  if (frame.PromptAbort) return { kind: 'prompt-abort', id: frame.PromptAbort.id };
  if ('UpdateMailbox' in frame) return { kind: 'mailbox-changed' };
  if ('LogLine' in frame) {
    const text = String(frame.LogLine || '');
    return { kind: 'log', text, class: classifyPatLine(text) };
  }
  return { kind: 'unknown' };
}

/**
 * The answer POTACAT gives a Pat prompt on its own, or null when the operator
 * must answer. The secure-login password is the profile's (never a typed
 * guess); multi-select only appears past the auto-download limit, which
 * POTACAT sets to unlimited — accept everything if it ever shows.
 */
function autoPromptAnswer(ev, { password } = {}) {
  if (!ev || ev.kind !== 'prompt') return null;
  if (ev.prompt === 'password') return password ? password : null;
  if (ev.prompt === 'multi-select') return (ev.options || []).map((o) => o.value).join(',');
  return null; // busy-channel, (pre-)account-activation: the operator decides
}

module.exports = {
  ARDOP_ARQ_TIMEOUT, ardopArqTimeoutS, patSpawnEnv,
  PAT_DEFAULTS,
  WINLINK_MODES,
  patBinaryName,
  patPathCandidates,
  buildPatArgs,
  buildPatConfig,
  mercuryChosen,
  patServiceCodes,
  gatewaysForChoice,
  OWN_MODEM_CODES,
  groupOwnModemGateways,
  listNeedsDownload,
  listDownloadReason,
  listFallsBackToCache,
  listDownloadLogLine,
  LIST_MAX_AGE_MS,
  LIST_RETRY_MS,
  normalizeServiceCodes,
  serviceCodesText,
  patLocator,
  connectUrl,
  sessionUrl,
  normalizeRmslist,
  predictionConfig,
  voacapServiceVerdict,
  qualityWord,
  WINLINK_PASSWORD_RE,
  WINLINK_PASSWORD_HINT,
  passwordProblem,
  rankingNote,
  isCorruptCacheError,
  normalizeMessage,
  normalizeMailbox,
  splitAddresses,
  composeFields,
  classifyPatLine,
  classifyPatEvent,
  autoPromptAnswer,
};
