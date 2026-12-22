// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// The places Settings > Station offers as "Home state / province": every US
// state in the county list, then the Canadian provinces and territories
// (a VE operator, 2026-12-21: "home state and home county does not list your
// fans in Canada"). The value saved is the two-letter code ADIF uses for
// MY_STATE in both countries (the same codes as lib/activation-map-data.js).
// Canada has no county in ADIF or LoTW, so a province has no county list and
// MY_CNTY stays blank (lib/station-county.js writes a county only when one is
// set).
//
// Dual-mode: require() in Node/tests, window.HomeRegion in the main window.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HomeRegion = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CA_PROVINCES = [
    ['AB', 'Alberta'], ['BC', 'British Columbia'], ['MB', 'Manitoba'], ['NB', 'New Brunswick'],
    ['NL', 'Newfoundland and Labrador'], ['NS', 'Nova Scotia'], ['NT', 'Northwest Territories'],
    ['NU', 'Nunavut'], ['ON', 'Ontario'], ['PE', 'Prince Edward Island'], ['QC', 'Quebec'],
    ['SK', 'Saskatchewan'], ['YT', 'Yukon'],
  ];
  const CA_CODES = new Set(CA_PROVINCES.map((r) => r[0]));

  function code(v) { return v == null ? '' : String(v).trim().toUpperCase(); }

  /** A Canadian province or territory code. */
  function isCanadianProvince(v) { return CA_CODES.has(code(v)); }

  /** The county rows for a state, or [] (always [] for a province). */
  function countiesFor(countyList, v) {
    const rows = countyList && countyList[code(v)];
    return Array.isArray(rows) ? rows : [];
  }

  /**
   * The option groups for the home state select.
   * @param {object} countyList  state code -> county rows (US only)
   * @returns {Array<{label: string, options: Array<[string, string]>}>}
   */
  function stateGroups(countyList) {
    const us = Object.keys(countyList || {}).map(code).filter((c) => /^[A-Z]{2}$/.test(c) && !CA_CODES.has(c)).sort();
    return [
      { label: 'United States', options: us.map((c) => [c, c]) },
      { label: 'Canada', options: CA_PROVINCES.map(([c, name]) => [c, c + ' ' + name]) },
    ];
  }

  return { CA_PROVINCES, isCanadianProvince, countiesFor, stateGroups };
});
