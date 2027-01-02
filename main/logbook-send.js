// The Logbook's Send menu: what is offered, and sending the chosen contacts to a logger or an online logbook.
// Each way of sending is its own file (logbook-forwarding.js, logbook-uploads.js, qrz.js); the log is only read here.
const { parseAllRawQsos } = require('../lib/adif');
const LogbookSend = require('../lib/logbook-send');
const LogbookResendLog = require('../lib/logbook-resend-log');
const LotwAuto = require('../lib/lotw-auto-upload');

module.exports = function startLogbookSend({
  ipcMain, settingsOwner, sendCatLog, qsoLogPath, rawQsoToQsoData, forwardToLogbook, sendToQrzLogbook,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

// The Logbook's Send > Resend to your logger (#155; before it, the
// Resend to Logbook button).
async function resendQsosToLogbook(rawQsos) {
  if (!settings.logbookType) return { success: false, error: 'No logbook configured' };
  if (!Array.isArray(rawQsos)) rawQsos = [];
  let sent = 0;
  const type = settings.logbookType;
  const total = rawQsos.length;
  sendCatLog(LogbookResendLog.resendStartLine({ type, total }));
  let index = 0;
  for (const raw of rawQsos) {
    index++;
    const call = raw && (raw.CALL || raw.call);
    try {
      const qsoData = rawQsoToQsoData(raw);
      await forwardToLogbook(qsoData);
      sent++;
      sendCatLog(LogbookResendLog.resendQsoLine({ type, index, total, call }));
      // Small delay between sends to avoid flooding
      if (rawQsos.length > 1) await new Promise(r => setTimeout(r, 150));
    } catch (err) {
      console.error('Resend QSO failed:', err.message);
      sendCatLog(LogbookResendLog.resendQsoLine({ type, index, total, call, error: err.message }));
    }
  }
  sendCatLog(LogbookResendLog.resendDoneLine({ type, sent, total }));
  return { success: true, sent, total: rawQsos.length };
}

// Called by main.js at start, where these handlers have always been registered, with the uploads that are made there.
function register({ lotwUpload, lotwDownloadConfirmations, clublogUpload }) {
  // ── The Logbook's Send menu (#155, lib/logbook-send.js) ──────────────
  // What is offered, greyed with a reason when not set up. Computed here so
  // no key or password goes to the Logbook window.
  ipcMain.handle('logbook-send-menu', () => {
    let tqslFound = false;
    try { tqslFound = !!require('../lib/tqsl').findTqsl(settings.tqslPath); } catch { /* not found */ }
    return LogbookSend.menuItems(settings, { tqslFound });
  });
  // req: { service, identities } — identities: QsoIdentity.of(row) for the
  // selected rows, or the filtered rows when none are selected.
  ipcMain.handle('logbook-send', async (_e, req) => {
    const service = req && req.service;
    const reason = LogbookSend.notReadyReason(service, settings);
    if (reason) return { ok: false, message: reason };
    const identities = Array.isArray(req && req.identities) ? req.identities : [];
    if (service === 'lotw-download') return lotwDownloadConfirmations({});
    const logPath = qsoLogPath();
    let records;
    try { records = LogbookSend.pickRecords(parseAllRawQsos(logPath), identities); }
    catch (e) { return { ok: false, message: 'Could not read the QSO log: ' + e.message }; }
    if (!records.length) return { ok: false, message: 'No QSOs to send.' };
    if (service === 'lotw-upload') {
      return lotwUpload({
        // The same rows, picked again from the log the upload reads, and of
        // those only the ones not yet marked sent to LoTW.
        pick: (all) => LotwAuto.unsentOnly(LogbookSend.pickRecords(all, identities)),
        nothingMessage: 'Nothing to upload: these QSOs are already marked as sent to LoTW.',
      });
    }
    if (service === 'clublog') return clublogUpload({ records });
    if (service === 'resend') {
      const r = await resendQsosToLogbook(records);
      return r.success
        ? { ok: true, message: `Sent ${r.sent} of ${r.total} QSOs to your logger.` }
        : { ok: false, message: r.error || 'Resend failed.' };
    }
    const target = service === 'qrz' ? 'QRZ Logbook' : 'Wavelog';
    const tag = service === 'qrz' ? '[QRZ]' : '[Wavelog]';
    sendCatLog(`${tag} Logbook Send: ${records.length} QSO${records.length === 1 ? '' : 's'} to ${target}`);
    const sendOne = service === 'qrz'
      ? (q) => sendToQrzLogbook(rawQsoToQsoData(q))
      // Through forwardToLogbook, as a live QSO goes to Wavelog (home grid included).
      : (q) => forwardToLogbook(rawQsoToQsoData(q), { ...settings, logbookType: 'wavelog' });
    const res = await LogbookSend.sendEach(records, sendOne, {
      onEach: ({ index, total, call, error }) => sendCatLog(`${tag} Logbook Send ${index}/${total}: ${call} ${error ? 'FAILED: ' + error : 'sent'}`),
    });
    const message = LogbookSend.sendEachMessage(target, res);
    sendCatLog(`${tag} Logbook Send done: ${message}`);
    return { ok: !res.failed.length, message };
  });
}

return { register };
};
