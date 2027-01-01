module.exports = function startSolar({
  windows, serverOwner, sendCatLog, getWindows,
}) {
let win = null;
let remoteServer = null;
windows.watch('main', (w) => { win = w; });
serverOwner.watch((rs) => { remoteServer = rs; });

// --- Solar / propagation data ---
// Original scope was the three status-bar pills (SFI/A/K). The Conditions
// view in the More dropdown needs the rest of the hamqsl XML (band-by-band
// day/night ratings, VHF/E-skip, X-ray, 304Å, MUF, signal noise, aurora,
// solar wind, Bz) plus NOAA SWPC pieces hamqsl doesn't carry — last-24h Kp
// for a sparkline and recent storm/flare alerts. We always include the
// flat sfi/aIndex/kIndex keys at the top of the payload so the existing
// pill listener and the VFO popout don't have to change. K3SBP 2026-05-16.
let _cachedSolarData = null;
let _cachedKpHistory = null;     // [{time_tag, kp}, ...] last 24h
let _cachedSwpcAlerts = null;    // [{issued, message, ...}, ...] last 24h

function _matchTag(body, tag) {
  const re = new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*<\\/${tag}>`, 'i');
  const m = body.match(re);
  return m ? m[1].trim() : null;
}

function _parseHamqslBandConditions(body) {
  // <calculatedconditions> wraps <band name="80m-40m" time="day">Good</band>
  // entries. Return [{band, time, condition}, ...].
  const out = [];
  const block = (body.match(/<calculatedconditions>([\s\S]*?)<\/calculatedconditions>/i) || [])[1] || '';
  const re = /<band\s+name="([^"]+)"\s+time="([^"]+)"\s*>\s*([^<]+?)\s*<\/band>/gi;
  let m;
  while ((m = re.exec(block)) !== null) {
    out.push({ band: m[1], time: m[2].toLowerCase(), condition: m[3].trim() });
  }
  return out;
}

function _parseHamqslVhfConditions(body) {
  // <calculatedvhfconditions> wraps
  //   <phenomenon name="vhf-aurora" location="northern_hemi">Band Closed</phenomenon>
  const out = [];
  const block = (body.match(/<calculatedvhfconditions>([\s\S]*?)<\/calculatedvhfconditions>/i) || [])[1] || '';
  const re = /<phenomenon\s+name="([^"]+)"\s+location="([^"]+)"\s*>\s*([^<]+?)\s*<\/phenomenon>/gi;
  let m;
  while ((m = re.exec(block)) !== null) {
    out.push({ phenomenon: m[1], location: m[2], status: m[3].trim() });
  }
  return out;
}

function currentSolar() {
  return {
    ..._cachedSolarData,
    kpHistory: _cachedKpHistory,
    alerts: _cachedSwpcAlerts,
  };
}

function _broadcastSolar() {
  const { vfoPopoutWin, conditionsPopoutWin } = getWindows();
  const payload = currentSolar();
  if (win && !win.isDestroyed()) win.webContents.send('solar-data', payload);
  if (vfoPopoutWin && !vfoPopoutWin.isDestroyed()) vfoPopoutWin.webContents.send('solar-data', payload);
  if (conditionsPopoutWin && !conditionsPopoutWin.isDestroyed()) conditionsPopoutWin.webContents.send('solar-data', payload);
  // ECHOCAT clients get the same blob (cached server-side for hydration) -
  // the web client had no solar surface at all (LZ3AW item 11).
  if (remoteServer && remoteServer.running) remoteServer.sendSolarData(payload);
}

function fetchSolarData() {
  const https = require('https');
  const req = https.get('https://www.hamqsl.com/solarxml.php', { timeout: 10000 }, (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      const sfi = parseInt(_matchTag(body, 'solarflux') || '', 10);
      const aIndex = parseInt(_matchTag(body, 'aindex') || '', 10);
      const kIndex = parseInt(_matchTag(body, 'kindex') || '', 10);
      const haveSfi = !Number.isNaN(sfi);
      const haveA   = !Number.isNaN(aIndex);
      const haveK   = !Number.isNaN(kIndex);
      // hamqsl occasionally serves an HTML error page (overload, scheduled
      // maintenance, DNS hiccup). The old code bailed entirely when any of
      // the three didn't parse — the user saw "—" indefinitely with no clue
      // why (N5WBL 2026-05-23). Now: take what we got, fall back to NOAA
      // SWPC for the rest, log the upstream failure once per fetch.
      if (!haveSfi && !haveA && !haveK) {
        sendCatLog('[Conditions] hamqsl returned no SFI/A/K — falling back to SWPC');
      }
      const prev = _cachedSolarData || {};
      const bands = _parseHamqslBandConditions(body);
      const vhf   = _parseHamqslVhfConditions(body);
      _cachedSolarData = {
        sfi:    haveSfi ? sfi    : (prev.sfi != null    ? prev.sfi    : null),
        aIndex: haveA   ? aIndex : (prev.aIndex != null ? prev.aIndex : null),
        kIndex: haveK   ? kIndex : (prev.kIndex != null ? prev.kIndex : null),
        // Optional / softer fields — keep prior cached value if hamqsl
        // didn't carry it this round, so they don't blink to em-dash.
        sunspots: parseInt(_matchTag(body, 'sunspots') || '', 10) || prev.sunspots || null,
        xray: _matchTag(body, 'xray') || prev.xray,
        heliumLine: _matchTag(body, 'heliumline') || prev.heliumLine,
        protonFlux: _matchTag(body, 'protonflux') || prev.protonFlux,
        electronFlux: _matchTag(body, 'electonflux') || prev.electronFlux,
        aurora: _matchTag(body, 'aurora') || prev.aurora,
        normalization: _matchTag(body, 'normalization') || prev.normalization,
        latDegree: _matchTag(body, 'latdegree') || prev.latDegree,
        solarWind: _matchTag(body, 'solarwind') || prev.solarWind,
        magneticField: _matchTag(body, 'magneticfield') || prev.magneticField,
        geomagField: _matchTag(body, 'geomagfield') || prev.geomagField,
        signalNoise: _matchTag(body, 'signalnoise') || prev.signalNoise,
        muf: _matchTag(body, 'muf') || prev.muf,
        fof2: _matchTag(body, 'fof2') || prev.fof2,
        kIndexNt: _matchTag(body, 'kindexnt') || prev.kIndexNt,
        updated: _matchTag(body, 'updated') || prev.updated,
        bands: bands.length ? bands : prev.bands,
        vhf:   vhf.length   ? vhf   : prev.vhf,
      };
      _applySwpcFallbacks();
      _broadcastSolar();
    });
  });
  req.on('error', (err) => {
    sendCatLog(`[Conditions] hamqsl fetch failed: ${err.message} — using SWPC fallback`);
    _applySwpcFallbacks();
    _broadcastSolar();
  });
}

// --- SWPC fallback for SFI / Ap / Kp ---
// Used when hamqsl is unreachable or returns a malformed page. SWPC publishes
// the 10.7 cm flux on its own short JSON; Kp is already cached by
// fetchKpHistory. The A-index (24-hour averaged ap) is derived from the same
// 8-sample Kp history via the standard Kp→ap table.
let _cachedSwpcSfi = null;
const _KP_TO_AP_INT = [0, 4, 7, 15, 27, 48, 80, 132, 207, 400]; // Kp 0..9 → ap
function _kpToAp(kp) {
  if (!Number.isFinite(kp) || kp <= 0) return 0;
  if (kp >= 9) return 400;
  const lo = Math.floor(kp), hi = Math.min(lo + 1, 9), f = kp - lo;
  return Math.round(_KP_TO_AP_INT[lo] * (1 - f) + _KP_TO_AP_INT[hi] * f);
}
function _applySwpcFallbacks() {
  if (!_cachedSolarData) _cachedSolarData = {};
  const d = _cachedSolarData;
  if (d.sfi == null && _cachedSwpcSfi != null) d.sfi = _cachedSwpcSfi;
  if (_cachedKpHistory && _cachedKpHistory.length) {
    if (d.kIndex == null) {
      const latest = _cachedKpHistory[_cachedKpHistory.length - 1];
      if (Number.isFinite(latest.kp)) d.kIndex = Math.round(latest.kp);
    }
    if (d.aIndex == null) {
      const aps = _cachedKpHistory.map((s) => _kpToAp(s.kp));
      d.aIndex = Math.round(aps.reduce((a, b) => a + b, 0) / aps.length);
    }
  }
}
function fetchSwpcSfi() {
  const https = require('https');
  const req = https.get('https://services.swpc.noaa.gov/products/summary/10cm-flux.json',
    { timeout: 10000 }, (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      try {
        const data = JSON.parse(body);
        const flux = parseInt(data.Flux, 10);
        if (Number.isFinite(flux)) _cachedSwpcSfi = flux;
      } catch { /* malformed feed; keep prior */ }
    });
  });
  req.on('error', () => { /* network blip; keep prior */ });
}

// 24-hour planetary Kp from NOAA SWPC. Their feed returns a CSV-ish array
// where row 0 is the header and the rest are [time_tag, Kp, ...]. We keep
// only the last 24 hours (8 samples) so the renderer can plot a sparkline.
function fetchKpHistory() {
  const https = require('https');
  const req = https.get('https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json', { timeout: 10000 }, (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      try {
        const rows = JSON.parse(body);
        if (!Array.isArray(rows) || !rows.length) return;
        // SWPC returns array-of-objects: [{time_tag, Kp, a_running, station_count}, ...]
        // (Their older CSV-style "header row + arrays" format is gone as of
        // mid-2026. Sample row: {"time_tag":"2026-05-16T09:00:00","Kp":3.67}.)
        const last = rows.slice(-8); // 8 x 3h = 24h
        _cachedKpHistory = last.map((r) => ({
          time: (r.time_tag || '').replace('T', ' '),
          kp: Number(r.Kp),
        })).filter((s) => !Number.isNaN(s.kp));
        _broadcastSolar();
      } catch { /* feed malformed; ignore */ }
    });
  });
  req.on('error', () => { /* network blip; keep cached */ });
}

// SWPC alerts feed — space-weather warnings, watches, alerts. Keep the
// last 24 hours so the Conditions view can show a recent-activity list.
function fetchSwpcAlerts() {
  const https = require('https');
  const req = https.get('https://services.swpc.noaa.gov/products/alerts.json', { timeout: 10000 }, (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      try {
        const all = JSON.parse(body);
        if (!Array.isArray(all)) return;
        const cutoff = Date.now() - 24 * 3600 * 1000;
        _cachedSwpcAlerts = all.filter((a) => {
          if (!a || !a.issue_datetime) return false;
          // SWPC uses "YYYY-MM-DD HH:MM:SS.fff" (no Z); treat as UTC.
          const t = Date.parse(a.issue_datetime.replace(' ', 'T') + 'Z');
          return !Number.isNaN(t) && t >= cutoff;
        }).slice(0, 20); // hard cap so a storm cluster doesn't flood IPC
        _broadcastSolar();
      } catch { /* feed malformed; ignore */ }
    });
  });
  req.on('error', () => { /* network blip; keep cached */ });
}

function fetchAllSolar() {
  fetchSolarData();
  fetchKpHistory();
  fetchSwpcSfi();    // populates _cachedSwpcSfi so the hamqsl-failure path has SFI
  fetchSwpcAlerts();
}

function cachedSolarData() { return _cachedSolarData; }
function showSolarConditions() {
  if (_cachedSolarData) _broadcastSolar();
  else fetchAllSolar();
}

return {
  fetchAllSolar, currentSolar, cachedSolarData, showSolarConditions,
};
};
