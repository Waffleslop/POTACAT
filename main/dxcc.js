const fs = require('fs');
const path = require('path');
const { isSqliteFile, parseSqliteConfirmed, parseAdifFile } = require('../lib/adif');

module.exports = function startDxcc({
  windows, settingsOwner, ctyOwner, app, resolveCallsign,
}) {
let settings = null;
let win = null;
let ctyDb = null;
windows.watch('main', (w) => { win = w; });
settingsOwner.watch((s) => { settings = s; });
ctyOwner.watch((db) => { ctyDb = db; });

// --- DXCC data builder ---
async function buildDxccData() {
  if (!ctyDb) return null;
  const logPath = settings.adifLogPath || path.join(app.getPath('userData'), 'potacat_qso_log.adi');
  if (!fs.existsSync(logPath)) return null;
  try {
    // basis (#382): a Log4OM SQLite log is read confirmed-only, an ADIF log
    // is every QSO, so the tracker's labels say which one they count.
    const sqlite = isSqliteFile(logPath);
    const qsos = sqlite
      ? await parseSqliteConfirmed(logPath)
      : parseAdifFile(logPath, { confirmedOnly: false });

    // Build confirmation map: entityIndex -> { band -> Set<mode> }
    const confirmMap = new Map();

    for (const qso of qsos) {
      // Use DXCC field from ADIF if present, otherwise resolve via cty.dat
      let entIdx = null;
      if (qso.dxcc != null) {
        // Find entity by matching DXCC number — cty.dat doesn't store DXCC numbers directly,
        // so we resolve the callsign instead
        const entity = resolveCallsign(qso.call, ctyDb);
        if (entity) {
          entIdx = ctyDb.entities.indexOf(entity);
        }
      } else {
        const entity = resolveCallsign(qso.call, ctyDb);
        if (entity) {
          entIdx = ctyDb.entities.indexOf(entity);
        }
      }
      if (entIdx == null || entIdx < 0) continue;

      if (!confirmMap.has(entIdx)) confirmMap.set(entIdx, {});
      const bands = confirmMap.get(entIdx);
      if (!bands[qso.band]) bands[qso.band] = new Set();
      bands[qso.band].add(qso.mode);
    }

    // Build entity list with confirmations
    const allEnts = ctyDb.entities.map((ent, idx) => {
      const confirmed = {};
      const bandData = confirmMap.get(idx);
      if (bandData) {
        for (const [band, modes] of Object.entries(bandData)) {
          confirmed[band] = [...modes];
        }
      }
      return {
        name: ent.name,
        prefix: ent.prefix,
        continent: ent.continent,
        confirmed,
      };
    });

    // Sort by entity name
    allEnts.sort((a, b) => a.name.localeCompare(b.name));

    return { entities: allEnts, basis: sqlite ? 'confirmed' : 'worked' };
  } catch (err) {
    console.error('Failed to parse ADIF:', err.message);
    return null;
  }
}

async function sendDxccData() {
  const data = await buildDxccData();
  if (data && win && !win.isDestroyed()) {
    win.webContents.send('dxcc-data', data);
  }
}

return {
  buildDxccData, sendDxccData,
};
};
