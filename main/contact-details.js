// Earlier contacts with a call (an index of the log, which it only reads) and the Contact details window.
const fs = require('fs');
const path = require('path');
const ContactCard = require('../lib/contact-card');
const JtcatParser = require('../renderer/jtcat-parser');
const { parseAllRawQsos } = require('../lib/adif');
const { adifAppMode } = require('../lib/adif-mode');
const { resolveOperatingCall, resolveZones } = require('../lib/cty');
const { dxccCodeForEntity } = require('../lib/dxcc-codes');

module.exports = function startContactDetails({
  settingsOwner, ctyOwner, appRoot, app, BrowserWindow, contactWeather, qrz, qsoLogPath, getCallAreaCoords, sendCatLog,
  getThemeWindowBg, windowFrame, getIconPath, rememberWindowPlace, themeQuery,
}) {
let settings = null;
let ctyDb = null;
settingsOwner.watch((s) => { settings = s; });
ctyOwner.watch((db) => { ctyDb = db; });

let contactCardWin = null;   // Contact details: Details in the Logbook and in Log QSO (lib/contact-card.js)
let contactCardReq = null;   // what it shows: { call, idx, identity }
let contactCardSeq = 0;      // the newest request wins when two answers race
let qsoDetails = new Map(); // callsign -> [{date, time, mode, freq, band, comment, ref}, ...]

// --- qsoDetails index — for the ragchew log pop-out ---

/** Strip a /SUFFIX so K3SBP/4 and K3SBP both index under K3SBP. */
function normalizeCallForIndex(call) {
  return String(call || '').toUpperCase().split('/')[0].trim();
}

/** Pick the best-available reference from an ADIF record (POTA/SOTA/WWFF/etc). */
function adifRef(rec) {
  const sp = ContactCard.sigPair(rec); // SIG + SIG_INFO, or a SIG-less POTA/WWFF-shaped SIG_INFO (#1099)
  if (sp) return `${sp[0]} ${sp[1]}`;
  if (rec.POTA_REF) return `POTA ${rec.POTA_REF.toUpperCase()}`;
  if (rec.SOTA_REF) return `SOTA ${rec.SOTA_REF.toUpperCase()}`;
  if (rec.WWFF_REF) return `WWFF ${rec.WWFF_REF.toUpperCase()}`;
  return '';
}

/** Confirmations on an ADIF record as letters: L LoTW, P paper card, E eQSL (Contact details). */
function qslLetters(rec) {
  const yes = (v) => /^[YV]$/i.test(String(v || '').trim());
  return (yes(rec.LOTW_QSL_RCVD) ? 'L' : '') + (yes(rec.QSL_RCVD) ? 'P' : '') + (yes(rec.EQSL_QSL_RCVD) ? 'E' : '');
}

/** Convert ADIF FREQ (MHz string) to integer kHz, e.g. "14.074" → 14074. */
function adifFreqToKhz(freq) {
  if (!freq) return null;
  const mhz = parseFloat(freq);
  if (!isFinite(mhz)) return null;
  return Math.round(mhz * 1000);
}

/** Build qsoDetails Map by parsing the full ADIF log. */
function buildQsoDetailsIndex() {
  qsoDetails = new Map();
  const logPath = qsoLogPath(); // the default log too (#1364)
  if (!fs.existsSync(logPath)) return;
  try {
    const all = parseAllRawQsos(logPath);
    for (const rec of all) {
      const key = normalizeCallForIndex(rec.CALL);
      if (!key) continue;
      const entry = {
        call: rec.CALL || key,
        date: rec.QSO_DATE || '',
        time: rec.TIME_ON || '',
        mode: adifAppMode(rec.MODE, rec.SUBMODE),
        freq: adifFreqToKhz(rec.FREQ),
        band: rec.BAND || '',
        comment: rec.COMMENT || '',
        ref: adifRef(rec),
        // For Contact details: confirmed or not, and what the log knows of the station.
        qsl: qslLetters(rec),
        rstSent: rec.RST_SENT || '',
        rstRcvd: rec.RST_RCVD || '',
        name: rec.NAME || '',
        qth: rec.QTH || '',
        state: rec.STATE || '',
        grid: rec.GRIDSQUARE || '',
      };
      if (!qsoDetails.has(key)) qsoDetails.set(key, []);
      qsoDetails.get(key).push(entry);
    }
    // Newest-first within each callsign's list.
    for (const list of qsoDetails.values()) {
      list.sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));
    }
  } catch (err) {
    console.error('[qsoDetails] failed to build index:', err.message);
  }
}

/** Push a freshly-saved QSO into the in-memory index without re-parsing the log. */
function appendToQsoDetailsIndex(qsoData) {
  if (!qsoData || !qsoData.callsign) return;
  const key = normalizeCallForIndex(qsoData.callsign);
  if (!key) return;
  // qsoData fields come from the renderer's save form. Frequency arrives as
  // string kHz; we store as integer kHz for consistency with parsed records.
  const freq = qsoData.frequency != null ? Math.round(parseFloat(qsoData.frequency)) : null;
  const ref = qsoData.sig && qsoData.sigInfo
    ? `${String(qsoData.sig).toUpperCase()} ${String(qsoData.sigInfo).toUpperCase()}`
    : (qsoData.potaRef ? `POTA ${qsoData.potaRef}` : '');
  const entry = {
    call: qsoData.callsign,
    date: (qsoData.qsoDate || '').replace(/-/g, ''),
    time: (qsoData.timeOn || '').replace(/:/g, ''),
    mode: qsoData.mode || '',
    freq: isFinite(freq) ? freq : null,
    band: qsoData.band || '',
    comment: qsoData.comment || '',
    ref,
    rstSent: qsoData.rstSent || '',
    rstRcvd: qsoData.rstRcvd || '',
    grid: qsoData.gridsquare || qsoData.grid || '',
  };
  if (!qsoDetails.has(key)) qsoDetails.set(key, []);
  // Insert at front (newest-first invariant).
  qsoDetails.get(key).unshift(entry);
}

/** Look up past QSOs for a callsign. Optional `limit` caps the result. */
function lookupPastQsos(call, limit) {
  const key = normalizeCallForIndex(call);
  const list = qsoDetails.get(key) || [];
  return limit ? list.slice(0, limit) : list.slice();
}

// --- Contact details (Discord "Jump", 2026-11-23) ---
// One window for the station behind a call: Details on a Logbook row (that
// QSO, by its identity, #988) and Details beside the Log QSO call field. It
// shows; it never writes the log. QRZ through the existing client (one more
// lookup at most, for a record cached before the detail fields), the log's
// own history, cty.dat for the prefix, and Open-Meteo weather only when the
// operator turned it off (settings.contactWeather === false; on to begin with,
// Casey 2026-11-23). Open-Meteo gets the grid-square centre, never the call.

/** What cty.dat says about a call: entity, DXCC number, zones and a centre. */
function contactPrefixInfo(call) {
  if (!ctyDb) return null;
  const op = resolveOperatingCall(call, ctyDb);
  const ent = op && op.entity;
  if (!ent) return null;
  const z = resolveZones(call, ctyDb) || {};
  const area = getCallAreaCoords(call, ent.name);
  return {
    entity: ent.name, dxcc: dxccCodeForEntity(ent.name) || null,
    cqZone: z.cqZone, ituZone: z.ituZone,
    lat: area ? area.lat : ent.lat, lon: area ? area.lon : ent.lon, source: area ? 'callarea' : 'cty',
  };
}

async function contactCardData(req, opts) {
  const call = req.call;
  const qrzOn = !!(qrz.configured && settings.enableQrz);
  let q = null;
  if (qrzOn) { try { q = await qrz.lookupDetails(JtcatParser.baseCall(call)); } catch { q = null; } }
  const qrzState = !qrzOn ? 'off' : qrz._loginFailed ? 'login-failed' : (qrz.isSubscriber ? 'subscriber' : 'no-subscription');
  // The clicked Logbook QSO, read the way the Logbook read it (get-all-qsos).
  let record = null;
  if (req.identity) {
    const logPath = settings.adifLogPath || path.join(app.getPath('userData'), 'potacat_qso_log.adi');
    try { if (fs.existsSync(logPath)) record = ContactCard.recordFor(parseAllRawQsos(logPath), req); } catch { record = null; }
  }
  const input = {
    call, qrz: q, qrzState, history: lookupPastQsos(call), record,
    ownGrid: settings.grid || '', distUnit: settings.distUnit === 'km' ? 'km' : 'mi',
    prefix: contactPrefixInfo(call), now: Date.now(), weather: null,
  };
  const weatherOn = settings.contactWeather !== false; // on unless turned off (Casey, 2026-11-23)
  if (weatherOn && opts && opts.withWeather) {
    try { input.weather = await contactWeather.current(ContactCard.where(input)); } catch { input.weather = null; }
  }
  const vm = ContactCard.build(input);
  vm.weatherOn = weatherOn;
  vm.weatherPending = weatherOn && !(opts && opts.withWeather) && !!ContactCard.where(input);
  return vm;
}

/** Fill the window: everything at once, then again with the weather when it is on. */
async function contactCardRefresh(opts) {
  const req = contactCardReq;
  if (!req || !contactCardWin || contactCardWin.isDestroyed()) return;
  // Refresh: ask QRZ again for this call (the log is read fresh every time).
  if (opts && opts.fresh) qrz.forget(JtcatParser.baseCall(req.call));
  const seq = ++contactCardSeq;
  const send = (vm) => {
    if (seq !== contactCardSeq || !contactCardWin || contactCardWin.isDestroyed()) return;
    contactCardWin.setTitle(vm.call + ' - Contact details');
    contactCardWin.webContents.send('contact-card-show', vm);
  };
  contactCardWin.webContents.send('contact-card-loading', req.call);
  try {
    const vm = await contactCardData(req);
    send(vm);
    if (vm.weatherPending) send(await contactCardData(req, { withWeather: true }));
  } catch (err) {
    sendCatLog('[Contact details] ' + ((err && err.message) || err));
  }
}

function openContactCard(msg) {
  const req = ContactCard.openRequest(msg);
  if (!req) return;
  contactCardReq = req;
  if (contactCardWin && !contactCardWin.isDestroyed()) {
    if (contactCardWin.isMinimized()) contactCardWin.restore();
    contactCardWin.show();
    contactCardWin.focus();
    contactCardRefresh();
    return;
  }
  contactCardWin = new BrowserWindow({
    minWidth: 520, minHeight: 480, // the cards stack below 900 px wide (renderer/contact-popout.html)
    width: 1120, height: 860, title: 'Contact details',
    backgroundColor: getThemeWindowBg(),
    show: false,
    ...windowFrame(),
    icon: getIconPath(),
    webPreferences: { preload: path.join(appRoot, 'preload-contact-popout.js'), contextIsolation: true, nodeIntegration: false },
  });
  rememberWindowPlace(contactCardWin, 'contactCardBounds', { minWidth: 520, minHeight: 480 });
  contactCardWin.setMenuBarVisibility(false);
  contactCardWin.loadFile(path.join(appRoot, 'renderer', 'contact-popout.html'), { query: themeQuery() });
  contactCardWin.once('ready-to-show', () => { if (contactCardWin && !contactCardWin.isDestroyed()) contactCardWin.show(); });
  // ready-to-show is not guaranteed on Windows after a GPU-heavy session (K4PEZ, the Logbook).
  const fallback = setTimeout(() => { if (contactCardWin && !contactCardWin.isDestroyed() && !contactCardWin.isVisible()) contactCardWin.show(); }, 1500);
  contactCardWin.on('closed', () => { clearTimeout(fallback); contactCardWin = null; contactCardReq = null; });
  contactCardWin.webContents.on('did-finish-load', () => contactCardRefresh());
  contactCardWin.webContents.on('before-input-event', (_e, input) => {
    if (input.key === 'F12' && input.type === 'keyDown' && contactCardWin) contactCardWin.webContents.toggleDevTools();
  });
}

// The window as it is now, for its buttons in main.js.
function contactCardWindow() { return contactCardWin; }

return {
  buildQsoDetailsIndex, appendToQsoDetailsIndex, lookupPastQsos, contactPrefixInfo, contactCardData, contactCardRefresh,
  openContactCard, contactCardWindow,
};
};
