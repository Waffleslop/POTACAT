const fs = require('fs');
const WinlinkPat = require('../lib/winlink-pat');
const WinlinkModes = require('../lib/winlink-modes');
const WinlinkReach = require('../lib/winlink-reach');
const WinlinkMailView = require('../lib/winlink-mail-view');
const WinlinkFav = require('../lib/winlink-favourites');
const WinlinkHistory = require('../lib/winlink-history');

module.exports = function startWinlinkGateways({
  ipcMain, patOwner, patCodesOwner, settingsOwner, winlinkLog, saveSettings, winlinkReachOpts, winlinkState, _voacapService, winlinkPaths,
}) {
let settings = null;
let patClient = null;
let _patServiceCodes = null;
patOwner.watch((p) => { patClient = p; });
patCodesOwner.watch((codes) => { _patServiceCodes = codes; });
settingsOwner.watch((s) => { settings = s; });

// Pat's gateway list is ONE cache file for every mode (its data dir,
// rmslist.json), and Pat writes it by truncating and copying into it in place
// (pat v1.0.0 internal/cmsapi GetGatewayStatusCached: os.Create + io.Copy).
// Two requests that overlap while it is missing interleave their writes, and
// from then on every list is "500 — invalid character ':' after object
// key:value pair": Pat never re-downloads a cache that exists (a user picking
// Mercury, 2026-10-24). So POTACAT asks one at a time, and a list Pat cannot
// parse is fetched once more with force-download, which rewrites the file.
let _winlinkRmslistChain = Promise.resolve();
function winlinkRmslistSafe(opts) {
  const run = async () => {
    try {
      return await patClient.rmslist(opts);
    } catch (e) {
      if (!WinlinkPat.isCorruptCacheError(e && e.message)) throw e;
      winlinkLog(`gateway list: Pat's cached list is damaged (${e.message}) — downloading it again`);
      return patClient.rmslist({ ...opts, forceDownload: true });
    }
  };
  const p = _winlinkRmslistChain.then(run, run);
  _winlinkRmslistChain = p.catch(() => {});
  return p;
}

async function winlinkGateways(mode, band, { refresh = false } = {}) {
  if (!patClient) return { ok: false, error: 'Pat is not running' };
  // Winlink lists Mercury-capable gateways under VARA (Mercury speaks VARA's
  // TNC protocol); the operator's own tagged list rides on top.
  const patMode = mode === 'ardop' ? 'ardop' : mode === 'packet' ? 'packet' : mode === 'varafm' ? 'varafm' : 'varahf';
  // An HF list with prediction on waits for Pat to rank every gateway (the
  // VARA HF list is the longest); everything else answers in seconds.
  const predicting = !WinlinkModes.isFmMode(mode) && settings.winlinkPrediction !== false;
  const timeoutMs = predicting ? WINLINK_PREDICTED_LIST_MS : 30000;
  const t0 = Date.now();
  let listNote = '';
  try {
    // Pat never downloads its list file again by itself (plan 2.1). Download it
    // when the operator pressed Refresh, when the service codes changed, and
    // when the last download (per profile) is over 24 hours old. Always through
    // winlinkRmslistSafe: its chain keeps list requests one at a time.
    const listNow = Date.now();
    let why = WinlinkPat.listDownloadReason({
      codes: _patServiceCodes, lastCodes: settings.winlinkListCodes,
      fetchedAt: settings.winlinkListFetchedAt, now: listNow, refresh, failedAt: _winlinkListFailedAt,
    });
    // A download already queued for the same automatic reason: this request
    // waits behind it in the chain and gets the fresh file without a second one.
    if (why && why !== 'refresh' && _winlinkListForcing) why = '';
    const logOpts = { codeCount: _patServiceCodes.length, fetchedAt: settings.winlinkListFetchedAt, now: listNow };
    if (why) _winlinkListForcing++;
    let list = await winlinkRmslistSafe({ mode: patMode, band, timeoutMs, ...(why ? { forceDownload: true } : {}) })
      .catch((e) => {
        if (!why) throw e;
        // Pat writes nothing when a forced download fails: its own list is still there.
        _winlinkListFailedAt = Date.now();
        const fellBack = WinlinkPat.listFallsBackToCache(e && e.message);
        winlinkLog(WinlinkPat.listDownloadLogLine(why, { ...logOpts, ok: false, error: e && e.message, fellBack }));
        if (!fellBack) throw e;
        listNote = 'Winlink could not be reached, so this is the list downloaded before.';
        return winlinkRmslistSafe({ mode: patMode, band, timeoutMs });
      })
      .finally(() => { if (why) _winlinkListForcing--; });
    if (why && !listNote) {
      _winlinkListFailedAt = 0;
      settings.winlinkListCodes = _patServiceCodes.join(',');
      settings.winlinkListFetchedAt = Date.now();
      winlinkLog(WinlinkPat.listDownloadLogLine(why, { ...logOpts, ok: true }));
      try { saveSettings(settings); } catch {}
    }
    // MERCURY gateways only in the VARA HF list and only when Mercury is chosen;
    // then that list is Mercury gateways only. Before anything sees the list.
    list = WinlinkPat.gatewaysForChoice(list, { mode, mercury: WinlinkPat.mercuryChosen(settings) });
    // Gateways whose service code says they run a community modem (DATA2G and
    // the like) go after the standard ones, marked ownModem; Connect stays allowed.
    list = WinlinkPat.groupOwnModemGateways(list);
    const secs = Math.round((Date.now() - t0) / 1000);
    if (secs >= 20) winlinkLog(`gateway list (${mode}): Pat took ${secs} s to rank ${list.length} gateways by propagation`);
    if (predicting && list.some((g) => g.quality != null)) {
      // Remembered so the next ranking can say how long it will take (#254).
      settings.winlinkPredictMs = { ...(settings.winlinkPredictMs || {}), [mode]: Date.now() - t0 };
      try { saveSettings(settings); } catch {}
    }
    if (mode === 'mercury') {
      const tagged = new Set((settings.winlinkMercuryGateways || []).map((c) => String(c).toUpperCase()));
      list = list.map((g) => ({ ...g, mercury: tagged.has(g.call) }));
    }
    // Only gateways this radio can call (lib/winlink-reach.js): an amateur
    // band it is set up for (Settings > Radio), inside its range. The Band
    // picker offers only those bands, and "All" means all of them.
    const onBands = WinlinkReach.gatewaysInReach(list, winlinkReachOpts());
    list = onBands.list;
    winlinkState.setGateways(mode, band, list);
    // Pat ranks by predicted link quality when its engine answered; a row
    // with no quality means the engine was off, unreachable, or the gateway
    // is above HF (VOACAP stops at 30 MHz). Say which order the list is in.
    const hf = !WinlinkModes.isFmMode(mode);
    const predicted = list.some((g) => g.quality != null);
    // The count left out is its own field: the mail window puts it as the
    // last line of the gateway list instead of a sentence beside it (#254,
    // Casey 2026-11-11: "I don't need to see that forever").
    const leftOut = onBands.dropped || 0;
    // No grid square: Pat has no distances and cannot predict from here, so
    // the list is in no useful order; say what to set and where (#435).
    const note = WinlinkMailView.gridNote(settings.grid) || WinlinkPat.rankingNote({ predicted, count: list.length, hf });
    const tell = `gateways (${mode}${band ? ', ' + band : ''})${WinlinkMailView.hasGrid(settings.grid) ? '' : ' with no grid square set'}: ${list.length} listed${onBands.dropped ? ' (' + onBands.dropped + ' the radio cannot call left out)' : ''}, ${predicted ? list.filter((g) => g.quality != null).length + ' with a propagation prediction' : 'nearest first' + (hf && settings.winlinkPrediction !== false && list.length ? (_voacapService.up === false ? ` — POTACAT's VOACAP service is not available (${_voacapService.why})` : ' — no prediction came back') : '')}`;
    if (tell !== _winlinkGatewaysLogged) { _winlinkGatewaysLogged = tell; winlinkLog(tell); }
    return { ok: true, mode, band: band || '', list, predicted, note, leftOut, ...(listNote ? { listNote } : {}) };
  } catch (e) {
    // Said in the log: a list that never arrives was invisible in every bug
    // report (i5ekx: VARA HF, "it no longer downloads the list of gateways").
    winlinkLog(`gateway list (${mode}) failed after ${Math.round((Date.now() - t0) / 1000)} s: ${e.message}${predicting ? ' (Pat ranks every gateway by propagation first; Rank gateways by predicted propagation in Settings > Station, Winlink, turns that off)' : ''}`);
    return { ok: false, error: e.message };
  }
}
let _winlinkGatewaysLogged = '';
/** When a forced list download last failed (the automatic reasons then wait an hour; lib/winlink-pat.js LIST_RETRY_MS). */
let _winlinkListFailedAt = 0;
/** Forced list downloads queued or running (an automatic reason does not queue a second). */
let _winlinkListForcing = 0;
const WINLINK_PREDICTED_LIST_MS = 120000;

/**
 * Gateway history (#254): one row per gateway, mode and dial the operator has
 * called, newest first, from Pat's own event log, each marked when it is in
 * My gateways. No log yet (Pat never ran): an empty list.
 */
async function winlinkHistoryGet() {
  let text = '';
  try { text = await fs.promises.readFile(winlinkPaths().eventLog, 'utf8'); }
  catch (e) { if (e.code !== 'ENOENT') return { ok: false, error: `Could not read Pat's event log: ${e.message}` }; }
  const favs = WinlinkFav.normalize(settings.winlinkFavourites);
  const gateways = WinlinkHistory.gateways(WinlinkHistory.parseEvents(text))
    .slice(0, 300)
    .map((g) => ({ ...g, dialKhz: g.khz, saved: WinlinkFav.has(favs, g) }));
  return { ok: true, gateways };
}

// The mail window's own messages, answered here. Called by main.js at start.
function register() {
  ipcMain.handle('winlink-cmd-gateways', (_e, /** @type {any} */ { mode, band, refresh } = {}) => winlinkGateways(String(mode || 'ardop'), band ? String(band) : '', { refresh: refresh === true }));
  ipcMain.handle('winlink-cmd-history', () => winlinkHistoryGet());
}

return {
  register,
  winlinkGateways, winlinkHistoryGet,
};
};
