// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// Mercury HF data modem — process helpers (pure, unit-tested).
//
// Mercury (https://github.com/Rhizomatica/mercury, GPL-3.0-or-later) is an
// external, standalone HF data modem. POTACAT launches it as a SEPARATE
// PROCESS and talks to it only over its TCP TNC interface — never linked —
// which keeps Mercury's GPL off the Apache-2.0 POTACAT binary (same "mere
// aggregation" posture as the bundled wsprd; see NOTICE / docs).
//
// This module holds the PURE decisions (binary-name, path candidates, CLI
// args, ini text) so they can be tested without spawning anything. The impure
// spawn/supervise/socket glue lives in main.js (findMercury/spawnMercury/
// connectMercury), cloned from the rigctld management pattern.
//
// Key design invariant: POTACAT keeps PTT/radio ownership. Mercury is launched
// with NO hamlib/HERMES radio-control flags (-R/-A/-S) and radio_model = -1,
// so it does NOT key the rig — it emits "PTT ON"/"PTT OFF" on the control
// socket and leaves keying to the TCP client (POTACAT's handleRemotePtt).

'use strict';

const MercuryOffer = require('./mercury-offer');

const MERCURY_DEFAULTS = Object.freeze({
  basePort: MercuryOffer.DEFAULT_PORT,      // control = base, data = base + 1
  broadcastPort: 8100,   // KISS-over-TCP (Reticulum path, later phase)
  soundSystem: 'auto',   // auto | alsa | pulse | wasapi | dsound | coreaudio | fifo | ...
  captureChannel: 'left',// left | right | stereo
  txGainDb: 0,           // Mercury [audio] tx_gain_db
});

/** Platform-correct Mercury executable name. */
function mercuryBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'mercury.exe' : 'mercury';
}

/**
 * Ordered list of candidate binary locations to probe (most-specific first).
 * The bare executable name (PATH fallback) is intentionally NOT included —
 * findMercury() returns it only after every candidate misses, mirroring
 * findRigctld().
 *
 * @param {object} o
 * @param {object} [o.settings]        POTACAT settings (mercuryPath override)
 * @param {boolean} [o.isPackaged]     app.isPackaged
 * @param {string} [o.resourcesPath]   process.resourcesPath (packaged)
 * @param {string} [o.appDir]          __dirname of main (dev)
 * @param {string} [o.platform]        process.platform
 * @returns {string[]}
 */
function mercuryPathCandidates({ settings, isPackaged, resourcesPath, appDir, platform = process.platform } = {}) {
  const bin = mercuryBinaryName(platform);
  const isWin = platform === 'win32';
  const sep = isWin ? '\\' : '/';
  const join = (...parts) => parts.join(sep);
  const out = [];

  // 1. User override wins (nightly / custom build).
  if (settings && settings.mercuryPath) out.push(settings.mercuryPath);

  // 2. Bundled (mere aggregation): third_party/mercury/<bin>.
  if (isPackaged && resourcesPath) out.push(join(resourcesPath, 'third_party', 'mercury', bin));
  else if (appDir) out.push(join(appDir, 'third_party', 'mercury', bin));

  // 3. Common install locations.
  if (isWin) {
    out.push('C:\\Program Files\\Mercury\\mercury.exe',
      'C:\\Program Files\\mercury\\mercury.exe',
      'C:\\mercury\\mercury.exe');
  } else {
    out.push('/usr/bin/mercury', '/usr/local/bin/mercury',
      '/opt/homebrew/bin/mercury', '/opt/mercury/mercury', '/snap/bin/mercury');
  }
  return out;
}

/** Coerce a settings value to a positive int port, else the fallback. */
function _port(v, fallback) {
  const n = parseInt(v, 10);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
}

/** Resolved, defaulted runtime config from raw settings. */
function mercuryConfig(settings = {}) {
  const gain = Number(settings.mercuryTxGainDb);
  return {
    basePort: MercuryOffer.portChoice(settings.mercuryBasePort),
    broadcastPort: _port(settings.mercuryBroadcastPort, MERCURY_DEFAULTS.broadcastPort),
    soundSystem: settings.mercurySoundSystem || MERCURY_DEFAULTS.soundSystem,
    inputDevice: settings.mercuryInputDevice || '',
    outputDevice: settings.mercuryOutputDevice || '',
    captureChannel: settings.mercuryCaptureChannel || MERCURY_DEFAULTS.captureChannel,
    txGainDb: Number.isFinite(gain) ? Math.max(-20, Math.min(20, gain)) : MERCURY_DEFAULTS.txGainDb,
    verbose: !!settings.mercuryVerbose,
  };
}

/** The control/data port pair Mercury will listen on for the given settings. */
function mercuryPorts(settings = {}) {
  const base = MercuryOffer.portChoice(settings.mercuryBasePort);
  return { control: base, data: base + 1, broadcast: _port(settings.mercuryBroadcastPort, MERCURY_DEFAULTS.broadcastPort) };
}

/**
 * CLI args for spawning Mercury. Deliberately omits all radio-control flags
 * (-R/-A/-S) so Mercury never keys the rig — POTACAT owns PTT. The ini (see
 * buildMercuryIni) carries the safe base config; these CLI args override it
 * and, like the rigctld spawn line, are logged so a bug report shows exactly
 * what Mercury received.
 *
 * @param {object} settings
 * @param {string} iniPath  path to the generated mercury.ini
 * @returns {string[]}
 */
function buildMercuryArgs(settings, iniPath, audio) {
  const c = mercuryConfig(settings);
  // `audio` (from resolveMercuryAudio in lib/mercury-audio-bridge.js) overrides
  // the raw settings sound system + devices — that's how the FIFO bridge selects
  // `-x fifo` with the FIFO paths. Omitted → plain device config from settings.
  const soundSystem = audio ? audio.soundSystem : c.soundSystem;
  const inputDevice = audio ? audio.inputDevice : c.inputDevice;
  const outputDevice = audio ? audio.outputDevice : c.outputDevice;
  const args = ['-C', iniPath, '-p', String(c.basePort), '-b', String(c.broadcastPort)];
  if (soundSystem && soundSystem !== 'auto') args.push('-x', soundSystem);
  if (inputDevice) args.push('-i', inputDevice);
  if (outputDevice) args.push('-o', outputDevice);
  if (c.captureChannel && c.captureChannel !== 'left') args.push('-k', c.captureChannel);
  if (c.verbose) args.push('-v');
  return args;
}

/**
 * Generate the mercury.ini text. Holds the safety-critical defaults so they
 * apply even if a future arg is dropped: radio_model = -1 (never key the rig)
 * and ui_enabled = false (POTACAT is the controller, not mercury-qt).
 * @param {object} settings
 * @returns {string}
 */
function buildMercuryIni(settings = {}, audio) {
  const c = mercuryConfig(settings);
  const soundSystem = audio ? audio.soundSystem : c.soundSystem;
  const inputDevice = audio ? audio.inputDevice : c.inputDevice;
  const outputDevice = audio ? audio.outputDevice : c.outputDevice;
  return [
    '; Generated by POTACAT — do not edit; regenerated on each launch.',
    '; Mercury is launched WITHOUT radio-control flags so POTACAT keeps PTT.',
    '',
    '[main]',
    'ui_enabled = false',
    'waterfall_enabled = false',
    'radio_model = -1',
    `arq_tcp_base_port = ${c.basePort}`,
    `broadcast_tcp_port = ${c.broadcastPort}`,
    `sound_system = ${soundSystem}`,
    `input_device = ${inputDevice}`,
    `output_device = ${outputDevice}`,
    `capture_channel = ${c.captureChannel}`,
    '',
    '[audio]',
    `tx_gain_db = ${c.txGainDb.toFixed(1)}`,
    '',
  ].join('\n');
}

/**
 * Parse the stdout of `mercury -z` (device discovery). Mercury prints:
 *   playback devices:
 *   device: name: '<name>'  id: '<id>'  default: <flag>
 *   capture devices:
 *   device: name: '<name>'  id: '<id>'  default: <flag>
 * We return each list with the human name (for display) and id (what `-i`/`-o`
 * actually take). The default flag is whatever ffaudio prints ("1"/"0"/…).
 * @param {string} stdout
 * @returns {{capture: Array<{name,id,isDefault}>, playback: Array<{name,id,isDefault}>}}
 */
function parseSoundcardList(stdout) {
  const out = { capture: [], playback: [] };
  let section = null;
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (/^playback devices:/i.test(line)) { section = 'playback'; continue; }
    if (/^capture devices:/i.test(line)) { section = 'capture'; continue; }
    const m = line.match(/^device:\s*name:\s*'(.*)'\s*id:\s*'(.*)'\s*default:\s*(\S+)\s*$/i);
    if (m && section) {
      out[section].push({ name: m[1], id: m[2], isDefault: /^(1|yes|true|default)$/i.test(m[3]) });
    }
  }
  return out;
}

/**
 * Which sound system to pass to `mercury -x <ss> -z` for discovery. Device
 * listing needs a concrete backend, so resolve 'auto' (and the no-device
 * backends) to the platform default.
 */
function mercuryDiscoverySoundSystem(settings = {}, platform = process.platform) {
  const ss = settings.mercurySoundSystem;
  if (ss && !['auto', 'fifo', 'null', 'shm'].includes(ss)) return ss;
  if (platform === 'win32') return 'wasapi';
  if (platform === 'darwin') return 'coreaudio';
  return 'alsa';
}

/**
 * Why didn't Mercury's TNC come up? Nearly always because a configured audio
 * device no longer exists: Mercury can't open it, audio init fails, the ARQ
 * listener never starts, and it sits there alive but useless. DAX endpoints
 * are the usual culprit — SmartSDR deletes them when the DAX app closes — but
 * any device picked once and later unplugged does it.
 *
 * K3SBP's own station, 2026-08-05: Mercury running, only the broadcast port
 * open, and BOTH configured device ids absent from Mercury's list of 37. The
 * launch had looked completely normal in the log for weeks.
 *
 * @param {object} o
 * @param {string} [o.inputDevice]   configured capture id (from the resolved audio)
 * @param {string} [o.outputDevice]  configured playback id
 * @param {object} [o.devices]       parseSoundcardList() output
 * @returns {{missing: Array<{role:string, id:string}>, checked: boolean}}
 *   checked=false when there was nothing to check against (empty enumeration),
 *   so callers don't report "device missing" from a failed enumeration.
 */
function findMissingMercuryDevices({ inputDevice = '', outputDevice = '', devices = null } = {}) {
  const capture = (devices && Array.isArray(devices.capture)) ? devices.capture : [];
  const playback = (devices && Array.isArray(devices.playback)) ? devices.playback : [];
  if (!capture.length && !playback.length) return { missing: [], checked: false };
  const has = (list, id) => list.some((d) => d && d.id === id);
  const missing = [];
  // An empty setting means "let Mercury choose", which is never missing.
  if (inputDevice && capture.length && !has(capture, inputDevice)) {
    missing.push({ role: 'input', id: inputDevice });
  }
  if (outputDevice && playback.length && !has(playback, outputDevice)) {
    missing.push({ role: 'output', id: outputDevice });
  }
  return { missing, checked: true };
}

module.exports = {
  MERCURY_DEFAULTS,
  mercuryBinaryName,
  mercuryPathCandidates,
  mercuryConfig,
  mercuryPorts,
  buildMercuryArgs,
  buildMercuryIni,
  parseSoundcardList,
  mercuryDiscoverySoundSystem,
  findMissingMercuryDevices,
};
