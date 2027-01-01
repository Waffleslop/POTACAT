'use strict';
// The activations in this station's log, and the parks it has activated. Asked
// for by the main window, by ECHOCAT (get-past-activations) and when an
// activation ends by itself, so it lives where all three can reach it: inside
// the start-up block the last two only got a hidden ReferenceError (#1442, #1443).
const fs = require('fs');
const path = require('path');
const { parseAllRawQsos } = require('../lib/adif');
const { activationSigOf } = require('../lib/qso-edit');
const { adifAppMode } = require('../lib/adif-mode');
const { parsePotaActivationsCSV } = require('../lib/pota-parks');
const ParksDb = require('../lib/pota-parks-db');
const ContactParks = require('../lib/contact-parks');

module.exports = function startPastActivations({ app, ipcMain, getSettings, getWin, sendCatLog }) {
// --- Past Activations (scan log for MY_SIG groups — POTA, SOTA, etc.) ---
function getPastActivations() {
  const settings = getSettings();
  const logPath = settings.adifLogPath || path.join(app.getPath('userData'), 'potacat_qso_log.adi');
  try {
    if (!fs.existsSync(logPath)) return [];
    const qsos = parseAllRawQsos(logPath);
    // Group by MY_SIG_INFO (park/summit ref) + QSO_DATE
    const groups = new Map();
    for (const q of qsos) {
      // MY_SIG, or the ref's program when a reference-shaped MY_SIG_INFO
      // has none (a Logbook My Park edit before #509). The group's sig is
      // what Export ADIF / Upload to POTA.app write as MY_SIG.
      const mySig = activationSigOf(q);
      if (!mySig) continue;
      const ref = q.MY_SIG_INFO.toUpperCase();
      const date = q.QSO_DATE || '';
      const key = `${ref}|${date}`;
      if (!groups.has(key)) {
        groups.set(key, { parkRef: ref, date, sig: mySig, contacts: [] });
      }
      groups.get(key).contacts.push({
        callsign: q.CALL || '',
        timeOn: q.TIME_ON || '',
        freq: q.FREQ || '',
        // mode is what the list shows (MFSK/JS8 -> JS8); adifMode + submode
        // are the record's own pair, which Export ADIF / Upload to POTA.app
        // write back unchanged (#381).
        mode: adifAppMode(q.MODE, q.SUBMODE),
        adifMode: q.MODE || '',
        submode: q.SUBMODE || '',
        band: q.BAND || '',
        logSource: q.APP_POTACAT_LOG_SOURCE || '',
        rstSent: q.RST_SENT || '',
        rstRcvd: q.RST_RCVD || '',
        name: q.NAME || '',
        state: q.STATE || '',
        sig: q.SIG || '',
        sigInfo: q.SIG_INFO || '',
        myRig: q.MY_RIG || '',
        myAntenna: q.MY_ANTENNA || '',
        myGridsquare: q.MY_GRIDSQUARE || '',
        // The parks saved with it: an export lists it for these only, each with
        // that record's own grid and reports.
        myRefs: [{ ref, sig: mySig, own: { rstSent: q.RST_SENT || '', rstRcvd: q.RST_RCVD || '', myGridsquare: q.MY_GRIDSQUARE || '' } }],
      });
    }
    // Merge sibling groups: a multi-park activation writes one record per
    // MY_SIG_INFO for the SAME physical QSO, so its park groups share
    // identical (callsign, timeOn) contacts on the same date. Merge them
    // into one activation carrying every ref, or resuming a 3-park
    // activation restores only park 1 (SP5GB 2026-07-27). Two separate
    // same-day activations at different parks share no exact same-second
    // QSO, so they never merge.
    const merged = [];
    for (const g of groups.values()) {
      const gKeys = new Set(
        g.contacts.filter(c => c.callsign && c.timeOn).map(c => c.callsign + '|' + c.timeOn));
      const sibling = merged.find(m => m.date === g.date &&
        [...gKeys].some(k => m._qsoKeys.has(k)));
      if (sibling) {
        sibling.parkRefs.push({ ref: g.parkRef, sig: g.sig });
        for (const c of g.contacts) {
          // Each park's copy of a QSO becomes one row that names its parks
          // (lib/contact-parks.js), while genuine P2P n-fer records
          // (distinct SIG_INFO) stay separate — matching the live view.
          sibling._add(c);
          if (c.callsign && c.timeOn) sibling._qsoKeys.add(c.callsign + '|' + c.timeOn);
        }
      } else {
        const contacts = [], add = ContactParks.rowAdder(contacts);
        g.contacts.forEach(add);
        merged.push({ ...g, contacts, parkRefs: [{ ref: g.parkRef, sig: g.sig }], _qsoKeys: gKeys, _add: add });
      }
    }
    for (const m of merged) {
      delete m._qsoKeys;
      delete m._add;
      m.contacts.sort((a, b) => (a.timeOn || '').localeCompare(b.timeOn || ''));
    }
    // Sort newest first
    merged.sort((a, b) => (b.date + (b.contacts[0]?.timeOn || '')).localeCompare(a.date + (a.contacts[0]?.timeOn || '')));
    return merged;
  } catch {
    return [];
  }
}

// Parks THIS station has activated: the pota.app Activations export
// (settings.potaActivationsPath) plus every activation in the local log
// (MY_SIG_INFO). The activator park picker marks the rest as NEW, which is
// how two freshly added parks stand out (AZ activator, 2026-10-20).
let activatedParks = new Map(); // ref → { date, qsoCount, source: 'csv'|'log'|'both' }
function loadActivatedParks() {
  const settings = getSettings(), win = getWin();
  const out = new Map();
  if (settings.potaActivationsPath) {
    try {
      for (const [raw, a] of parsePotaActivationsCSV(settings.potaActivationsPath)) {
        const ref = ParksDb.currentParkRef(raw, a.date);
        if (!out.has(ref)) out.set(ref, { date: a.date || '', qsoCount: a.qsoCount || 0, source: 'csv' });
      }
    } catch (err) {
      sendCatLog(`[activations] could not read the pota.app Activations CSV: ${err.message}`);
    }
  }
  try {
    for (const a of getPastActivations()) {
      for (const p of a.parkRefs) { // every park of a multi-park activation
        const ref = ParksDb.currentParkRef(String(p.ref || '').toUpperCase(), a.date);
        if (!ref) continue;
        const n = ContactParks.countAt(a, p.ref);
        const prev = out.get(ref);
        if (!prev) out.set(ref, { date: a.date || '', qsoCount: n, source: 'log' });
        else { prev.source = 'both'; prev.qsoCount = Math.max(prev.qsoCount, n); }
      }
    }
  } catch { /* no log yet */ }
  activatedParks = out;
  if (win && !win.isDestroyed()) win.webContents.send('activated-parks', [...out.entries()]);
  return out;
}
// The cached map: a reload scans the whole log, so it runs at startup, on
// a CSV change and at activation start/stop, not per keystroke.
ipcMain.handle('get-activated-parks', () => [...activatedParks.entries()]);
ipcMain.handle('get-past-activations', () => getPastActivations());

return { getPastActivations, loadActivatedParks };
};
