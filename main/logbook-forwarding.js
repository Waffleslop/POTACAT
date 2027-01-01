const fs = require('fs');
const path = require('path');
const LogFreqField = require('../lib/log-freq-field');
const { adifAppMode } = require('../lib/adif-mode');
const { buildAdifRecord } = require('../lib/adif-writer');
const LoggerForward = require('../lib/logger-forward');
const StationCounty = require('../lib/station-county');
const { buildWrlContactInfo } = require('../lib/wrl-packet');
const QsoLog = require('../lib/qso-log');
const N3fjpEdits = require('../lib/n3fjp-edits'); // a contact edited in N3FJP updates ours (#1370)
const N3fjpDeleted = require('../lib/n3fjp-deleted');
const { QrzClient } = require('../lib/qrz');

module.exports = function startLogbookForwarding({
  settingsOwner, sendCatLog, extraUdpBridge, hamrsBridge, qsoLogPath, qsoLogSink, app, mutateQsoLog,
  importQsoRecords, saveSettings, loadWorkedQsos, loadWorkedParks, addClublog, refreshAfterImport,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

// --- Logbook forwarding ---

/**
 * Convert raw ADIF fields (uppercase keys from parseAllRawQsos) to the
 * qsoData format that buildAdifRecord() / forwardToLogbook() expect.
 */
function rawQsoToQsoData(raw) {
  const freqMhz = parseFloat(raw.FREQ || '0');
  return {
    callsign: raw.CALL || '',
    frequency: LogFreqField.exactKhzText(freqMhz * 1000), // MHz -> kHz, to the hertz (#794)
    // mode is the app mode (MFSK/JS8 -> JS8) for the loggers that take a mode
    // name (WRL, the log line); adifMode + submode carry the record's own pair
    // so buildAdifFields writes it back as it was (#381). SUBMODE used to be
    // dropped here, so a resend or Cloud-pull forward went out as bare MFSK.
    mode: adifAppMode(raw.MODE, raw.SUBMODE),
    adifMode: raw.MODE || '',
    submode: raw.SUBMODE || '',
    qsoDate: raw.QSO_DATE || '',
    timeOn: raw.TIME_ON || '',
    logSource: raw.APP_POTACAT_LOG_SOURCE || '',
    rstSent: raw.RST_SENT || '',
    rstRcvd: raw.RST_RCVD || '',
    txPower: raw.TX_PWR || '',
    myRig: raw.MY_RIG || '',
    myAntenna: raw.MY_ANTENNA || '',
    band: raw.BAND || '',
    sig: raw.SIG || '',
    sigInfo: raw.SIG_INFO || '',
    potaRef: raw.POTA_REF || '',
    sotaRef: raw.SOTA_REF || '',
    wwffRef: raw.WWFF_REF || '',
    operator: raw.OPERATOR || '',
    name: raw.NAME || '',
    state: raw.STATE || '',
    county: raw.CNTY || '',
    gridsquare: raw.GRIDSQUARE || '',
    country: raw.COUNTRY || '',
    comment: raw.COMMENT || '',
    mySig: raw.MY_SIG || '',
    mySigInfo: raw.MY_SIG_INFO || '',
    myPotaRef: raw.MY_POTA_REF || '',
    mySotaRef: raw.MY_SOTA_REF || '',
    myGridsquare: raw.MY_GRIDSQUARE || '',
    stationCallsign: raw.STATION_CALLSIGN || '',
    ownerCallsign: raw.OWNER_CALLSIGN || '',
    // Stable per-QSO identity — the WRL (N1MM UDP) sender emits it as <ID> so
    // the listener can dedup by contact, not by timestamp fingerprint. A
    // resend of the SAME QSO keeps the same ID; distinct QSOs never collide.
    uuid: raw.APP_POTACAT_UUID || '',
  };
}

/**
 * The real senders behind lib/logger-forward.js: what saveQsoRecord and the
 * Cloud pull (GitHub #267) hand the external-logger fan-out.
 */
function loggerForwardDeps() {
  return {
    forwardToLogbook: (q, ops) => forwardToLogbook(q, ops),
    sendExtraUdp: sendExtraUdpQso,
    sendToQrzLogbook: (q, ops) => sendToQrzLogbook(q, ops),
    addClublog,
    buildAdifRecord,
    newUuid: () => require('crypto').randomUUID(),
    log: (msg) => sendCatLog(msg),
    error: (msg) => console.error(msg),
  };
}

/** The Extra UDP destination's send (GridTracker / JTAlert next to the main logbook). */
async function sendExtraUdpQso(qsoData, host, port, format) {
  if (format === 'wsjtx') {
    // Reuse the persistent bridge so heartbeats have already registered
    // "POTACAT" as a source with GridTracker before the first QSO.
    if (!extraUdpBridge.socket || extraUdpBridge.host !== host || extraUdpBridge.port !== port) {
      extraUdpBridge.start(host, port);
    }
    const record = buildAdifRecord(qsoData);
    const adifText = `<adif_ver:5>3.1.4
<programid:7>POTACAT
<EOH>
${record}
`;
    await extraUdpBridge.sendQso(qsoData, adifText);
  } else {
    await sendUdpAdif(qsoData, host, port);
  }
}

/**
 * GitHub #267: a QSO of this station's that reached this PC only through the
 * Cloud pull (a paired phone logged it off-grid; #838: or any other device of
 * this station's) goes to the same external loggers a live QSO does.
 * lib/cloud-ipc.js decides which QSOs qualify. `only` = a retry of the
 * destinations that refused it (#838); Club Log is queued on the first send
 * only, its outbox retries by itself.
 */
async function forwardPulledQsoToLoggers(fields, { only } = {}) {
  const qsoData = rawQsoToQsoData(fields);
  const retry = Array.isArray(only);
  sendCatLog(`[Cloud] ${qsoData.callsign} ${qsoData.qsoDate} ${qsoData.timeOn} came in by Cloud sync (logged on another device): ${retry ? 'trying again: ' + only.join(', ') : 'forwarding to the external loggers'}`);
  const result = await LoggerForward.forwardToLoggers(qsoData, settings, loggerForwardDeps(), retry ? { only } : {});
  if (!retry) LoggerForward.queueClublog(qsoData, settings, loggerForwardDeps());
  return result;
}

function forwardToLogbook(qsoData, s = settings) {
  // A home contact reaches the other logger with the home grid as
  // MY_GRIDSQUARE (AE5JE). This copy only: the saved record and LoTW keep none.
  const homeGrid = StationCounty.forwardHomeGrid(qsoData, { grid: s.grid, state: s.homeState });
  if (homeGrid) qsoData = { ...qsoData, myGridsquare: homeGrid };
  const type = s.logbookType;
  const host = s.logbookHost || '127.0.0.1';
  const port = parseInt(s.logbookPort, 10);

  if (type === 'log4om') {
    // Optional: send via WSJT-X binary protocol. Required for Log4OM to
    // propagate QSOs to QRZ/Clublog (plain ADIF UDP is treated as a batch
    // import and skips upstream sync hooks).
    if (s.log4omWsjtxBinary) {
      const record = buildAdifRecord(qsoData);
      const adifText = `<adif_ver:5>3.1.4\n<programid:7>POTACAT\n<EOH>\n${record}\n`;
      const hp = port || 2237;
      if (!hamrsBridge.socket || hamrsBridge.host !== host || hamrsBridge.port !== hp) {
        hamrsBridge.start(host, hp);
      }
      return hamrsBridge.sendQso(qsoData, adifText);
    }
    return sendUdpAdif(qsoData, host, port || 2237);
  }
  if (type === 'hamrs') {
    const record = buildAdifRecord(qsoData);
    const adifText = `<adif_ver:5>3.1.4\n<programid:7>POTACAT\n<EOH>\n${record}\n`;
    // Start bridge if not running (or if host/port changed)
    const hp = port || 2237;
    if (!hamrsBridge.socket || hamrsBridge.host !== host || hamrsBridge.port !== hp) {
      hamrsBridge.start(host, hp);
    }
    return hamrsBridge.sendQso(qsoData, adifText);
  }
  if (type === 'hrd') {
    return sendUdpAdif(qsoData, host, port || 2333);
  }
  if (type === 'macloggerdx' || type === 'rumlogng') {
    // MacLoggerDX and RUMlogNG (Preferences > UDP > "Save QSOs to logbook")
    // speak the WSJT-X binary protocol (same as HamRS)
    const record = buildAdifRecord(qsoData);
    const adifText = `<adif_ver:5>3.1.4\n<programid:7>POTACAT\n<EOH>\n${record}\n`;
    const hp = port || 2237;
    if (!hamrsBridge.socket || hamrsBridge.host !== host || hamrsBridge.port !== hp) {
      hamrsBridge.start(host, hp);
    }
    return hamrsBridge.sendQso(qsoData, adifText);
  }
  if (type === 'logger32') {
    // Logger32's "Log QSOs received from WSJT-X" feature accepts the standard
    // WSJT-X binary QSO datagram on its configured UDP port (default 2237).
    // Reuse the same bridge we use for HamRS/MacLoggerDX/Log4OM-binary.
    const record = buildAdifRecord(qsoData);
    const adifText = `<adif_ver:5>3.1.4\n<programid:7>POTACAT\n<EOH>\n${record}\n`;
    const hp = port || 2237;
    if (!hamrsBridge.socket || hamrsBridge.host !== host || hamrsBridge.port !== hp) {
      hamrsBridge.start(host, hp);
    }
    return hamrsBridge.sendQso(qsoData, adifText);
  }
  if (type === 'n3fjp') {
    return n3fjpQueue(() => sendN3fjpTcp(qsoData, host, port || 1100));
  }
  if (type === 'dxkeeper') {
    return sendDxkeeperTcp(qsoData, host, port || 52001);
  }
  if (type === 'wavelog') {
    return sendWavelogHttp(qsoData, s);
  }
  if (type === 'wrl') {
    return sendWrlUdp(qsoData, host, port || 12060, s);
  }
  return Promise.resolve();
}

/**
 * Send a QSO via plain UDP ADIF packet.
 * Used by Log4OM 2 (port 2237) and HRD Logbook (port 2333). MacLoggerDX and
 * RUMlogNG get WSJT-X binary on 2237 instead (see WSJTX_BINARY_LOGGERS).
 */
function sendUdpAdif(qsoData, host, port) {
  return new Promise((resolve, reject) => {
    const dgram = require('dgram');
    const record = buildAdifRecord(qsoData);
    const adifText = `<adif_ver:5>3.1.4\n<programid:7>POTACAT\n<EOH>\n${record}\n`;
    const message = Buffer.from(adifText, 'utf-8');

    const client = dgram.createSocket('udp4');
    client.send(message, 0, message.length, port, host, (err) => {
      client.close();
      if (err) reject(err);
      else resolve();
    });
  });
}

/**
 * Send a QSO to World Radio League via N1MM-compatible ContactInfo UDP.
 * WRL Cat Control listens for these and forwards to the WRL cloud logbook.
 */
function sendWrlUdp(qsoData, host, port, s = settings) {
  return new Promise((resolve, reject) => {
    const dgram = require('dgram');
    // The packet build lives in lib/wrl-packet.js (pure + tested). Every
    // value is String()-coerced there: the Log QSO pop-out hands txPower in
    // as a Number while the ADIF resend path hands the same field in as a
    // String, and the old inline escXml called .replace on whatever it got —
    // so a pop-out QSO died with `str.replace is not a function` while
    // "Resend to Logbook" on the same contact worked (W9TEF 2026-09-19).
    const xml = buildWrlContactInfo(qsoData, {
      myCallsign: s.myCallsign,
      myGrid: s.grid,
    });

    const message = Buffer.from(xml, 'utf-8');
    const client = dgram.createSocket('udp4');
    client.send(message, 0, message.length, port, host, (err) => {
      client.close();
      if (err) reject(err);
      else resolve();
    });
  });
}

/**
 * Send a QSO to N3FJP via TCP ADDADIFRECORD command.
 * Format: <CMD><ADDADIFRECORD><VALUE>...adif fields...<EOR></VALUE></CMD>\r\n
 */
function sendN3fjpTcp(qsoData, host, port) {
  return new Promise((resolve, reject) => {
    const net = require('net');
    // N3FJP names the entity "USA" and fills DXCC from it; cty.dat's
    // "United States" leaves its DXCC field blank (AE5JE 2026-10-29).
    const record = require('../lib/n3fjp-pull').n3fjpCountry(buildAdifRecord(qsoData));
    const cmd = `<CMD><ADDADIFRECORD><VALUE>${record}</VALUE></CMD>\r\n`;

    let settled = false;
    const sock = net.createConnection({ host, port }, () => {
      sock.write(cmd, 'utf-8', () => {
        sock.end();
      });
    });

    // Wait for socket to fully close + brief delay — N3FJP needs time
    // between connections before it can accept the next one. The call in
    // progress (#712) learns the call is logged (N3FJP's entry window is
    // emptied after it) and whether N3FJP is there at all.
    sock.on('close', () => {
      if (!settled) {
        settled = true;
        n3fjpCip.reachable(true);
        n3fjpCip.logged(qsoData.callsign);
        setTimeout(resolve, 250);
      }
    });

    sock.setTimeout(5000);
    sock.on('timeout', () => {
      sock.destroy();
      if (!settled) { settled = true; n3fjpCip.reachable(false); reject(new Error('N3FJP connection timed out')); }
    });
    sock.on('error', (err) => {
      if (!settled) { settled = true; n3fjpCip.reachable(false); reject(new Error(`N3FJP: ${err.message}`)); }
    });
  });
}

// N3FJP takes one API connection at a time and needs a moment between them,
// so the forward of a QSO and the pull of its log never overlap.
let _n3fjpChain = Promise.resolve();
function n3fjpQueue(fn) {
  const run = _n3fjpChain.then(fn, fn);
  _n3fjpChain = run.catch(() => {});
  return run;
}

// The call in progress in N3FJP's entry window (#712, lib/n3fjp-call-in-progress.js):
// a spot pick, a call typed in a log field, the JTCAT QSO partner. Only the
// documented UPDATE TXTENTRYCALL + ACTION CALLTAB (and CLEAR after logging);
// nothing is logged here. N3FJP closed: nothing is said.
const N3fjpCip = require('../lib/n3fjp-call-in-progress');
const n3fjpCip = new N3fjpCip.CallInProgress({
  isEnabled: () => N3fjpCip.wanted(settings),
  send: (job) => n3fjpQueue(() => {
    // Waited behind a QSO send or the log pull: a newer call may have come.
    if (job.kind === 'call' && !n3fjpCip.isCurrent(job.call)) return { skipped: true };
    return sendN3fjpCommands(job.commands, settings.logbookHost || '127.0.0.1', parseInt(settings.logbookPort, 10) || 1100);
  }),
});

/**
 * Write N3FJP API commands on one connection, a short pause between them
 * (the API page asks for at least 5 ms after an ACTION). A short timeout: a
 * closed N3FJP must not hold up a real QSO waiting in the same queue.
 */
function sendN3fjpCommands(commands, host, port) {
  return new Promise((resolve, reject) => {
    const net = require('net');
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err); else setTimeout(resolve, 250); // N3FJP needs a moment between connections
    };
    const sock = net.createConnection({ host, port }, async () => {
      try {
        for (let i = 0; i < commands.length; i++) {
          if (i) await new Promise((r) => setTimeout(r, 30));
          await new Promise((r) => sock.write(commands[i], 'utf-8', r));
        }
      } catch { /* the error handler settles */ }
      sock.end();
    });
    sock.on('close', () => done());
    sock.setTimeout(1500);
    sock.on('timeout', () => { sock.destroy(); done(new Error('N3FJP connection timed out')); });
    sock.on('error', (err) => done(new Error(`N3FJP: ${err.message}`)));
  });
}

// Bring in contacts logged in N3FJP on its own (W6ING, lib/n3fjp-pull.js).
// The first pull reads the whole N3FJP log, later ones the latest 200; the
// duplicate check is the Import Log one, so POTACAT's own forwarded QSOs and
// anything already imported are skipped.
const N3fjpPull = require('../lib/n3fjp-pull');
const N3FJP_PULL_RECENT = 200;
const N3FJP_PULL_EVERY_MS = 5 * 60 * 1000;
let _n3fjpPullRunning = false;
let _n3fjpPullUnreachableLogged = false;
let _n3fjpPullSampleLogged = false;
let _n3fjpPullUnreadable = false; // a reply with nothing readable: stop for this session
const N3FJP_PROOF_TRIES = 3;
let _n3fjpProofTries = 0; // whole reads in a row that could not prove an edit
function n3fjpPullWanted() {
  return !!(settings && settings.n3fjpPull && settings.sendToLogbook && settings.logbookType === 'n3fjp');
}
/**
 * Confirmations on contacts the log already holds, from N3FJP's copy of the
 * same contacts (lib/n3fjp-pull.js confirmationPatch). The import skips a
 * known contact, so without this a later LoTW/ClubLog/eQSL confirmation never
 * showed (jgedmond 2026-11-02). One mutateLog write, journaled to the cloud.
 */
function n3fjpUpdateConfirmations(records) {
  // No confirmation anywhere in this pull: nothing can change (the patch is
  // additive), so the whole-log pass is skipped.
  if (!N3fjpPull.mayChangeConfirmations(records)) return 0;
  const { ContactIndex } = require('../lib/qso-match');
  const index = new ContactIndex(records);
  let n = 0;
  try {
    QsoLog.mutateLog(qsoLogPath(), (qsos) => {
      for (const q of qsos) {
        const m = index.findMatch(q);
        const patch = m && N3fjpPull.confirmationPatch(q, m);
        if (!patch) continue;
        for (const [k, v] of Object.entries(patch)) { if (v === '') delete q[k]; else q[k] = v; }
        n++;
      }
      return n ? qsos : false;
    }, { sink: qsoLogSink });
  } catch (err) {
    sendCatLog(`[N3FJP] Could not update confirmations: ${err.message}`);
    return 0;
  }
  if (n) sendCatLog(`[N3FJP] Updated confirmations on ${n} contact(s) from N3FJP`);
  return n;
}

// What N3FJP's list held at the last pull, per operator profile, so an edit made
// there can be told from one made here (lib/n3fjp-edits.js).
function n3fjpSeenPath() { return path.join(app.getPath('userData'), 'n3fjp-seen.json'); }
function n3fjpSeenAll() {
  try { const o = JSON.parse(fs.readFileSync(n3fjpSeenPath(), 'utf-8')); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; }
}
function n3fjpSaveSeen(all, profile, next) {
  if (JSON.stringify(all[profile]) === JSON.stringify(next)) return;
  try {
    fs.writeFileSync(n3fjpSeenPath() + '.tmp', JSON.stringify({ ...all, [profile]: next }));
    fs.renameSync(n3fjpSeenPath() + '.tmp', n3fjpSeenPath());
  } catch (err) { sendCatLog(`[N3FJP] Could not remember N3FJP's list: ${err.message}`); }
}
/** Contacts edited in N3FJP since the last pull are changed here too. Returns how many. */
function n3fjpApplyEdits(edits) {
  if (!edits.length) return 0;
  let done = [];
  mutateQsoLog((qsos) => { done = N3fjpEdits.applyEdits(qsos, edits); return done.length ? qsos : false; });
  for (const d of done) sendCatLog(`[N3FJP] Contact edited in N3FJP, updated here: ${d.from} is now ${d.to}`);
  return done.length;
}

async function n3fjpPull(reason) {
  if (!n3fjpPullWanted() || _n3fjpPullRunning || _n3fjpPullUnreadable || !app.isReady()) return null;
  _n3fjpPullRunning = true;
  const host = settings.logbookHost || '127.0.0.1';
  const port = parseInt(settings.logbookPort, 10) || 1100;
  const full = !settings.n3fjpPullFullDone;
  // Once a day the whole N3FJP log, so a confirmation that arrives weeks
  // after the contact (outside the latest 200) still reaches this log.
  const daily = !full && Date.now() - (settings.n3fjpPullConfirmAt || 0) > 24 * 3600 * 1000;
  try {
    const reply = await n3fjpQueue(() => N3fjpPull.requestList(host, port, N3fjpPull.listCommand({ recent: (full || daily) ? 0 : N3FJP_PULL_RECENT })));
    _n3fjpPullUnreachableLogged = false;
    n3fjpCip.reachable(true); // N3FJP is open again: the call in progress may go (#712)
    const { records, dropped } = N3fjpPull.parseListReply(reply);
    if (!_n3fjpPullSampleLogged || (!records.length && reply.trim())) {
      _n3fjpPullSampleLogged = true;
      sendCatLog(`[N3FJP] Log reply (${reply.length} bytes, ${records.length} contacts read, ${dropped} unreadable). Start: ${reply.slice(0, 300).replace(/\s+/g, ' ')}`);
    }
    if (dropped) sendCatLog(`[N3FJP] ${dropped} N3FJP contact(s) had no call, date, time or band POTACAT could read and were left out`);
    if (!records.length && reply.trim().length > 50) {
      // Asking again every 5 minutes would re-read the whole N3FJP log for nothing.
      _n3fjpPullUnreadable = true;
      sendCatLog('[N3FJP] POTACAT could not read any contacts in N3FJP\'s reply, so it stops asking until the next launch. Please send this log with Report a Bug.');
      return { imported: 0, skipped: 0, dropped };
    }
    for (const r of records) r.APP_POTACAT_IMPORTED_FROM = 'N3FJP';
    const seenAll = n3fjpSeenAll();
    const seenProfile = String(settings.activeProfile || 'default');
    const seen = seenAll[seenProfile];
    let all = records;
    const first = N3fjpEdits.compare(seen, records, full || daily);
    let { edits, next: seenNext } = first;
    if (first.cut || (edits.length && !(full || daily))) {
      // Missing from the latest 200, or from a reply cut short, is not proof of
      // an edit: the whole log is read (again) before a contact is changed.
      const again = N3fjpPull.parseListReply(await n3fjpQueue(() => N3fjpPull.requestList(host, port, N3fjpPull.listCommand({ recent: 0 })))).records;
      /** @type {{ cut?: boolean, edits?: {from: object, to: object}[], next?: object[] }} */
      const c = again.length >= records.length ? N3fjpEdits.compare(seen, again, true, first.cut && again.length === records.length) : { cut: true };
      const likely = first.held || first.edits;
      edits = [];
      if (!c.cut) {
        all = again;
        ({ edits, next: seenNext } = c);
        _n3fjpProofTries = 0;
      } else if (likely.length && ++_n3fjpProofTries <= N3FJP_PROOF_TRIES) {
        for (const e of likely) records.splice(records.indexOf(e.to), 1); // not imported until proven
        seenNext = seen; // the next pull finds the edit again
        sendCatLog(`[N3FJP] ${likely.length} contact(s) look edited in N3FJP, but its whole log did not arrive. POTACAT tries again at the next read.`);
      } else _n3fjpProofTries = 0; // after that many tries they come in as contacts of their own, as before
    }
    const edited = n3fjpApplyEdits(edits);
    // Contacts deleted here after an earlier pull are not brought back.
    const { records: wanted, left: keptDeleted } = N3fjpDeleted.withoutDeleted(records, settings.n3fjpDeletedKeys);
    // N3FJP's confirmations are merged by n3fjpUpdateConfirmations (its own rules).
    const { imported, skipped } = importQsoRecords(wanted, { mergeConfirmations: false, keep: (fresh, existing) => N3fjpEdits.withoutCorrectedHere(fresh, existing, seen, all) });
    if (records.length && seenNext) n3fjpSaveSeen(seenAll, seenProfile, seenNext);
    const confirmed = skipped ? n3fjpUpdateConfirmations(wanted) : 0;
    if (keptDeleted && (full || daily)) sendCatLog(`[N3FJP] ${keptDeleted} contact(s) you deleted here were not brought back`);
    // An empty reply is not a re-read: the next pull tries again.
    if ((full || daily) && records.length) { settings.n3fjpPullConfirmAt = Date.now(); saveSettings(settings); }
    if (full && (records.length || !reply.trim())) {
      settings.n3fjpPullFullDone = true;
      saveSettings(settings);
    }
    if (imported > 0 || confirmed > 0 || edited > 0) {
      loadWorkedQsos();
      loadWorkedParks();
      refreshAfterImport();
    }
    if (imported > 0 || full) {
      sendCatLog(`[N3FJP] Brought in ${imported} contact(s) logged in N3FJP${skipped ? `, ${skipped} already in this log` : ''} (${full ? 'whole N3FJP log' : `latest ${N3FJP_PULL_RECENT}`}, ${reason})`);
    }
    return { imported, skipped, dropped };
  } catch (err) {
    if (!_n3fjpPullUnreachableLogged) {
      _n3fjpPullUnreachableLogged = true;
      sendCatLog(`[N3FJP] Could not read the N3FJP log at ${host}:${port} (${err.message}). POTACAT tries again every 5 minutes while N3FJP is closed.`);
    }
    return null;
  } finally {
    _n3fjpPullRunning = false;
  }
}
setTimeout(() => { n3fjpPull('launch').catch(() => {}); }, 30000);
setInterval(() => { n3fjpPull('every 5 minutes').catch(() => {}); }, N3FJP_PULL_EVERY_MS);

/**
 * Send a QSO to DXLab DXKeeper via TCP externallog command.
 * Format: <command:11>externallog<parameters:N><ExternalLogADIF:M>...ADIF...<EOR><DeduceMissing:1>Y<QueryCallbook:1>Y
 * DXKeeper uses a single-connection model — open, send, close.
 */
function sendDxkeeperTcp(qsoData, host, port) {
  return new Promise((resolve, reject) => {
    const net = require('net');
    const record = buildAdifRecord(qsoData);
    const options = '<DeduceMissing:1>Y<QueryCallbook:1>Y';
    const adifTag = `<ExternalLogADIF:${Buffer.byteLength(record, 'utf-8')}>${record}`;
    const params = `${adifTag}${options}`;
    const cmd = `<command:11>externallog<parameters:${Buffer.byteLength(params, 'utf-8')}>${params}`;

    const sock = net.createConnection({ host, port }, () => {
      sock.write(cmd, 'utf-8', () => {
        sock.end();
        resolve();
      });
    });

    sock.setTimeout(5000);
    sock.on('timeout', () => {
      sock.destroy();
      reject(new Error('DXKeeper connection timed out'));
    });
    sock.on('error', (err) => {
      reject(new Error(`DXKeeper: ${err.message}`));
    });
  });
}

/**
 * Send a QSO to Wavelog via HTTP POST.
 * POST {url}/index.php/api/qso with JSON body { key, station_profile_id, type: 'adif', string: adifRecord }
 */
function sendWavelogHttp(qsoData, s = settings) {
  return new Promise((resolve, reject) => {
    let baseUrl = (s.wavelogUrl || '').trim().replace(/\/+$/, '');
    if (!baseUrl) return reject(new Error('Wavelog URL not configured'));
    const apiKey = s.wavelogApiKey;
    if (!apiKey) return reject(new Error('Wavelog API key not configured'));
    const stationId = s.wavelogStationId || '1';

    const record = buildAdifRecord(qsoData);
    const body = JSON.stringify({
      key: apiKey,
      station_profile_id: String(stationId),
      type: 'adif',
      string: record,
    });

    const url = new URL(baseUrl + '/index.php/api/qso');
    const isHttps = url.protocol === 'https:';
    const httpMod = isHttps ? require('https') : require('http');

    const req = httpMod.request({
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 10000,
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.status === 'created') {
            resolve();
          } else {
            // Wavelog's API gives extremely terse responses ("abort" /
            // "wrong key" / etc.). Annotate with the most common cause
            // for each so users don't have to guess. The full JSON +
            // ADIF preview goes in the CAT log to help when the hint
            // isn't enough.
            const reason = String(json.reason || json.status || 'unknown').toLowerCase();
            let hint = '';
            if (reason.includes('wrong key') || reason.includes('key'))    hint = ' — check the Wavelog API Key in Settings > Logging.';
            else if (reason.includes('station'))                            hint = ` — station_profile_id "${stationId}" not found or no permission. Check Wavelog account → Station Profiles for the correct numeric ID.`;
            else if (reason.includes('duplicate'))                          hint = ' — Wavelog flagged this QSO as a duplicate of an existing log entry.';
            else if (reason === 'abort')                                    hint = ` — usually one of: wrong station_profile_id (currently "${stationId}"), API key lacks permission for that profile, or the ADIF FREQ is out of any known amateur band (check the ADIF preview below).`;
            sendCatLog(`[Wavelog] Reject response: ${data.slice(0, 400)}`);
            sendCatLog(`[Wavelog] ADIF sent: ${record.slice(0, 400)}`);
            reject(new Error(`Wavelog: ${json.reason || json.status || 'unknown error'}${hint}`));
          }
        } catch {
          if (res.statusCode >= 200 && res.statusCode < 300) resolve();
          else reject(new Error(`Wavelog HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
        }
      });
    });

    req.on('error', (err) => reject(new Error(`Wavelog: ${err.message}`)));
    req.on('timeout', () => { req.destroy(); reject(new Error('Wavelog request timed out')); });
    req.write(body);
    req.end();
  });
}

/**
 * Upload a QSO to QRZ Logbook via their API.
 * Throws on failure (caller handles gracefully).
 */
async function sendToQrzLogbook(qsoData, s = settings) {
  const apiKey = s.qrzApiKey;
  if (!apiKey) throw new Error('QRZ API key not configured');

  // Comment already enriched with park name in saveQsoRecord()
  const record = buildAdifRecord(qsoData);
  return QrzClient.uploadQso(apiKey, record, s.myCallsign || '');
}

return {
  n3fjpCip, loggerForwardDeps, forwardPulledQsoToLoggers, n3fjpPull, rawQsoToQsoData, forwardToLogbook,
  sendToQrzLogbook,
};
};
