// Register handlers when Electron is ready, in the original startup order.
const fs = require('fs');
const path = require('path');
const { parseAdifStream } = require('../lib/adif');

module.exports = function startQrzHandlers({
  settingsOwner, ctyOwner, ipcMain, qrz, resolveCallsign, getCallAreaCoords, QrzClient, sendCatLog,
  importQsoRecords, loadWorkedQsos, app,
}) {
let settings = null;
let ctyDb = null;
settingsOwner.watch((s) => { settings = s; });
ctyOwner.watch((db) => { ctyDb = db; });

function register() {
  // --- QRZ single callsign lookup (for Quick Log) ---
  ipcMain.handle('qrz-lookup', async (_e, callsign) => {
    if (!qrz.configured || !settings.enableQrz) return null;
    try {
      return await qrz.lookup(callsign);
    } catch {
      return null;
    }
  });

  // Approximate location for a callsign from cty.dat — the bottom-bar logger's
  // grid/distance/heading fallback when QRZ has no grid and the call isn't
  // currently spotted. Mirrors the spot table's resolution exactly: prefer the
  // US-style call-area centroid, else the DXCC entity centroid. No QRZ needed.
  ipcMain.handle('resolve-callsign-geo', (_e, callsign) => {
    if (!ctyDb || !callsign) return null;
    const entity = resolveCallsign(String(callsign).trim(), ctyDb);
    if (!entity) return null;
    const areaCoords = getCallAreaCoords(callsign, entity.name);
    if (areaCoords) return { lat: areaCoords.lat, lon: areaCoords.lon, name: entity.name, source: 'callarea', region: areaCoords.region, area: (String(callsign).match(/\d/) || [''])[0] };
    if (entity.lat != null && entity.lon != null) return { lat: entity.lat, lon: entity.lon, name: entity.name, source: 'cty' };
    return null;
  });

  // --- QRZ Logbook API ---
  // `typed`: what the username and password boxes hold when the operator presses
  // Recheck, saved or not. That is what gets tested (#1394).
  ipcMain.handle('qrz-check-sub', async (_e, force, typed) => {
    if (force && typed) {
      const user = String(typed.username || '').trim().toUpperCase(); // as Save stores it
      const password = String(typed.password || '');
      if (!user || !password) return { subscriber: false, expiry: '', error: 'QRZ not configured', text: 'Enter your QRZ username and password first.' };
      const saved = qrz.configured && settings.enableQrz && user === String(settings.qrzUsername || '').toUpperCase() && password === settings.qrzPassword;
      if (!saved) return checkUnsaved(user, password);
      qrz.retryNow(); // the operator asked: no waiting out an earlier refusal
    }
    if (!qrz.configured || !settings.enableQrz) {
      return { subscriber: false, expiry: '', error: 'QRZ not configured' };
    }
    // Use cached subscription info if available (unless force recheck)
    // `text`: one plain sentence for the status line (describeQrzLogin) —
    // "signed in, no XML subscription" read as "no account" (K0DHW 2026-11-04).
    const { describeQrzLogin } = require('../lib/qrz');
    const username = settings.qrzUsername || '';
    if (!force && qrz.subscriptionExpiry) {
      return { subscriber: qrz.isSubscriber, expiry: qrz.subscriptionExpiry,
        text: describeQrzLogin({ loggedIn: true, subExp: qrz.subscriptionExpiry, username }).text };
    }
    try {
      qrz._sessionKey = null;
      await qrz.login();
      return { subscriber: qrz.isSubscriber, expiry: qrz.subscriptionExpiry,
        text: describeQrzLogin({ loggedIn: true, subExp: qrz.subscriptionExpiry, username }).text };
    } catch (err) {
      return { subscriber: false, expiry: '', error: err.message, text: describeQrzLogin({ loggedIn: false, error: err.message, username }).text };
    }
  });

  // Details not saved yet get a sign-in of their own, so the client the lookups
  // use keeps its saved ones, its session and its wait after a refusal.
  async function checkUnsaved(username, password) {
    const { describeQrzLogin } = require('../lib/qrz');
    const probe = new QrzClient();
    probe.configure(username, password);
    try {
      await probe.login();
      return { subscriber: probe.isSubscriber, expiry: probe.subscriptionExpiry,
        text: describeQrzLogin({ loggedIn: true, subExp: probe.subscriptionExpiry, username }).text + ' Press Save to use these details.' };
    } catch (err) {
      return { subscriber: false, expiry: '', error: err.message, text: describeQrzLogin({ loggedIn: false, error: err.message, username }).text };
    }
  }

  ipcMain.handle('qrz-verify-api-key', async (_e, key) => {
    if (!key) return { ok: false, message: 'No API key provided' };
    return QrzClient.checkApiKey(key, settings.myCallsign || '');
  });

  // --- QRZ Logbook Download & Merge ---
  ipcMain.handle('qrz-download-logbook', () => qrzDownloadLogbook());
  // Settings > Station > Download QRZ Logbook, and the map legend's QRZ
  // button (#1296): new QSOs are imported, and a QSO the log holds takes the
  // confirmations QRZ has for it, QRZ's own (APP_QRZLOG_STATUS=C) included.
  async function qrzDownloadLogbook() {
    if (!settings.qrzApiKey) return { ok: false, error: 'QRZ API key not configured' };
    try {
      sendCatLog('[QRZ] Downloading logbook...');
      const adifText = await QrzClient.fetchLogbook(settings.qrzApiKey, settings.myCallsign || '', (msg) => sendCatLog(msg));
      if (!adifText) return { ok: true, imported: 0, message: 'QRZ logbook is empty' };

      // Length-respecting parser handles ADIF with or without <EOR> separators
      // (QRZ's responses may omit <EOR> between records).
      const records = parseAdifStream(adifText);
      sendCatLog(`[QRZ] Parsed ${records.length} records from ${adifText.length} bytes of ADIF`);

      const { imported, skipped, updated } = importQsoRecords(records);

      sendCatLog(`[QRZ] Downloaded ${records.length} QSOs, imported ${imported} new, updated confirmations on ${updated}, skipped ${skipped} duplicates`);
      if (imported > 0 || updated > 0) loadWorkedQsos();
      return { ok: true, imported, total: records.length, skipped, updated };
    } catch (err) {
      sendCatLog(`[QRZ] Logbook download failed: ${err.message}`);
      return { ok: false, error: err.message };
    }
  }

  // Diagnostic: dump one raw QRZ Logbook response to a file for ground-truth
  // analysis. Used when a download produces unexpected results — we save what
  // QRZ actually sent so we can see the wire format instead of guessing.
  ipcMain.handle('qrz-debug-dump', async () => {
    if (!settings.qrzApiKey) return { ok: false, error: 'QRZ API key not configured' };
    try {
      sendCatLog('[QRZ] Capturing raw response for diagnosis...');
      const raw = await QrzClient.fetchLogbookRaw(settings.qrzApiKey, settings.myCallsign || '', 5);
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const outPath = path.join(app.getPath('documents'), `potacat-qrz-debug-${ts}.txt`);
      fs.writeFileSync(outPath, raw, 'utf-8');
      sendCatLog(`[QRZ] Raw response saved (${raw.length} bytes): ${outPath}`);
      return { ok: true, path: outPath, bytes: raw.length };
    } catch (err) {
      sendCatLog(`[QRZ] Debug dump failed: ${err.message}`);
      return { ok: false, error: err.message };
    }
  });

  return { qrzDownloadLogbook };
}

return { register };
};
