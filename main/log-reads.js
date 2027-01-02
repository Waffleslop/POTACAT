// Answers read from the log for the windows: how many contacts per mode, the last ten, all of them, today's, and where
// callsigns are on the map. Reading only: every change and delete of a contact stays in main.js.
const fs = require('fs');
const { parseAllQsos, parseAllRawQsos, parseSqliteFile, isSqliteFile } = require('../lib/adif');
const { adifAppMode } = require('../lib/adif-mode');
const { freqToBand } = require('../lib/bands');
const CallZones = require('../lib/call-zones');
const QsosToday = require('../lib/qsos-today');

module.exports = function startLogReads({
  ipcMain, ctyOwner, qsoLogPath, resolveCallsign, getCallAreaCoords, callZonesOf, streakForPanel,
}) {
// Called by main.js at start.
function register() {
  // QSO counts grouped by mode-family — feeds the Settings → Summary
  // Logbook card. Falls back to zeros if the log file is missing
  // (fresh install) rather than throwing.
  ipcMain.handle('get-qso-counts', () => {
    const logPath = qsoLogPath();
    const out = { total: 0, ssb: 0, cw: 0, digital: 0, sstv: 0, other: 0, logPath };
    try {
      if (!fs.existsSync(logPath)) return out;
      const qsos = /** @type {any} */ (isSqliteFile(logPath) ? (parseSqliteFile(logPath) || []) : parseAllRawQsos(logPath));
      out.total = qsos.length;
      for (const q of qsos) {
        const mode = (q.MODE || q.mode || '').toUpperCase();
        const submode = (q.SUBMODE || q.submode || '').toUpperCase();
        // SubMode wins when MODE is a generic container (e.g. MODE=DATA,
        // SUBMODE=FT8 from WSJT-X). Fall back to MODE otherwise.
        const m = submode || mode;
        if (!m) { out.other++; continue; }
        if (m === 'CW') out.cw++;
        else if (/^(USB|LSB|SSB|AM|FM|NFM|WFM|DIGITALVOICE)$/.test(m)) out.ssb++;
        else if (/^(FT8|FT4|JT9|JT65|JS8|MFSK|JT4|FST4|Q65|RTTY|PSK|PSK31|PSK63|OLIVIA|MT63|DOMINO|HELL|THOR|CONTESTI|VARA|PACTOR|DSTAR|C4FM|DMR|D-STAR|DATA)$/.test(m)) out.digital++;
        else if (m === 'SSTV') out.sstv++;
        else out.other++;
      }
    } catch (err) {
      console.error('[get-qso-counts]', err.message);
    }
    return out;
  });

  ipcMain.handle('resolve-callsign-locations', (_e, callsigns) => {
    const ctyDb = ctyOwner.get();
    if (!ctyDb || !Array.isArray(callsigns)) return {};
    const result = {};
    for (const cs of callsigns) {
      const entity = resolveCallsign(cs, ctyDb);
      if (entity && entity.lat != null && entity.lon != null) {
        // Use call-area regional coords for large countries instead of country centroid
        const area = getCallAreaCoords(cs, entity.name);
        if (area) {
          result[cs] = { lat: area.lat, lon: area.lon, name: entity.name || '', continent: entity.continent || '' };
        } else {
          result[cs] = { lat: entity.lat, lon: entity.lon, name: entity.name || '', continent: entity.continent || '' };
        }
      }
    }
    return result;
  });

  // --- Recent QSOs IPC ---
  ipcMain.handle('get-recent-qsos', () => {
    const logPath = qsoLogPath();
    try {
      if (!fs.existsSync(logPath)) return [];
      const qsos = parseAllQsos(logPath);
      qsos.sort((a, b) => (b.qsoDate + b.timeOn).localeCompare(a.qsoDate + a.timeOn));
      return qsos.slice(0, 10).map(q => ({
        call: q.call,
        qsoDate: q.qsoDate,
        timeOn: q.timeOn,
        band: q.band,
        mode: q.mode,
        freq: q.freq,
        rstSent: q.rstSent,
        rstRcvd: q.rstRcvd,
        comment: q.comment,
      }));
    } catch {
      return [];
    }
  });

  // --- Full Log Viewer IPC ---
  ipcMain.handle('get-all-qsos', () => {
    const logPath = qsoLogPath();
    try {
      if (!fs.existsSync(logPath)) return [];
      const qsos = parseAllRawQsos(logPath);
      return CallZones.withQsoZones(qsos.map((fields, idx) => ({ idx, ...fields })), callZonesOf); // + derived CQ/ITU zones (display only)
    } catch {
      return [];
    }
  });

  // QSOs today (#1239): the Today panel's totals, from the log file the Logbook and the phone read, and the streak. Read-only.
  ipcMain.handle('qsos-today-summary', () => {
    const dateKey = QsosToday.utcDateKey(Date.now());
    let records = [];
    try {
      const logPath = qsoLogPath();
      if (fs.existsSync(logPath)) records = parseAllRawQsos(logPath);
    } catch { records = []; }
    return { ...QsosToday.summarize(QsosToday.todayRecords(records, dateKey), dateKey, {
      freqToBand, mode: (q) => adifAppMode(q.MODE, q.SUBMODE),
    }), streak: streakForPanel() };
  });
}

return { register };
};
