// What Pat is told about propagation and position: which VOACAP it ranks gateways with, and the grid's centre for its forms.
const fs = require('fs');
const path = require('path');
const WinlinkPat = require('../lib/winlink-pat');
const WinlinkGpsd = require('../lib/winlink-gpsd'); // #346: the Settings grid's centre for Pat's forms, as a GPSd on 127.0.0.1

module.exports = function startWinlinkPosition({
  settingsOwner, winlinkLog,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

/**
 * Which propagation engine Pat gets (lib/winlink-pat.js predictionConfig):
 * the operator's own VOACAP when one is installed, else POTACAT's hosted one,
 * else nothing when they turned ranking off. Logged once per launch so the
 * gateway order is explainable from the log.
 */
function winlinkPredictionConfig() {
  const enabled = settings.winlinkPrediction !== false;
  let localVoacap = false;
  if (enabled) {
    if (process.platform === 'win32') {
      try { fs.accessSync('C:\\itshfbc\\bin_win\\voacapw.exe'); localVoacap = true; } catch { /* none */ }
    } else {
      localVoacap = (process.env.PATH || '').split(path.delimiter).some((d) => {
        try { fs.accessSync(path.join(d, 'voacapl'), fs.constants.X_OK); return true; } catch { return false; }
      });
    }
  }
  const cfg = WinlinkPat.predictionConfig({ enabled, localVoacap, serviceUrl: settings.winlinkPredictionUrl, serviceUp: _voacapService.up });
  const how = cfg.engine === 'voacap' ? 'your own VOACAP install'
    : cfg.engine !== 'disabled' ? `POTACAT's VOACAP service (${cfg.voacap_api.base_url})`
    : enabled ? `nearest first this run — POTACAT's VOACAP service is not available (${_voacapService.why})`
    : 'off — gateways nearest first';
  if (how !== _winlinkPredictionLogged) { _winlinkPredictionLogged = how; winlinkLog(`gateway ranking: ${how}`); }
  return cfg;
}
let _winlinkPredictionLogged = '';
// POTACAT's hosted VOACAP, checked once per Winlink start (#278). null = not
// checked; false = checked and not there, so Pat is not pointed at it.
const _voacapService = { up: null, why: '' };
async function winlinkCheckVoacapService() {
  if (settings.winlinkPrediction === false) return;
  const base = String(settings.winlinkPredictionUrl || '').trim().replace(/\/+$/, '') || WinlinkPat.PAT_DEFAULTS.predictionUrl;
  let status = 0, error = '';
  try {
    const r = await fetch(`${base}/version`, { signal: AbortSignal.timeout(5000) });
    status = r.status;
  } catch (e) { error = (e && (e.name === 'TimeoutError' ? 'no answer in 5 s' : e.message)) || String(e); }
  const v = WinlinkPat.voacapServiceVerdict({ status, error });
  _voacapService.up = v.use;
  _voacapService.why = v.why;
}

// #346: Pat's forms read the position from GPSd only; POTACAT answers as one,
// with the centre of the Settings grid (no grid: no fix). 127.0.0.1 on a port
// chosen at start; only POTACAT's own Pat config points at it.
let _winlinkGpsd = null;
async function startWinlinkGpsd() {
  if (_winlinkGpsd) return;
  const g = WinlinkGpsd.createGridGpsd({ getGrid: () => settings.grid });
  try {
    await g.start();
    _winlinkGpsd = g;
    winlinkLog(`forms: the grid's position for Pat's forms on 127.0.0.1:${g.port}`);
  } catch (e) {
    winlinkLog(`forms: no position for Pat's forms (${e.message})`);
  }
}
function stopWinlinkGpsd() {
  if (!_winlinkGpsd) return;
  _winlinkGpsd.stop().catch(() => {});
  _winlinkGpsd = null;
}

// Replaced at every start and stop: main.js asks for it each time.
function currentWinlinkGpsd() { return _winlinkGpsd; }

return {
  winlinkPredictionConfig, _voacapService, winlinkCheckVoacapService, currentWinlinkGpsd, startWinlinkGpsd, stopWinlinkGpsd,
};
};
