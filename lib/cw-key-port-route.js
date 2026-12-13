'use strict';

// The CW Key Port's part in paddle and text keying (#1117: QMX+ on Linux).
//
// On a Linux USB-CDC driver (QMX, QDX, IC-7300) node-serialport cannot set
// DTR/RTS (TIOCMSET is rejected), so POTACAT closes its own handle on the key
// port and the persistent pyserial keyer keys it instead. The key port is then
// never "open" from node's side, and the paddle router used to fall back to
// DTR on the CAT port as if no key port existed: that failed too, and its
// failure switched the ECHOCAT paddle off for the session.

/**
 * Whether a configured CW Key Port can key the paddle, so the CAT port's own
 * DTR route must not run and its failure must not switch the paddle off.
 * Only a Windows driver that rejected the pin ioctl cannot key: the pyserial
 * keyer is POSIX-only. A port that is still opening counts as able.
 * @param {object} o
 * @param {string} o.platform       process.platform
 * @param {string} [o.cwKeyPort]    settings.cwKeyPort
 * @param {boolean} [o.ioctlLatched] the key port's driver rejected TIOCMSET this session
 * @param {string} [o.pythonPath]   the port the pyserial keyer drives, if any
 * @param {object} [o.catTarget]    settings.catTarget: a key port that is the CAT port cannot key (#1197)
 * @param {function} [o.resolve]    path -> real path, for POSIX symlinks
 */
function keyPortCanKey({ platform, cwKeyPort: raw, ioctlLatched, pythonPath, catTarget, resolve } = {}) {
  const cwKeyPort = normalizeKeyPort(raw);
  if (!cwKeyPort) return false;
  if (keyPortIsCatPort({ platform, cwKeyPort, catTarget, resolve })) return false;
  return !(platform === 'win32' && ioctlLatched && pythonPath === cwKeyPort);
}

// #1206: the box's help and placeholder say "None", so operators type it.
// "none", "off", blank or spaces all mean no key port: stored as '', and
// treated as '' by every keying path. Any other value is the port, trimmed.
function normalizeKeyPort(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  return /^(none|off)$/i.test(s) ? '' : s;
}

/**
 * Store "no key port" one way: settings.cwKeyPort and every rig.cwKeyPort
 * that holds a string go through normalizeKeyPort. A rig with no cwKeyPort
 * field is left alone (a rig switch skips it). Returns true if anything changed.
 */
function normalizeKeyPortSettings(s) {
  if (!s || typeof s !== 'object') return false;
  let changed = false;
  const fix = (o) => {
    if (!o || typeof o.cwKeyPort !== 'string') return;
    const to = normalizeKeyPort(o.cwKeyPort);
    if (to !== o.cwKeyPort) { o.cwKeyPort = to; changed = true; }
  };
  fix(s);
  for (const r of Array.isArray(s.rigs) ? s.rigs : []) fix(r);
  return changed;
}

// #1197: a CW Key Port that names the CAT port. POTACAT never opens a serial
// port twice (Windows ports are exclusive: the two openers evict each other),
// so such a key port can never key. It is treated exactly as blank: the
// paddle keys on the CAT port's own line, text goes the CAT way.

/** The CAT connection's serial port ('' for a network link). */
function catSerialPath(catTarget) {
  const t = catTarget || {};
  return String(t.serialPort || t.path || '').trim();
}

// One spelling per device: Windows names ignore case and the \\.\ prefix;
// POSIX paths are case-sensitive, a symlink (/dev/serial/by-id/...) is its
// device when `resolve` (fs.realpathSync) can say so, and macOS tty.X / cu.X
// are the two ends of one port.
function serialPortKey(p, platform, resolve) {
  let s = String(p || '').trim();
  if (!s) return '';
  if (platform === 'win32') {
    s = s.replace(/^\\\\\.\\/, '');
    const m = s.match(/^com\s*(\d+)$/i);
    return m ? 'COM' + Number(m[1]) : s.toUpperCase();
  }
  if (typeof resolve === 'function') {
    try { const r = resolve(s); if (r) s = String(r); } catch { /* a missing device keeps its name */ }
  }
  if (platform === 'darwin') s = s.replace(/^\/dev\/tty\./, '/dev/cu.');
  return s;
}

/**
 * Whether the CW Key Port names the CAT connection's own serial port.
 * @param {object} o
 * @param {string} o.platform
 * @param {string} [o.cwKeyPort]
 * @param {object} [o.catTarget]  settings.catTarget
 * @param {function} [o.resolve]  path -> real path (POSIX symlinks)
 */
function keyPortIsCatPort({ platform, cwKeyPort, catTarget, resolve } = {}) {
  const kp = serialPortKey(cwKeyPort, platform, resolve);
  return !!kp && kp === serialPortKey(catSerialPath(catTarget), platform, resolve);
}

/** The key port POTACAT keys on: the setting, or '' when it is "none" or the CAT port. */
function effectiveKeyPort(o = {}) {
  const cwKeyPort = normalizeKeyPort(o.cwKeyPort);
  return cwKeyPort && !keyPortIsCatPort({ ...o, cwKeyPort }) ? cwKeyPort : '';
}

/**
 * The paddle's route on a CAT-keyed rig: the model's method, except that a
 * DTR rig with no key port that is open or can key toggles the CAT port's
 * own keying line ('main-dtr', the rig's CW keying line setting).
 */
function paddleMethodFor({ paddleKey, keyPortOpen, keyPortCanKey: canKey } = {}) {
  const m = paddleKey || 'txrx';
  if (m === 'dtr' && !keyPortOpen && !canKey) return 'main-dtr';
  return m;
}

/**
 * Says the key-port-is-the-CAT-port line once a session through `say`,
 * however many paddle elements or macros ask.
 */
function keyPortIsCatNotice(say) {
  let said = false;
  return (port) => {
    if (said) return;
    said = true;
    say(`The CW Key Port (${port}) is the radio's CAT port, so POTACAT keys CW over the CAT connection. ` +
      'The CW Key Port box in Settings > ECHOCAT can be left empty.');
  };
}

/**
 * Keep the active rig's stored key port (rig.cwKeyPort) in step with a save
 * that carries settings.cwKeyPort. A rig switch copies the rig's copy back
 * over the global, so a cleared box used to come back after a full Settings
 * save: that save carries the rig list too, with the rig's old port in it.
 * The box is the one field both copies are edited through, so the global
 * the save carries wins. Only rig.cwKeyPort changes. Returns true if it did.
 * @param {object} settings  the settings after the save was applied
 * @param {object} patch     the save itself
 */
function syncActiveRigKeyPort(settings, patch) {
  if (!settings || !patch || !Object.prototype.hasOwnProperty.call(patch, 'cwKeyPort')) return false;
  if (!Array.isArray(settings.rigs)) return false;
  const rig = settings.rigs.find((r) => r && r.id === settings.activeRigId);
  const want = settings.cwKeyPort || '';
  if (!rig || (rig.cwKeyPort || '') === want) return false;
  rig.cwKeyPort = want;
  return true;
}

/**
 * How long a CW text takes to key at wpm (PARIS timing: dit 1, dah 3, 1 unit
 * between elements, 3 between characters, 7 between words). Characters the
 * table does not know are skipped, as the keyer skips them.
 * @param {string} text
 * @param {number} wpm
 * @param {Object<string,string>} morse  letter -> '.-' pattern
 * @returns {number} milliseconds
 */
function morseTextMs(text, wpm, morse) {
  const w = Math.max(5, Math.min(60, Number(wpm) || 20));
  let units = 0;
  for (const ch of String(text || '').toUpperCase()) {
    if (ch === ' ') { units += 4; continue; }        // 3 already counted after the last character
    const pat = morse && morse[ch];
    if (!pat) continue;
    for (const sym of pat) units += (sym === '-' ? 3 : 1) + 1;
    units += 2;                                       // 1 + 2 = the 3-unit character gap
  }
  return Math.round(units * 1200 / w);
}

/**
 * The plain line for a keyer that found the key port busy. On Linux the
 * usual holder is ModemManager, which opens every new USB serial port for
 * about half a minute after it appears (a radio reconnect counts). Returns ''
 * when the error is not "busy" or the platform is not Linux.
 * @param {object} o
 * @param {string} o.platform
 * @param {string} o.stderr   the keyer's error output
 */
function keyPortBusyHint({ platform, stderr } = {}) {
  if (platform !== 'linux') return '';
  if (!/busy|errno 16/i.test(String(stderr || ''))) return '';
  return '[CW] The CW Key Port is busy. On Linux this is usually ModemManager, which opens a radio\'s USB ports ' +
    'for about half a minute each time they appear, including after the radio reconnects. If this computer ' +
    'uses no cellular modem, turn it off: sudo systemctl disable --now ModemManager';
}

module.exports = {
  keyPortCanKey, morseTextMs, keyPortBusyHint, normalizeKeyPort, normalizeKeyPortSettings,
  catSerialPath, keyPortIsCatPort, effectiveKeyPort, paddleMethodFor, keyPortIsCatNotice, syncActiveRigKeyPort,
};
