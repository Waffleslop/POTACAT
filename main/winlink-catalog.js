const path = require('path');
const WinlinkCatalog = require('../lib/winlink-catalog');

module.exports = function startWinlinkCatalog({
  ipcMain, settingsOwner, patOwner, app, winlinkMailboxDir, fs, _writeJsonAtomic, _settingsWriteStatus, saveSettings,
  winlinkState, winlinkPopoutSend, winlinkPush, winlinkSend, winlinkLog,
}) {
let settings = null;
let patClient = null;
settingsOwner.watch((s) => { settings = s; });
patOwner.watch((p) => { patClient = p; });

// ── Winlink catalog requests (docs/winlink-catalog.md) ──────────────────────
// Every decision is in lib/winlink-catalog.js and tested there; these
// functions are also run, with stand-ins, by test/winlink-catalog-glue-test.js.
// Here: the stored catalog (one file for every profile), what is kept per
// profile in settings (the keys of lib toSettings, and the picks), and Pat.
// Nothing here starts a session, and a request is queued only by the
// operator's click (the window's handlers, an ECHOCAT device's messages).

let _winlinkCatalog; // the stored catalog, or null; undefined until first asked for
let _winlinkCatalogListed = null; // which folders are listed, and for which mailbox (lib noteListed)
let _winlinkCatalogWantScan = false; // the panel was opened or the catalog asked for: look at the Inbox once
let _winlinkCatalogOpened = false;
let _winlinkCatalogScanning = false;
let _winlinkCatalogScanAgain = false;
let _winlinkCatalogBusy = false;

function winlinkCatalogPath() { return path.join(app.getPath('userData'), 'winlink-catalog.json'); }
function winlinkCatalogBox() { return String(winlinkMailboxDir() || ''); }

function winlinkCatalogStored() {
  if (_winlinkCatalog === undefined) {
    try { _winlinkCatalog = WinlinkCatalog.cleanStored(JSON.parse(fs.readFileSync(winlinkCatalogPath(), 'utf8'))); } catch { _winlinkCatalog = null; }
  }
  return _winlinkCatalog;
}

/** Write the catalog. true only when the file was really written: a write that throws, or that the settings write gate refuses, is false and sets nothing. */
function winlinkCatalogWrite(stored) {
  const p = winlinkCatalogPath();
  const t = Date.now();
  try { _writeJsonAtomic(p, stored); } catch { return false; }
  const st = _settingsWriteStatus.get(p);
  if (!(st && st.ok && st.at >= t)) return false;
  _winlinkCatalog = stored;
  return true;
}

function winlinkCatalogSave() { try { saveSettings(settings); } catch { /* said in the log by the settings writer */ } }

/** Keep what the rules returned (lib toSettings): a key with no value is removed. */
function winlinkCatalogKeep(patch) {
  for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete settings[k]; else settings[k] = v; }
}

/** A refresh listed these folders without an error (winlinkRefreshMailboxes). */
function winlinkCatalogListed(listed) {
  _winlinkCatalogListed = WinlinkCatalog.noteListed(_winlinkCatalogListed, listed, winlinkCatalogBox());
}

/** Where the request for the full catalog stands (lib settleRequest); a request the rules say to forget is forgotten here. */
function winlinkCatalogSettle() {
  const s = WinlinkCatalog.settleRequest({
    request: settings.winlinkCatalogRequest, outbox: winlinkState.list('out'), sent: winlinkState.list('sent'),
    lists: WinlinkCatalog.noteListed(_winlinkCatalogListed, [], winlinkCatalogBox()), stored: winlinkCatalogStored(), now: Date.now(),
  });
  if (s.drop) { delete settings.winlinkCatalogRequest; winlinkCatalogSave(); }
  return s;
}

function winlinkCatalogView() {
  const s = winlinkCatalogSettle();
  return {
    pendingKind: s.pendingKind, requestedAt: s.requestedAt,
    unreadable: settings.winlinkCatalogUnreadable, offer: settings.winlinkCatalogOffer,
    picks: settings.winlinkCatalogPicks, picksAt: settings.winlinkCatalogPicksAt,
  };
}

function winlinkCatalogStamp() { return WinlinkCatalog.stamp(winlinkCatalogStored(), winlinkCatalogView()); }

/** Tell every surface the catalog, the request, an offer or the picks changed. */
function winlinkCatalogChanged() {
  winlinkPopoutSend('winlink-catalog-updated');
  winlinkPush();
}

/** The panel's data. The first time it is asked for in a run, Inbox mail not examined before is looked at once (an older reply is found this way). */
function winlinkCatalogGet() {
  if (!_winlinkCatalogOpened) { _winlinkCatalogOpened = true; winlinkCatalogScan('opened'); }
  return WinlinkCatalog.payload(winlinkCatalogStored(), winlinkCatalogView());
}

/** Put request messages in the Outbox, one after another, through winlinkSend. */
async function winlinkCatalogSendAll(messages) {
  const queued = [];
  let sent = 0;
  try {
    for (const m of messages) {
      const r = await winlinkSend({ to: m.to, subject: m.subject, body: m.body });
      if (!r || !r.ok) return { ok: false, error: (r && r.error) || WinlinkCatalog.TEXT.sendFailed, queued, messages: sent };
      sent++;
      if (m.ids) queued.push(...m.ids);
    }
    return { ok: true, queued, messages: sent };
  } catch (e) {
    return { ok: false, error: e.message, queued, messages: sent };
  }
}

const WINLINK_CATALOG_BUSY = { ok: false, busy: true, error: 'The last request is still going into the Outbox.', queued: [], messages: 0 };

/** One catalog request at a time. */
async function winlinkCatalogQueue(messages) {
  if (_winlinkCatalogBusy) return WINLINK_CATALOG_BUSY;
  _winlinkCatalogBusy = true;
  try { return await winlinkCatalogSendAll(messages); } finally { _winlinkCatalogBusy = false; }
}

/** Put in Outbox: only items of the catalog in force (lib checkRequest), at most 10 IDs a message. What was queued joins the picks. */
async function winlinkCatalogRequest(ids) {
  if (!String(settings.myCallsign || '').trim()) return { ok: false, error: WinlinkCatalog.TEXT.noCallsign, queued: [], messages: 0 };
  const chk = WinlinkCatalog.checkRequest(ids, (winlinkCatalogStored() || {}).items);
  if (!chk.ok) return { ok: false, error: chk.error, queued: [], messages: 0 };
  const r = await winlinkCatalogQueue(WinlinkCatalog.buildRequests(chk.ids));
  if (r.queued.length) {
    settings.winlinkCatalogPicks = WinlinkCatalog.addRecent(settings.winlinkCatalogPicks, r.queued);
    settings.winlinkCatalogPicksAt = Date.now();
    winlinkCatalogSave();
    winlinkLog(`catalog: request for ${r.queued.length} item${r.queued.length === 1 ? '' : 's'} in the Outbox (${r.messages} message${r.messages === 1 ? '' : 's'}): ${r.queued.join(' ')}`);
    winlinkPush();
  }
  return { ...r, over: chk.over, picks: WinlinkCatalog.normalizePicks(settings.winlinkCatalogPicks) };
}

/** The LIST requests that are in Pat's Outbox right now ({mid, date}): a fresh listing, and each catalog request's body read (never the cached list). */
async function winlinkCatalogListsInOutbox() {
  const found = [];
  const out = await patClient.mailbox('out');
  for (const mid of WinlinkCatalog.requestEntries(out)) {
    if (WinlinkCatalog.isListBody((await patClient.message('out', mid)).body)) found.push(WinlinkCatalog.entryFor(out, mid));
  }
  return found;
}

/** Keep the request for the full catalog as the rules gave it; a newly queued one clears the could-not-read note (lib noteAfterRequest). */
function winlinkCatalogKeepRequest(request, queued) {
  winlinkCatalogKeep(WinlinkCatalog.toSettings({
    request, offer: settings.winlinkCatalogOffer, declined: settings.winlinkCatalogDeclined, examined: settings.winlinkCatalogExamined,
    unreadable: WinlinkCatalog.noteAfterRequest(settings.winlinkCatalogUnreadable, queued),
  }));
  winlinkCatalogSave();
  winlinkPush();
}

/**
 * Get / Update / Request again: one LIST request in the Outbox, when the rules
 * allow it (lib listRule). The lock is taken before the Outbox is listed, so
 * two presses cannot both queue. A LIST already there is said in words, and
 * adopted as the request when none was recorded (lib adoptRequest).
 */
async function winlinkCatalogRequestList(again) {
  const none = { queued: [], messages: 0 };
  if (!patClient) return { ok: false, error: 'Pat is not running', ...none };
  if (!String(settings.myCallsign || '').trim()) return { ok: false, error: WinlinkCatalog.TEXT.noCallsign, ...none };
  if (_winlinkCatalogBusy) return WINLINK_CATALOG_BUSY;
  _winlinkCatalogBusy = true;
  try {
    const before = await winlinkCatalogListsInOutbox();
    const rule = WinlinkCatalog.listRule({ inOutbox: before, kind: winlinkCatalogSettle().kind, again });
    if (!rule.queue) {
      winlinkCatalogKeepRequest(WinlinkCatalog.adoptRequest(settings.winlinkCatalogRequest, before, Date.now()), false);
      return { ok: true, already: true, text: rule.text, ...none };
    }
    const r = await winlinkCatalogSendAll([WinlinkCatalog.listRequest()]);
    if (!r.ok) return r;
    let after = before;
    try { after = await winlinkCatalogListsInOutbox(); } catch { /* the request is kept, its message unknown */ }
    winlinkCatalogKeepRequest(WinlinkCatalog.newRequest(Date.now(), before, after), true);
    winlinkLog('catalog: the request for the full catalog (LIST) is in the Outbox');
    winlinkCatalogScan('asked');
    return r;
  } catch (e) {
    return { ok: false, error: e.message, ...none };
  } finally {
    _winlinkCatalogBusy = false;
  }
}

/** Star or unstar an item in Your picks (lib mayStar); every open surface hears of it. */
function winlinkCatalogStar(id, on) {
  if (!WinlinkCatalog.mayStar(id, !!on, (winlinkCatalogStored() || {}).items)) return { ok: false, error: 'Unknown item' };
  settings.winlinkCatalogPicks = WinlinkCatalog.setStar(settings.winlinkCatalogPicks, id, !!on);
  settings.winlinkCatalogPicksAt = Date.now();
  winlinkCatalogSave();
  winlinkPush();
  return { ok: true };
}

/** "Use it" or "No thanks" on a catalog message nobody asked for. A catalog that cannot be saved leaves the offer as it was. */
async function winlinkCatalogOfferAnswer(use) {
  const offer = WinlinkCatalog.cleanOffer(settings.winlinkCatalogOffer);
  if (!offer) return { ok: false, error: WinlinkCatalog.TEXT.offerGone };
  let stored = null;
  if (use) {
    if (!patClient) return { ok: false, error: 'Pat is not running' };
    try { stored = WinlinkCatalog.useOffer(await patClient.message('in', offer.mid), offer, Date.now()); } catch (e) { return { ok: false, error: `Could not open that message: ${e.message}` }; }
    if (stored && !winlinkCatalogWrite(stored)) return { ok: false, error: WinlinkCatalog.TEXT.saveFailed };
    if (stored) winlinkLog(`catalog: using the catalog from ${offer.from} (${stored.items.length} items), as the operator chose`);
  }
  // Only the offer that was answered goes: a newer one may have arrived while Pat was asked (lib afterOffer).
  const kept = WinlinkCatalog.afterOffer({ offer: settings.winlinkCatalogOffer, declined: settings.winlinkCatalogDeclined, unreadable: settings.winlinkCatalogUnreadable }, offer, !!stored);
  winlinkCatalogKeep(WinlinkCatalog.toSettings({ ...kept, request: settings.winlinkCatalogRequest, examined: settings.winlinkCatalogExamined }));
  winlinkCatalogSave();
  winlinkCatalogChanged();
  return use && !stored ? { ok: false, error: WinlinkCatalog.TEXT.offerGone } : { ok: true };
}

/**
 * Look at Inbox mail not examined before, for a catalog (lib shouldScan,
 * scanInbox and applyScan decide everything). Reads only: a message is never
 * marked read, moved or changed.
 */
async function winlinkCatalogScan(why) {
  let mine = false;
  try {
    _winlinkCatalogWantScan = _winlinkCatalogWantScan || why !== 'mail';
    if (!patClient) return;
    if (_winlinkCatalogScanning) { _winlinkCatalogScanAgain = true; return; }
    const st = winlinkCatalogSettle();
    if (!WinlinkCatalog.shouldScan({ pending: st.pending, want: _winlinkCatalogWantScan })) return;
    _winlinkCatalogScanning = mine = true;
    const box = winlinkCatalogBox();
    const pat = patClient;
    const list = winlinkState.list('in');
    const seen = new Set(WinlinkCatalog.cleanExamined(settings.winlinkCatalogExamined, WinlinkCatalog.EXAMINED_LIMIT));
    const res = await WinlinkCatalog.scanInbox({
      list, seen, stored: winlinkCatalogStored(), pending: st.pending, requestAt: st.requestedAt,
      declined: settings.winlinkCatalogDeclined, now: Date.now(),
      read: (mid) => { if (patClient !== pat || winlinkCatalogBox() !== box) throw new Error('Pat stopped or the operator changed'); return pat.message('in', mid); },
      store: (stored) => winlinkCatalogBox() === box && winlinkCatalogWrite(stored),
    });
    if (winlinkCatalogBox() !== box) return; // another operator now: nothing of this pass is theirs
    const now = winlinkCatalogSettle(); // the request may have gone out while Pat was asked
    const next = WinlinkCatalog.applyScan({ request: settings.winlinkCatalogRequest, offer: settings.winlinkCatalogOffer, declined: settings.winlinkCatalogDeclined, unreadable: settings.winlinkCatalogUnreadable, examined: settings.winlinkCatalogExamined, now: Date.now(), requestInOutbox: now.inOutbox }, res, [...seen], list.length, list);
    winlinkCatalogKeep(WinlinkCatalog.toSettings(next.state));
    _winlinkCatalogWantScan = _winlinkCatalogWantScan && !next.lookDone;
    _winlinkCatalogScanAgain = _winlinkCatalogScanAgain || next.again;
    for (const line of res.logs) winlinkLog(line);
    if (res.failed) winlinkLog('catalog: part of the Inbox could not be looked at; it is tried again at the next refresh');
    if (next.save) winlinkCatalogSave();
    if (next.changed) winlinkCatalogChanged();
  } catch (e) {
    winlinkLog(`catalog: could not look through the Inbox: ${e.message}`);
  } finally {
    if (mine) {
      _winlinkCatalogScanning = false;
      if (_winlinkCatalogScanAgain) { _winlinkCatalogScanAgain = false; winlinkCatalogScan('mail'); }
    }
  }
}

// The mail window's own messages, answered here. Called by main.js at start.
// Driving a remote shack, the bridge sends these to the shack (docs/winlink-catalog.md).
function register() {
  ipcMain.handle('winlink-catalog-get', () => winlinkCatalogGet());
  ipcMain.handle('winlink-catalog-request', (_e, ids) => winlinkCatalogRequest(ids));
  ipcMain.handle('winlink-catalog-request-list', (_e, again) => winlinkCatalogRequestList(again === true));
  ipcMain.handle('winlink-catalog-offer', (_e, use) => winlinkCatalogOfferAnswer(use === true));
  ipcMain.handle('winlink-catalog-star', (_e, /** @type {any} */ o = {}) => winlinkCatalogStar(o.id, o.on));
}

return {
  register,
  winlinkCatalogSettle, scanning: () => _winlinkCatalogScanning,
  winlinkCatalogStamp, winlinkCatalogListed, winlinkCatalogScan, winlinkCatalogGet,
  winlinkCatalogRequest, winlinkCatalogRequestList, winlinkCatalogOfferAnswer, winlinkCatalogStar,
};
};
