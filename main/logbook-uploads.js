// Register handlers when Electron is ready, in the original startup order.
module.exports = function startLogbookUploads({
  app, fs, path, ipcMain, LotwAuto, activationParkRefList, sendCatLog, parseAllRawQsos,
  stationLocationFillFor, parkStatesFromLocation, saveSettings, mutateQsoLog, loadWorkedQsos,
  getClublogApiKey, postToClublog, parkByRef, getClublogOutbox, getQsoWindow,
}) {
let settings = null;
let operations = 0;
function busy() { return operations > 0; }
async function track(work, opts) {
  operations++;
  try { return await work(opts); } finally { operations--; }
}
function share(now) { ({ settings } = now); }

function register() {
  // ── LoTW via the operator's TQSL (docs/tqsl-lotw-plan.md, Phase 1) ─────────
  // opts.tqslPath: the TQSL program field as typed, before Save (#343).
  ipcMain.handle('lotw-locations', (_e, opts) => {
    const { findTqsl, stationDataCandidates, parseStationLocations } = require('../lib/tqsl');
    const tqsl = findTqsl((opts && typeof opts.tqslPath === 'string') ? opts.tqslPath : settings.tqslPath);
    let locations = [];
    for (const sd of stationDataCandidates()) {
      try { locations = parseStationLocations(fs.readFileSync(sd, 'utf8')); break; }
      catch { /* no TQSL config yet — keep looking */ }
    }
    return { tqslPath: tqsl, locations, configured: settings.lotwStationLocation || '' };
  });
  let _lotwJttyNoticed = false; // one JTTY-submode notice per session
  // Settings > Logging > Upload to LoTW: the whole log, as before (#155 left it).
  ipcMain.handle('lotw-upload', (_e, opts) => lotwUpload({
    location: opts && opts.location, password: opts && opts.password, tqslPath: opts && opts.tqslPath,
  }));
  // One TQSL upload at a time: the Settings button, the Logbook's Send menu
  // and the automatic upload after logging (#155) share this lock.
  let _lotwUploading = false;
  async function lotwUpload(opts) {
    if (_lotwUploading) return { ok: false, busy: true, message: 'A LoTW upload is already running. Try again in a minute.' };
    _lotwUploading = true;
    try { return await track(lotwUploadNow, opts || {}); }
    finally { _lotwUploading = false; }
  }
  // Automatic upload after logging (#155, opt-in): saveQsoRecord notes each
  // contact; about 60 s after the last one, the QSOs not yet marked sent that
  // LotwAuto.readyForAutoUpload allows are signed and uploaded.
  const lotwAutoTimer = LotwAuto.createQuietTimer({
    run: async () => {
      if (!LotwAuto.autoUploadOn(settings)) return null;
      const activeRefs = activationParkRefList();
      const r = await lotwUpload({
        automatic: true,
        pick: (all) => all.filter((q) => LotwAuto.readyForAutoUpload(q, { activeRefs })),
        nothingMessage: 'nothing new to upload.',
      });
      if (r && r.busy) return 'retry';
      if (r && !r.nothing) sendCatLog(`[LoTW] Automatic upload after logging: ${r.ok ? '' : 'FAILED: '}${r.message}`);
      return null;
    },
  });
  // opts.pick (main only, #155): the records to sign out of the log, e.g. the
  // Logbook's chosen rows not yet marked sent. Absent = the whole log.
  async function lotwUploadNow(opts) {
    const { findTqsl, buildTqslArgs, mapTqslExit, TQSL_SETTING_PLACE } = require('../lib/tqsl');
    const { splitForLotw, buildActivationTqslArgs, batchAdif } = require('../lib/lotw-split');
    // Live field values from the Settings dialog win over saved settings so
    // the button works before the operator hits Save.
    const location = (opts && opts.location) || settings.lotwStationLocation;
    const password = (opts && typeof opts.password === 'string') ? opts.password : settings.lotwCertPassword;
    const tqsl = findTqsl((opts && typeof opts.tqslPath === 'string') ? opts.tqslPath : settings.tqslPath);
    if (!tqsl) return { ok: false, message: `TQSL not found — install TrustedQSL (arrl.org/tqsl) or set where it is in ${TQSL_SETTING_PLACE}.` };
    if (!location) return { ok: false, message: 'Pick your TQSL Station Location first.' };
    const logPath = settings.adifLogPath || path.join(app.getPath('userData'), 'potacat_qso_log.adi');
    if (!fs.existsSync(logPath)) return { ok: false, message: 'No QSO log to upload yet.' };
    // One read of the log is the snapshot every batch is cut from, so an
    // append mid-upload can't tear what TQSL reads.
    let allQsos;
    try { allQsos = parseAllRawQsos(logPath); } catch (e) { return { ok: false, message: 'Could not read the QSO log: ' + e.message }; }
    if (opts.automatic) {
      try {
        const { automaticRecords } = require('../lib/logbook-upload-holds');
        const root = path.join(app.getPath('userData'), 'backups', 'logbooks');
        allQsos = automaticRecords(root, logPath, allQsos);
      } catch (err) {
        return { ok: false, message: 'Cannot check recovery upload holds: ' + err.message };
      }
    }
    if (typeof opts.pick === 'function') {
      allQsos = opts.pick(allQsos);
      if (!allQsos.length) return { ok: true, nothing: true, message: opts.nothingMessage || 'Nothing to upload: LoTW already has these QSOs.' };
    }
    // Activations are signed one at a time in TQSL's QTH update mode with NO
    // Station Location, so a park's grid and state come from its own records
    // and never from the home location (lib/lotw-split.js). Blank grid/state
    // are filled from the park list the same way saveQsoRecord fills them.
    const { home, activations } = splitForLotw(allQsos, {
      myCallsign: settings.myCallsign,
      fill: (q) => {
        const f = stationLocationFillFor({
          mySigInfo: q.MY_POTA_REF || q.MY_SIG_INFO || q.MY_SOTA_REF || q.MY_WWFF_REF,
          operator: q.OPERATOR, stationCallsign: q.STATION_CALLSIGN,
          myGridsquare: q.MY_GRIDSQUARE, myState: q.MY_STATE, myCounty: q.MY_CNTY,
          guestPass: q.APP_POTACAT_GUEST_PASS,
        });
        return { MY_GRIDSQUARE: f.myGridsquare, MY_STATE: f.myState, MY_CNTY: f.myCounty };
      },
      // #1136: an activation is signed with a county only when it is the
      // operator's pick for the park, and a batch whose state the park is
      // not in is held back.
      parkCounty: (ref) => (settings.parkCounties && typeof settings.parkCounties === 'object' ? settings.parkCounties[ref] : null) || null,
      parkStates: (ref) => {
        let park = null;
        try { park = parkByRef(ref) || null; } catch {}
        return park ? parkStatesFromLocation(park.locationDesc || '') : null;
      },
    });
    const runs = [];
    if (home.length) runs.push({ label: 'Home', records: home, args: (p) => buildTqslArgs({ location, adifPath: p, password }) });
    for (const b of activations) {
      if (b.skip) continue;
      runs.push({ label: b.label, records: b.records, args: (p) => buildActivationTqslArgs({ call: b.call, adifPath: p, password }) });
    }
    const held = activations.filter((b) => b.skip);
    for (const b of held) sendCatLog(`[LoTW] Activation ${b.label}: ${b.records.length} QSO${b.records.length === 1 ? '' : 's'} not uploaded — ${b.skip}`);
    if (!runs.length) {
      return { ok: false, message: held.length ? `Nothing could be uploaded: ${held.map((b) => `${b.label}: ${b.skip}`).join('; ')}.` : 'No QSOs in the log to upload.' };
    }
    if (activations.length) {
      sendCatLog(`[LoTW] Uploading in ${runs.length} part${runs.length === 1 ? '' : 's'}: ${runs.map((x) => `${x.label} (${x.records.length})`).join(', ')}`);
    }
    const done = [];
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i];
      const snap = path.join(app.getPath('userData'), `lotw-upload-${i}.adi`);
      fs.writeFileSync(snap, batchAdif(run.records), 'utf-8');
      const res = await runLotwBatch(tqsl, run.args(snap), snap, password, mapTqslExit, run.label);
      try { fs.unlinkSync(snap); } catch { /* best effort */ }
      done.push({ run, res });
      // A failed run (wrong password, no network, LoTW down) fails the same
      // way for every batch after it — stop instead of repeating it.
      if (!res.r.ok) break;
    }
    if (done.some((d) => d.res.r.ok)) {
      settings.lastLotwUploadAt = Date.now();
      saveSettings(settings);
    }
    const qsoPopoutWin = getQsoWindow();
    if (done.some((d) => d.res.stamped > 0) && qsoPopoutWin && !qsoPopoutWin.isDestroyed()) {
      qsoPopoutWin.webContents.send('qso-popout-refresh');
    }
    // Everything not uploaded, TQSL's skips and held-back activations alike,
    // in the one list the Settings result shows (GitHub #92).
    const notUploaded = [];
    for (const d of done) {
      for (const sk of d.res.skips) {
        notUploaded.push({ call: sk.CALL, date: sk.QSO_DATE, time: sk.TIME_ON || '', station: sk.STATION_CALLSIGN || '', reason: sk.reason || '', detail: sk.detail || '' });
      }
    }
    for (const b of held) {
      for (const q of b.records) {
        notUploaded.push({ call: q.CALL, date: q.QSO_DATE, time: q.TIME_ON || '', station: b.call, reason: `Activation ${b.ref} not uploaded`, detail: b.skip });
      }
    }
    let r;
    if (done.length === 1 && !activations.length) {
      // Home only: the message reads exactly as before.
      r = done[0].res.r;
    } else {
      const failed = done.find((d) => !d.res.r.ok);
      const parts = done.map((d) => {
        const x = d.res;
        if (!x.r.ok) return `${d.run.label}: ${x.r.message}`;
        return `${d.run.label}: ${x.stamped} marked as uploaded` +
          (x.alreadyAtLotw ? ` (${x.alreadyAtLotw} LoTW already had)` : '') +
          (x.skips.length ? `, ${x.skips.length} not uploaded (${x.groups.map((g) => `${g.n} × ${g.text}`).join('; ')})` : '') + '.';
      });
      const unrun = runs.slice(done.length).map((x) => x.label);
      r = {
        ok: !failed,
        message: (failed ? `LoTW upload stopped at ${failed.run.label}.` : `Uploaded to LoTW in ${done.length} part${done.length === 1 ? '' : 's'}: home, and each activation with its own grid and state.`) +
          ' ' + parts.join(' ') +
          (unrun.length ? ` Not tried after the failure: ${unrun.join(', ')}.` : '') +
          (held.length ? ` Not uploaded: ${held.map((b) => `${b.label}: ${b.skip}`).join('; ')}.` : '') +
          (notUploaded.length ? ' These stay unmarked until fixed.' : ''),
      };
      if (failed && failed.res.r.detail) r.detail = failed.res.r.detail;
    }
    if (notUploaded.length) {
      r.skippedTotal = notUploaded.length;
      r.skipped = notUploaded.slice(0, 200);
    }
    return r;
  }

  // One TQSL run over one batch file: exit code → outcome, then stamp the
  // batch's QSOs as sent except the ones TQSL named as skipped.
  function runLotwBatch(tqsl, args, snap, password, mapTqslExit, label) {
    sendCatLog(`[LoTW] ${label}: tqsl ${args.filter((x) => !password || x !== password).map((x) => (x === '' ? '""' : x)).join(' ')}`);
    return new Promise((resolve) => {
      const { execFile } = require('child_process');
      // maxBuffer: tqsl prints a multi-line complaint PER SKIPPED QSO to
      // stderr, and a big log whose grids don't match the Station Location
      // blows past Node's 1MB default — execFile then KILLS tqsl mid-run
      // ("stderr maxBuffer length exceeded", LZ3AW's "-1", 2026-08-14).
      execFile(tqsl, args, { timeout: 120000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
        const out = { r: null, stamped: 0, alreadyAtLotw: 0, skips: [], groups: [] };
        let r;
        if (err && typeof err.code !== 'number') {
          // execFile failed BEFORE tqsl could report an exit code — the old
          // "unexpected code -1" hid the real reason (LZ3AW 2026-08-14).
          if (err.code === 'ENOENT') {
            r = { ok: false, message: `TQSL could not be started — nothing runnable at ${tqsl}. Reinstall TrustedQSL or set where it is in ${require('../lib/tqsl').TQSL_SETTING_PLACE}.` };
          } else if (err.killed || err.signal) {
            r = { ok: false, message: 'TQSL did not finish within 2 minutes and was stopped. It is probably showing a dialog window (first-run setup, an update prompt, or a question about the log) — open TQSL once by itself, dismiss any prompts, then try again.' };
          } else {
            r = { ok: false, message: 'TQSL could not be run: ' + (err.message || String(err.code) || 'unknown error') + '.' };
          }
        } else {
          r = mapTqslExit(code);
        }
        out.r = r;
        // TQSL prints its story to stderr in batch mode — keep the tail.
        const tail = String(stderr || stdout || '').trim().split(/\r?\n/).slice(-3).join(' | ');
        if (tail) r.detail = tail;
        sendCatLog(`[LoTW] ${label}: ${r.ok ? 'OK' : 'FAILED'} (exit ${code}${err && err.signal ? ' signal ' + err.signal : ''}${err && typeof err.code === 'string' ? ' ' + err.code : ''}): ${r.message}${tail ? ' — ' + tail : ''}`);
        if (r.ok) {
          // Phase 1.5: stamp LOTW_QSL_SENT/LOTW_QSLSDATE on everything that
          // was in this batch except what tqsl's stderr named as skipped.
          // Dupes aren't listed (uploaded.db skips them silently) and ARE
          // stamped — a dupe is at LoTW by definition.
          try {
            const { parseTqslSkips, stampLotwSent, summarizeSkips } = require('../lib/lotw-flags');
            const snapshotQsos = parseAllRawQsos(snap);
            // "Previously Signed QSO" is TQSL saying LoTW already has it: those
            // are stamped as sent like silent dupes, never reported as skips.
            const skipSummary = summarizeSkips(parseTqslSkips(String(stderr || '')));
            const skips = skipSummary.real;
            const alreadyAtLotw = skipSummary.dupes.length;
            // ADIF has no JTTY submode yet (POTACAT logs MFSK/JTTY, lib/adif-writer.js).
            // TQSL skips what its config file does not know and says so only
            // in the stderr tail above — name the cause once per session.
            const jttyCount = snapshotQsos.filter((q) => String(q.SUBMODE || '').toUpperCase() === 'JTTY').length;
            if (jttyCount && !_lotwJttyNoticed) {
              _lotwJttyNoticed = true;
              sendCatLog(`[LoTW] ${jttyCount} JTTY QSO${jttyCount === 1 ? '' : 's'} in this upload: ADIF has not assigned the JTTY submode yet, so TQSL may have skipped ${jttyCount === 1 ? 'it' : 'them'} (see its detail above). They upload once TQSL's configuration learns JTTY.`);
            }
            const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
            let stats;
            mutateQsoLog((qsos) => {
              stats = stampLotwSent(qsos, snapshotQsos, skips, today);
              if (!stats.stamped) return false;
            });
            sendCatLog(`[LoTW] ${label}: marked ${stats.stamped} QSOs as uploaded` +
              (alreadyAtLotw ? ` (${alreadyAtLotw} TQSL reported as previously signed, so already at LoTW)` : '') +
              (stats.alreadyStamped ? ` (${stats.alreadyStamped} already marked)` : '') +
              (skips.length ? `; ${skips.length} skipped by TQSL stay unmarked` : ''));
            // Say WHICH QSOs TQSL skipped and why, in the log and in the
            // result, grouped by reason (GitHub #92: "which log?").
            for (const sk of skips) {
              sendCatLog(`[LoTW] skipped ${sk.CALL} ${sk.QSO_DATE} ${sk.TIME_ON || ''}${sk.STATION_CALLSIGN ? ' as ' + sk.STATION_CALLSIGN : ''} — ${sk.reason || 'no reason given'}${sk.detail ? ' (' + sk.detail + ')' : ''}`);
            }
            out.stamped = stats.stamped;
            out.alreadyAtLotw = alreadyAtLotw;
            out.skips = skips;
            out.groups = skipSummary.groups;
            if (stats.stamped > 0 || skips.length > 0) {
              const reasons = skipSummary.groups.map((g) => `${g.n} × ${g.text}`).join('; ');
              r.message += ` ${stats.stamped} QSOs marked as uploaded` +
                (alreadyAtLotw ? ` (${alreadyAtLotw} of them LoTW already had)` : '') +
                (skips.length ? `. ${skips.length} not uploaded: ${reasons}. These stay unmarked until fixed.` : '.');
            }
          } catch (stampErr) {
            sendCatLog('[LoTW] Sent-flag stamping failed (upload itself succeeded): ' + stampErr.message);
          }
        }
        resolve(out);
      });
    });
  }

  // ── LoTW Phase 3: confirmation download (lotwreport.adi) ────────────
  // Different auth than upload: the LoTW WEBSITE login, not the TQSL cert.
  async function lotwDownloadConfirmations(opts) { return track(downloadNow, opts); }
  async function downloadNow(opts) {
    const { buildLotwReportQuery, parseLotwAdif, looksLikeLotwAuthFailure, stampLotwConfirmations, nextLotwQslWindow } = require('../lib/lotw-report');
    const { lotwKey } = require('../lib/lotw-flags');
    const login = (opts && opts.login) || settings.lotwLogin;
    const password = (opts && opts.password) || settings.lotwPassword;
    if (!login || !password) return { ok: false, message: 'Enter your LoTW username and password first (your lotw.arrl.org website login).' };
    const logPath = settings.adifLogPath || path.join(app.getPath('userData'), 'potacat_qso_log.adi');
    if (!fs.existsSync(logPath)) return { ok: false, message: 'No QSO log to match confirmations against yet.' };
    // Incremental after the first pull, with a 7-day overlap so a QSL that
    // lands between runs can never slip through the crack.
    let qslSince = null;
    // #460: "Download all confirmations again" fetches from the beginning once.
    const fullAgain = !!(opts && opts.all);
    if (settings.lotwLastQslDownload && !fullAgain) {
      qslSince = new Date(settings.lotwLastQslDownload - 7 * 86400000).toISOString().slice(0, 10);
    }
    // Once: pulls before 2026-10-23 stamped the confirmation and dropped
    // the other station's certified STATE / county / grid that rides it.
    // One full pull fills those in for every confirmation already marked.
    const detailPull = qslSince && !settings.lotwDetailPulled;
    if (detailPull) qslSince = null;
    const q = buildLotwReportQuery({ login, password, qslSince });
    sendCatLog('[LoTW] Downloading confirmations' + (qslSince ? ` issued since ${qslSince}` : detailPull ? ' (full history once more, to pick up the states and grids LoTW certifies for each confirmation)' : ' (full history — the first run can take a minute)'));
    const res = await new Promise((resolve) => {
      const https = require('https');
      const req = https.get({ hostname: q.host, path: q.path, timeout: 120000 }, (resp) => {
        let body = '';
        resp.on('data', (d) => { body += d; });
        resp.on('end', () => resolve({ status: resp.statusCode, body }));
      });
      req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: 'timeout' }); });
      req.on('error', (e) => resolve({ status: 0, body: e.message }));
    });
    if (res.status !== 200) {
      sendCatLog(`[LoTW] Confirmation download failed (HTTP ${res.status})`);
      return { ok: false, message: res.status === 0 ? `Could not reach LoTW: ${res.body}.` : `LoTW answered HTTP ${res.status} — try again later.` };
    }
    if (looksLikeLotwAuthFailure(res.body)) {
      return { ok: false, message: 'LoTW rejected the login — check your lotw.arrl.org website username and password (this is NOT the certificate password).' };
    }
    const records = parseLotwAdif(res.body);
    let stats;
    const { qsos } = mutateQsoLog((log) => {
      stats = stampLotwConfirmations(log, records, lotwKey);
      if (!stats.confirmed && !stats.detailed) return false;
    }, 'pre-lotw-import');
    if (stats.confirmed > 0 || stats.detailed > 0) {
      loadWorkedQsos();
      const qsoPopoutWin = getQsoWindow();
      if (qsoPopoutWin && !qsoPopoutWin.isDestroyed()) qsoPopoutWin.webContents.send('qso-popout-refresh');
    }
    if (stats.detailed > 0) sendCatLog(`[LoTW] ${stats.detailed} QSOs gained the other station's certified state, county or grid from LoTW (what Worked All States counts)`);
    // #460: never move the window past a confirmation that matched nothing
    // (lib/lotw-report.js nextLotwQslWindow has the rule).
    settings.lotwLastQslDownload = nextLotwQslWindow({ previous: settings.lotwLastQslDownload, now: Date.now(), unmatchedDates: stats.unmatchedDates });
    settings.lotwDetailPulled = true;
    if (opts && opts.login) settings.lotwLogin = opts.login;
    if (opts && opts.password) settings.lotwPassword = opts.password;
    saveSettings(settings);
    const totalConfirmed = qsos.filter((x) => String(x.LOTW_QSL_RCVD || '').toUpperCase() === 'Y').length;
    // Unmatched = QSLs for QSOs this log doesn't have (other logger, edited
    // times). Name a few in the log so the operator can reconcile.
    if (stats.unmatched.length) {
      sendCatLog(`[LoTW] ${stats.unmatched.length} confirmations had no matching QSO in this log: ` + stats.unmatched.slice(0, 5).join('; ') + (stats.unmatched.length > 5 ? ' ...' : ''));
    }
    sendCatLog(`[LoTW] Confirmations: ${stats.confirmed} new, ${stats.alreadyConfirmed} already marked, ${stats.unmatched.length} unmatched — ${totalConfirmed} QSOs confirmed total`);
    return { ok: true, message: `${stats.confirmed} new confirmation${stats.confirmed === 1 ? '' : 's'} — ${totalConfirmed} QSOs confirmed on LoTW.` + (stats.detailed ? ` ${stats.detailed} QSOs gained the other station's state or grid.` : '') + (stats.unmatched.length ? ` ${stats.unmatched.length} had no matching QSO here (see log).` : '') };
  }
  ipcMain.handle('lotw-download-confirmations', (_e, opts) => lotwDownloadConfirmations(opts));

  // ── Club Log bulk upload (putlogs.php). The per-QSO realtime push
  // lives in the QSO fan-out next to the respots. ───────────────────────────────
  ipcMain.handle('clublog-upload', (_e, opts) => clublogUpload({
    email: opts && opts.email, password: opts && opts.password, callsign: opts && opts.callsign,
  }));
  // opts.records (main only, #155): the Logbook's chosen QSOs, sent as one
  // ADIF batch the same way. Absent = the whole log file, as before.
  async function clublogUpload(opts) { return track(clublogUploadNow, opts); }
  async function clublogUploadNow(opts) {
    opts = opts || {};
    const { CLUBLOG_PUTLOGS_URL, buildPutlogsMultipart, mapClublogResponse } = require('../lib/clublog');
    // Live dialog values win over saved settings (same as lotw-upload).
    const email = (opts && opts.email) || settings.clublogEmail;
    const password = (opts && opts.password) || settings.clublogPassword;
    const callsign = ((opts && opts.callsign) || settings.clublogCallsign || settings.myCallsign || '').toUpperCase();
    if (!email || !password) return { ok: false, message: 'Enter your Club Log email and Application Password first.' };
    if (!callsign) return { ok: false, message: 'Enter the callsign this log belongs to.' };
    const api = await getClublogApiKey();
    if (!api) return { ok: false, message: 'Club Log API key unavailable — check your internet connection, or POTACAT\'s application key has not been issued yet.' };
    const logPath = settings.adifLogPath || path.join(app.getPath('userData'), 'potacat_qso_log.adi');
    const chosen = Array.isArray(opts.records) ? opts.records : null;
    if (!chosen && !fs.existsSync(logPath)) return { ok: false, message: 'No QSO log to upload yet.' };
    if (chosen && !chosen.length) return { ok: false, message: 'No QSOs to upload.' };
    const { contentType, body } = buildPutlogsMultipart({
      email, password, callsign, api,
      filename: 'potacat.adi',
      fileContent: chosen ? require('../lib/lotw-split').batchAdif(chosen) : fs.readFileSync(logPath),
    });
    sendCatLog(`[ClubLog] Bulk upload for ${callsign}${chosen ? `: ${chosen.length} QSO${chosen.length === 1 ? '' : 's'} from the Logbook` : ''} (${Math.round(body.length / 1024)} KB)`);
    const res = await postToClublog(CLUBLOG_PUTLOGS_URL, contentType, body);
    const r = mapClublogResponse(res.status, res.body, 'bulk');
    sendCatLog(`[ClubLog] ${r.ok ? 'OK' : 'FAILED'} (HTTP ${res.status}): ${r.message}`);
    if (r.ok) { settings.lastClublogUploadAt = Date.now(); saveSettings(settings); }
    // #142: the same login as the realtime queue — a 200 lifts a paused
    // account (and sends what it held), a 403 pauses it.
    const clublogOutbox = getClublogOutbox();
    try { if (clublogOutbox) clublogOutbox.noteBulkResult({ email, password, callsign }, r); } catch {}
    return r;
  }

  return { lotwAutoTimer, lotwUpload, lotwDownloadConfirmations, clublogUpload };
}

return { share, register, busy };
};
