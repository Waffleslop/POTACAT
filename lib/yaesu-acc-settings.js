// "Band scope from an ESP32 board on the ACC jack" (#1397): the saved settings
// and the port rule, shared by main and the rig editor. The bytes are in
// lib/yaesu-acc-scope.js; the facts and their sources in docs/yaesu-acc-scope.md.
//
//   rig.accScope = { enabled: true, port: 'COM7' }   absent = off
//
// Pure. Dual-mode: require() in Node, window.YaesuAccSettings in the renderer.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.YaesuAccSettings = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Only the radios somebody has published captures from: the FTDX10 (both
  // firmware projects) and the FTDX101MP (MM5AGM's). MM5AGM says the FTDX101D
  // "should" be the same and has not seen one, so it is not offered yet.
  const MODELS = Object.freeze(['FTDX10', 'FTDX101MP']);

  function supportsModel(model) { return MODELS.includes(String(model || '')); }

  /** The stored block with its types made safe. */
  function normalize(cfg) {
    const c = cfg && typeof cfg === 'object' ? cfg : {};
    return { enabled: c.enabled === true, port: typeof c.port === 'string' ? c.port.trim() : '' };
  }

  /**
   * What to save. Off with no port saves nothing, so a rig that never used
   * this carries no trace of it; off with a port keeps the port for next time.
   */
  function toSave(cfg) {
    const c = normalize(cfg);
    return c.enabled || c.port ? c : undefined;
  }

  /**
   * The settings that apply to a rig, or null: ticked, on a radio it is for,
   * and not on the SCU-LAN10 connection (that unit has the ACC jack).
   */
  function forRig(rig) {
    if (!rig || !supportsModel(rig.model)) return null;
    if (rig.catTarget && rig.catTarget.type === 'yaesu-lan') return null;
    const c = normalize(rig.accScope);
    return c.enabled ? c : null;
  }

  // One spelling per device (the rule of lib/cw-key-port-route.js serialPortKey).
  function portKey(p, platform, resolve) {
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
   * Why this port must not be opened as the board's, or null. The board is on
   * a port of its own: the CAT port, a PTT port and a CW key port belong to
   * the radio, where opening it takes the radio away or, on some set-ups,
   * keys it through DTR or RTS.
   * @param {string} port
   * @param {object} o
   * @param {object} [o.catTarget]    the rig's connection
   * @param {string} [o.cwKeyPort]
   * @param {string} [o.winKeyerPort]
   * @param {Array}  [o.ports]        listSerialPorts() rows, to know the radio's own USB port by name
   * @param {string} [o.platform]
   * @param {function} [o.resolve]    path -> real path (Linux by-id names)
   * @returns {{ key: string, message: string } | null}
   */
  function portConflict(port, { catTarget, cwKeyPort, winKeyerPort, ports, platform, resolve } = {}) {
    const key = portKey(port, platform, resolve);
    if (!key) return null;
    const same = (other) => !!other && portKey(other, platform, resolve) === key;
    const t = catTarget || {};
    // Only a serial connection has a port of its own (a network target's "path" is not one).
    if (same(t.serialPort) || same(t.path)) {
      return { key: 'cat', message: `${port} is the radio's own CAT port. The board has a different COM port: plug in the board's USB cable, press Refresh and choose the new one.` };
    }
    if (same(t.pttPort)) return { key: 'ptt', message: `${port} is the radio's PTT port. Choose the board's own COM port.` };
    if (same(cwKeyPort)) return { key: 'cwkey', message: `${port} is the CW Key Port. Choose the board's own COM port.` };
    if (same(winKeyerPort)) return { key: 'winkeyer', message: `${port} is the WinKeyer's port. Choose the board's own COM port.` };
    // The radio's USB socket shows two ports of one CP2105 chip (rig-setup-notes);
    // the second one is not the CAT port and is still the radio.
    const row = (ports || []).find((p) => p && portKey(p.path, platform, resolve) === key && /CP2105/i.test(`${p.friendlyName || ''} ${p.path || ''}`));
    if (row) return { key: 'radio-usb', message: `${port} is one of the radio's own USB ports (Silicon Labs CP2105). Choose the board's own COM port.` };
    return null;
  }

  /** Espressif's USB vendor id (Linux by-id names spell it out): the board's own USB socket. */
  function isBoardPort(row) {
    return !!row && (/^(0x)?303a$/i.test(String(row.vendorId || '')) || /Espressif/i.test(String(row.friendlyName || '')));
  }

  /** The port rows for the picker, likely boards first and named so. */
  function pickerPorts(rows) {
    const list = (rows || []).map((p) => (isBoardPort(p) ? { ...p, friendlyName: 'ESP32 board', board: true } : p));
    return list.filter((p) => p.board).concat(list.filter((p) => !p.board));
  }

  return { MODELS, supportsModel, normalize, toSave, forRig, portKey, portConflict, isBoardPort, pickerPorts };
});
