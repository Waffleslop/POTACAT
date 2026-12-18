'use strict';
// The operator's own spot-hiding choices that the desktop spot table applies
// and ECHOCAT used to miss (#1291): Hide QRT spots, Hide worked parks and Max
// distance. The desktop applies them before it sends spots to the operator's
// own ECHOCAT devices (phone and ECHOCAT Web), so a spot hidden on the desktop
// is hidden there too. A Guest Pass device gets the full list: the owner's
// worked parks and choices are not the guest's (lib/remote-server.js).
//
// The table's own copy of these rules is in renderer/app.js getFiltered; the
// test (test/spot-hide-rules-test.js) holds both to the same conditions.
// Out-of-privilege hiding is not here: ECHOCAT already applies it itself from
// the settings it is sent, and a guest is exempt from it.

const MI_TO_KM = 1.60934;

/**
 * The rules from the desktop's settings.
 * @param {object} settings      the desktop settings
 * @param {Iterable<string>} workedParks  park references the operator has worked
 */
function rulesFromSettings(settings, workedParks) {
  const s = settings || {};
  const maxDist = parseInt(s.maxDist, 10) || 0;
  return {
    hideQrt: s.hideQrt !== false, // on by default, as on the desktop
    hideWorkedParks: s.hideWorkedParks === true,
    workedParks: workedParks instanceof Set ? workedParks : new Set(workedParks || []),
    // Max distance is stored in the operator's unit; spot distances are miles.
    maxDistMi: maxDist > 0 ? (s.distUnit === 'km' ? maxDist / MI_TO_KM : maxDist) : 0,
  };
}

/** True when the operator's own choices hide this spot. Net spots always show. */
function hiddenByOperator(spot, rules) {
  const s = spot || {};
  const r = rules || {};
  if (s.source === 'net') return false;
  if (r.hideQrt && s.comments && String(s.comments).toLowerCase().includes('qrt')) return true;
  if (r.hideWorkedParks && s.source === 'pota' && s.reference && r.workedParks && r.workedParks.has(s.reference)) return true;
  if (r.maxDistMi > 0 && s.distance != null && s.distance > r.maxDistMi) return true;
  return false;
}

/** The list for the operator's own ECHOCAT devices. */
function filterForOwner(spots, rules) {
  return (Array.isArray(spots) ? spots : []).filter((s) => !hiddenByOperator(s, rules));
}

module.exports = { rulesFromSettings, hiddenByOperator, filterForOwner, MI_TO_KM };
