// K and A use the same thresholds and descriptions in both Conditions displays.
(function (root) {
  'use strict';

  function index(value, good, warn, labels) {
    if (!Number.isFinite(value)) return { value: '—', tone: '', label: 'unavailable' };
    const tone = value <= good ? 'good' : value <= warn ? 'warn' : 'bad';
    return { value, tone, label: labels.find(([max]) => value <= max)[1] };
  }

  function describe(data) {
    return {
      k: index(data?.kIndex, 2, 4, [
        [1, 'very quiet'], [2, 'quiet'], [3, 'unsettled'], [4, 'active'],
        [5, 'minor storm'], [6, 'moderate storm'], [7, 'strong storm'], [Infinity, 'severe storm'],
      ]),
      a: index(data?.aIndex, 7, 20, [
        [7, 'quiet'], [15, 'unsettled'], [30, 'active'], [50, 'minor storm'], [Infinity, 'major storm'],
      ]),
    };
  }

  if (typeof module !== 'undefined') module.exports = { describe };
  if (root) root.GeomagneticIndices = { describe };
})(typeof window !== 'undefined' ? window : null);
