// The US county list, and the county chosen for a park. Filling a contact from them stays in main.js.
const fs = require('fs');
const path = require('path');
const { parkStatesFromLocation } = require('../lib/pota');
const StationCounty = require('../lib/station-county');

module.exports = function startCounties({
  appRoot, ipcMain, windows, getSettings, saveSettings, sendCatLog, parkByRef, pushActivatorStateToPhone,
}) {
let win = null;
windows.watch('main', (w) => { win = w; });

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

/** The operator's county choice for one park, remembered per park. */
function setParkCounty(ref, state, county, origin) {
  const settings = getSettings();
  const r = String(ref || '').trim().toUpperCase();
  if (!StationCounty.isUsParkRef(r)) return { ok: false, error: 'Counties are for US parks only' };
  const st = String(state || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(st)) return { ok: false, error: 'Pick the state first' };
  const c = county ? StationCounty.knownCounty(usCounties(), st, county) : '';
  if (county && !c) return { ok: false, error: `${county} is not a ${st} county LoTW knows` };
  if (!settings.parkCounties || typeof settings.parkCounties !== 'object') settings.parkCounties = {};
  if (c) settings.parkCounties[r] = { state: st, county: c };
  else delete settings.parkCounties[r];
  saveSettings(settings);
  sendCatLog(c ? `[county] ${r}: ${c}, ${st} on every contact from this park (${origin})` : `[county] ${r}: county cleared (${origin})`);
  try { pushActivatorStateToPhone(); } catch {}
  if (origin !== 'activation bar' && win && !win.isDestroyed()) win.webContents.send('park-county-changed', { ref: r });
  return { ok: true, ref: r, state: st, county: c };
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
  ipcMain.handle('park-county-set', (_e, o = {}) => setParkCounty(o.ref, o.state, o.county, 'activation bar'));
}

return { register, usCounties, activatorCountyState, setParkCounty };
};
