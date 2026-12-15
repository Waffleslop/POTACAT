/**
 * MSK144 dial frequencies, T/R periods and IARU regions (#685).
 *
 * Dual-mode: require() in main and tests, window.Msk144Dials in the pop-out
 * and ECHOCAT Web. One table for every surface.
 *
 * Dials (MHz, USB) are WSJT-X 3.0.2's default frequency list,
 * models/FrequencyList.cpp:301-303, 319, 327-328, 341 (commit 967c85a6).
 * A band with no entry for a region is simply not offered there; the
 * operator can still tune by hand.
 *
 * T/R defaults are WSJT-X's (widgets/mainwindow.cpp:1774-1776): 15 s on
 * 6 m and 4 m, 30 s on 2 m and above. Only 15 and 30 are offered.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.Msk144Dials = api;
  else if (root) root.Msk144Dials = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MSK144_BAND_FREQS = {
    R1: { '6m': 50.380, '4m': 70.230, '2m': 144.360, '70cm': 432.360 },
    R2: { '6m': 50.260, '2m': 144.150, '70cm': 432.360 },
    R3: { '6m': 50.260, '70cm': 432.360 },
  };
  const BANDS = ['6m', '4m', '2m', '70cm'];
  const TR_PERIODS = [15, 30];
  const REGIONS = ['R1', 'R2', 'R3'];

  // cty.dat puts these entities in Asia, but they are in IARU Region 1.
  const ASIA_IN_R1 = new Set([
    'ASIATIC RUSSIA', 'KALININGRAD', 'KAZAKHSTAN', 'UZBEKISTAN', 'KYRGYZSTAN', 'TAJIKISTAN',
    'TURKMENISTAN', 'GEORGIA', 'ARMENIA', 'AZERBAIJAN', 'ASIATIC TURKEY', 'ISRAEL', 'JORDAN',
    'LEBANON', 'SYRIA', 'IRAQ', 'SAUDI ARABIA', 'KUWAIT', 'BAHRAIN', 'QATAR', 'UNITED ARAB EMIRATES',
    'OMAN', 'YEMEN', 'CYPRUS', 'UK SOV BASE AREAS ON CYPRUS', 'MONGOLIA', 'PALESTINE',
  ]);
  // cty.dat puts these in Oceania, but they are in IARU Region 2.
  const OCEANIA_IN_R2 = new Set(['HAWAII', 'KURE ISLAND', 'MIDWAY ISLAND', 'JOHNSTON ISLAND', 'PALMYRA & JARVIS ISLANDS']);

  /**
   * IARU region from the operator's own DXCC entity ({ name, continent } as
   * cty resolves it). An approximation from the continent plus the entities
   * that cross it; the pop-out's region dropdown overrides it. Unknown: R2.
   */
  function regionForEntity(entity) {
    if (!entity) return 'R2';
    const name = String(entity.name || '').toUpperCase();
    const cont = String(entity.continent || '').toUpperCase();
    if (OCEANIA_IN_R2.has(name)) return 'R2';
    if (ASIA_IN_R1.has(name)) return 'R1';
    if (cont === 'EU' || cont === 'AF') return 'R1';
    if (cont === 'NA' || cont === 'SA') return 'R2';
    if (cont === 'AS' || cont === 'OC') return 'R3';
    return 'R2';
  }

  function normRegion(r) {
    const u = String(r || '').toUpperCase();
    return REGIONS.includes(u) ? u : null;
  }

  /** { '6m': 50.26, ... } for a region (R2 when unknown). */
  function dialsFor(region) {
    return Object.assign({}, MSK144_BAND_FREQS[normRegion(region) || 'R2']);
  }

  /** MHz for one band in one region, or null when that region lists none. */
  function dialMHz(band, region) {
    const t = MSK144_BAND_FREQS[normRegion(region) || 'R2'];
    const v = t[String(band || '').toLowerCase()];
    return typeof v === 'number' ? v : null;
  }

  /** WSJT-X's default T/R period for a band: 15 s on 6 m and 4 m, else 30 s. */
  function defaultTrSec(band) {
    const b = String(band || '').toLowerCase();
    return (b === '6m' || b === '4m') ? 15 : 30;
  }

  /** The period in use: an explicit 15 or 30 wins, anything else is the band default. */
  function trSecFor(setting, band) {
    const n = Number(setting);
    return TR_PERIODS.includes(n) ? n : defaultTrSec(band);
  }

  /** Sh messages are offered on 2 m and above only (little or no use on 6 m and 4 m). */
  function shOffered(band) {
    const b = String(band || '').toLowerCase();
    return b === '2m' || b === '1.25m' || b === '70cm' || b === '33cm' || b === '23cm';
  }

  return { MSK144_BAND_FREQS, BANDS, TR_PERIODS, REGIONS, regionForEntity, normRegion, dialsFor, dialMHz, defaultTrSec, trSecFor, shOffered };
});
