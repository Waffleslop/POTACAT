/**
 * lib/flex-band-antenna.js — which antenna a Flex slice receives and transmits
 * on for each band (Settings > rig > Per-band antennas, rig.flexBandAntennaMap).
 *
 * Casey 2026-12-13: "build rx antenna per band with the default to be the
 * antenna the person is using for TX." A band's RX may be a receive-only input
 * (RX_A, RX_B); left blank it follows the TX antenna, so moving from 40 m on a
 * receive loop to 20 m puts receive back on the transmit antenna.
 *
 * The radio says which ports it has: every slice status line carries
 * `ant_list=` (ports the slice can receive on) and `tx_ant_list=` (ports it
 * can transmit on), comma separated (FlexRadio SmartSDR API wiki, TCPIP slice:
 * "the slice's ant_list status field lists the valid ones", "the slice's
 * tx_ant_list status field lists the valid ones"). Before the radio has said,
 * the editor offers a short fixed list.
 *
 * Dual-mode: `require()` in main and tests, `window.FlexBandAntenna` in the
 * renderer.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FlexBandAntenna = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const BANDS = ['160m', '80m', '60m', '40m', '30m', '20m', '17m', '15m', '12m', '10m', '6m', '4m', '2m', '70cm'];
  // Offered before the radio has sent its own lists (not connected yet).
  const FALLBACK_RX = ['ANT1', 'ANT2', 'RX_A', 'RX_B'];
  const FALLBACK_TX = ['ANT1', 'ANT2'];
  // Names older POTACAT offered that no radio uses. The radio calls its
  // transverter ports XVTA / XVTB.
  const LEGACY = { XVTR_A: 'XVTA', XVTR_B: 'XVTB' };

  /** One port name as the radio spells it: trimmed, upper case, legacy names mapped. */
  function normalizeName(name) {
    const s = String(name == null ? '' : name).trim().toUpperCase();
    return LEGACY[s] || s;
  }

  /** `ANT1,ANT2,RX_A` -> ['ANT1','ANT2','RX_A']; empty or missing -> []. */
  function parseAntList(value) {
    if (value == null) return [];
    const out = [];
    for (const part of String(value).split(',')) {
      const n = normalizeName(part);
      if (n && !out.includes(n)) out.push(n);
    }
    return out;
  }

  // RX_A and RXA are the same port; match a saved name to the radio's spelling.
  const squash = (s) => String(s).replace(/[^A-Z0-9]/g, '');
  function matchToList(name, list) {
    const n = normalizeName(name);
    if (!n || !Array.isArray(list) || !list.length || list.includes(n)) return n;
    const hit = list.find((x) => squash(x) === squash(n));
    return hit || n;
  }

  /**
   * The choices for the editor's two columns. The radio's own lists when known,
   * else the fixed ones. A saved name the list lacks is kept on the end, so
   * opening the editor never silently drops an operator's choice.
   * @param {{rxList?: string[], txList?: string[], map?: object}} opts
   * @returns {{rx: string[], tx: string[]}}
   */
  function antennaChoices(opts) {
    const o = opts || {};
    const rx = (o.rxList && o.rxList.length ? o.rxList : FALLBACK_RX).slice();
    const tx = (o.txList && o.txList.length ? o.txList : FALLBACK_TX).slice();
    const map = o.map && typeof o.map === 'object' ? o.map : {};
    for (const band of Object.keys(map)) {
      const e = map[band] || {};
      const r = matchToList(e.rx, rx);
      const t = matchToList(e.tx, tx);
      if (r && !rx.includes(r)) rx.push(r);
      if (t && !tx.includes(t)) tx.push(t);
    }
    return { rx, tx };
  }

  /** True when any band has an RX or TX antenna set. */
  function mapInUse(map) {
    if (!map || typeof map !== 'object') return false;
    return Object.keys(map).some((b) => {
      const e = map[b];
      return !!(e && typeof e === 'object' && (normalizeName(e.rx) || normalizeName(e.tx)));
    });
  }

  /** A saved map cleaned for storage: legacy names mapped, empty bands dropped. */
  function cleanMap(map) {
    const out = {};
    if (!map || typeof map !== 'object') return out;
    for (const band of Object.keys(map)) {
      const e = map[band];
      if (!e || typeof e !== 'object') continue;
      const rx = normalizeName(e.rx);
      const tx = normalizeName(e.tx);
      if (rx || tx) out[band] = { rx, tx };
    }
    return out;
  }

  /**
   * What to send for a tune onto `band`.
   *
   * Nothing at all when no band has an entry: the operator never used the
   * feature and the radio's own selection stands. Otherwise:
   *   tx = the band's TX if set (else left alone);
   *   rx = the band's RX if set, else the band's TX, else the slice's current
   *        TX antenna as the radio last reported it.
   * A port the slice is already on is not sent again (when the radio's
   * read-back is known).
   *
   * @param {object} p
   * @param {object} p.map            rig.flexBandAntennaMap
   * @param {string} p.band           '40m'
   * @param {object} [p.slice]        { rxant, txant, rxList, txList } as the radio reported
   * @returns {null | {rx: string, tx: string, rxFrom: 'band'|'band-tx'|'radio-tx'|'', band: string}}
   */
  function pickBandAntenna(p) {
    const { map, band } = p || {};
    if (!band || !mapInUse(map)) return null;
    const s = (p && p.slice) || {};
    const rxList = Array.isArray(s.rxList) ? s.rxList : [];
    const txList = Array.isArray(s.txList) ? s.txList : [];
    const e = (map[band] && typeof map[band] === 'object') ? map[band] : {};
    const bandRx = matchToList(e.rx, rxList);
    const bandTx = matchToList(e.tx, txList);
    const curRx = normalizeName(s.rxant);
    const curTx = normalizeName(s.txant);

    let rx = '';
    let rxFrom = '';
    if (bandRx) { rx = bandRx; rxFrom = 'band'; }
    else if (bandTx) { rx = matchToList(bandTx, rxList); rxFrom = 'band-tx'; }
    else if (curTx) { rx = matchToList(curTx, rxList); rxFrom = 'radio-tx'; }

    let tx = bandTx;
    if (rx && curRx && rx === curRx) rx = '';
    if (tx && curTx && tx === curTx) tx = '';
    if (!rx && !tx) return null;
    return { rx, tx, rxFrom: rx ? rxFrom : '', band };
  }

  return {
    BANDS, FALLBACK_RX, FALLBACK_TX, LEGACY,
    normalizeName, parseAntList, matchToList, antennaChoices, mapInUse, cleanMap, pickBandAntenna,
  };
}));
