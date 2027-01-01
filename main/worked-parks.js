// The parks the operator has worked: the POTA hunter CSV, the local list and the refs in the log (which it only reads).
const fs = require('fs');
const path = require('path');
const { parseAllRawQsos } = require('../lib/adif');
const ParksDb = require('../lib/pota-parks-db');
const { parsePotaParksCSV } = require('../lib/pota-parks');

module.exports = function startWorkedParks({
  windows, settingsOwner, serverOwner, app, sendCatLog,
}) {
let settings = null;
let win = null;
let remoteServer = null;
windows.watch('main', (w) => { win = w; });
settingsOwner.watch((s) => { settings = s; });
serverOwner.watch((rs) => { remoteServer = rs; });

let workedParks = new Map(); // reference -> park data from POTA parks CSV
// Supplemental file for parks worked via POTACAT (persists across restarts)
const WORKED_PARKS_LOCAL_PATH = path.join(app.getPath('userData'), 'worked-parks-local.json');

function loadLocalWorkedParks() {
  try {
    if (fs.existsSync(WORKED_PARKS_LOCAL_PATH)) {
      const data = JSON.parse(fs.readFileSync(WORKED_PARKS_LOCAL_PATH, 'utf-8'));
      return Array.isArray(data) ? data : [];
    }
  } catch {}
  return [];
}

// Walk the user's main ADIF log and pull every POTA reference out. Used
// to seed workedParks from imported logs (N3FJP/HRD/HAMRS/etc.) without
// needing pota.app's CSV download — that endpoint is IAM-authorized via
// SigV4 and POTACAT's Cognito JWT can't hit it. The local log is the
// authoritative source anyway: any QSO the user has logged is a park
// they've worked, regardless of whether pota.app has ingested the QSO yet.
//
// Scans both standard ADIF (SIG=POTA + SIG_INFO=<ref>) and the de-facto
// POTA_REF custom field that most major loggers also write. Comma-or-
// space-separated refs (n-fers) are split into individual references.
function harvestParksFromLog(logPath) {
  try {
    if (!logPath || !fs.existsSync(logPath)) return [];
    const qsos = parseAllRawQsos(logPath);
    const refs = new Set();
    for (const q of qsos) {
      // Today's form of each ref (K-1234 -> US-1234, by the QSO's date), so an
      // old log's parks match today's spots. The log itself is not touched.
      const add = (r) => { if (r) refs.add(ParksDb.currentParkRef(r, q.QSO_DATE)); };
      const potaRef = (q.POTA_REF || '').trim().toUpperCase();
      if (potaRef) for (const r of potaRef.split(/[,\s]+/)) add(r);
      const sig = (q.SIG || '').trim().toUpperCase();
      const sigInfo = (q.SIG_INFO || '').trim().toUpperCase();
      if (sig === 'POTA' && sigInfo) {
        for (const r of sigInfo.split(/[,\s]+/)) add(r);
      }
    }
    return [...refs];
  } catch (err) {
    console.error('harvestParksFromLog failed:', err.message);
    return [];
  }
}

function saveLocalWorkedPark(ref) {
  try {
    const existing = loadLocalWorkedParks();
    if (!existing.includes(ref)) {
      existing.push(ref);
      fs.writeFileSync(WORKED_PARKS_LOCAL_PATH, JSON.stringify(existing));
    }
  } catch (err) {
    console.error('Failed to save local worked park:', err.message);
  }
}

function loadWorkedParks() {
  // Two sources, kept separate so the renderer can pick which one to
  // use for ATNO detection:
  //   creditedParks — POTA hunter CSV only (parks pota.app says you have
  //                   credit for). Empty if no CSV is loaded.
  //   workedParks   — credited + parks logged locally + parks harvested
  //                   from the user's ADIF log. This is what we've always
  //                   used; K0OTC pointed out that local-only QSOs that
  //                   never reached pota.app shouldn't suppress an ATNO
  //                   alert for the same park, so the strict-mode toggle
  //                   in the renderer can switch to creditedParks.
  let creditedParks = new Map();
  if (settings.potaParksPath) {
    try {
      creditedParks = parsePotaParksCSV(settings.potaParksPath);
    } catch (err) {
      console.error('Failed to parse POTA parks CSV:', err.message);
    }
  }
  // Every key in today's form (an old hunter CSV or local list may say K-1234;
  // spots say US-1234): lib/park-ref-current.js.
  if (creditedParks.size) {
    const cur = new Map();
    for (const [ref, park] of creditedParks) { const r = ParksDb.currentParkRef(ref); if (!cur.has(r)) cur.set(r, park); }
    creditedParks = cur;
  }
  workedParks = new Map(creditedParks);

  // Merge in parks worked via POTACAT's own logger (persisted locally)
  const localParks = loadLocalWorkedParks();
  for (const raw of localParks) {
    const ref = ParksDb.currentParkRef(raw);
    if (!workedParks.has(ref)) {
      workedParks.set(ref, { reference: ref });
    }
  }
  // Merge in parks harvested from the user's main QSO log file. This is
  // how imported logs (N3FJP/HRD/HAMRS/etc., 12k+ QSOs in some cases)
  // get their park refs into workedParks without depending on pota.app's
  // IAM-authorized CSV endpoint. The harvest runs once per call here; the
  // file walk on a 13k-record log takes ~200-500ms so we keep this
  // out of the hot path and just rely on the in-memory Map afterward.
  const logPath = settings.adifLogPath || path.join(app.getPath('userData'), 'potacat_qso_log.adi');
  const harvested = harvestParksFromLog(logPath);
  let added = 0;
  for (const ref of harvested) {
    if (!workedParks.has(ref)) {
      workedParks.set(ref, { reference: ref });
      added++;
    }
  }
  if (added > 0) sendCatLog(`[worked-parks] harvested ${added} new refs from QSO log`);
  if (win && !win.isDestroyed()) {
    win.webContents.send('worked-parks', [...workedParks.entries()]);
    win.webContents.send('credited-parks', [...creditedParks.keys()]);
  }
  if (remoteServer && remoteServer.running) {
    remoteServer.sendWorkedParks([...workedParks.keys()]);
  }
}

// The worked parks as they are now, for main.js.
function currentWorkedParks() { return workedParks; }

return {
  saveLocalWorkedPark, loadWorkedParks, currentWorkedParks,
};
};
