// The US county list, and what a device shows for a park's county. Choosing a park's county (setParkCounty) and
// filling a contact from it stay in main.js.
const fs = require('fs');
const path = require('path');
const { parkStatesFromLocation } = require('../lib/pota');
const StationCounty = require('../lib/station-county');

module.exports = function startCounties({
  appRoot, ipcMain, getSettings, sendCatLog, parkByRef,
}) {
// ── The county list LoTW accepts (assets/geo/us-counties.json, from TQSL) ──
let _usCounties = null;
function usCounties() {
  if (_usCounties) return _usCounties;
  try { _usCounties = JSON.parse(fs.readFileSync(path.join(appRoot, 'assets', 'geo', 'us-counties.json'), 'utf8')).states || {}; }
  catch (err) { sendCatLog('[county] county list unavailable: ' + (err && err.message || err)); _usCounties = {}; }
  return _usCounties;
}
/** A device's view of the park county: the choice, and the counties to pick from. */
function activatorCountyState(ref) {
  const r = String(ref || '').toUpperCase();
  if (!r || !StationCounty.isUsParkRef(r)) return { county: null, countyChoices: null };
  let park = null;
  try { park = parkByRef(r) || null; } catch {}
  const list = usCounties();
  const states = (park ? parkStatesFromLocation(park.locationDesc || '') : []).filter((st) => list[st]);
  const counties = {};
  for (const st of states) counties[st] = list[st].map((c) => c[0]);
  return { county: (getSettings().parkCounties && getSettings().parkCounties[r]) || null, countyChoices: { states, counties } };
}

// Called by main.js at start, where these handlers have always been registered.
function register() {
  ipcMain.handle('county-list', () => usCounties());
  ipcMain.handle('park-county-get', (_e, ref) => {
    const r = String(ref || '').trim().toUpperCase();
    if (!StationCounty.isUsParkRef(r)) return { ref: r, us: false };
    let park = null;
    try { park = parkByRef(r) || null; } catch {}
    const states = park ? parkStatesFromLocation(park.locationDesc || '') : [];
    const choice = (getSettings().parkCounties && getSettings().parkCounties[r]) || null;
    return { ref: r, us: true, states, choice };
  });
}

return { register, usCounties, activatorCountyState };
};
