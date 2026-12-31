// What the windows ask about contests and events: the Contests list, event boards and progress, and saving an
// event's contacts to a file. Marking past contacts with an event writes the log and stays in main.js.
const fs = require('fs');
const path = require('path');
const { parseAllRawQsos } = require('../lib/adif');
const { adifModeSubmode } = require('../lib/adif-mode');
const { ADIF_HEADER, adifField } = require('../lib/adif-writer');
const EventRegistry = require('../lib/event-registry');

module.exports = function startEventMessages({
  app, ipcMain, dialog, windows, getSettings, saveSettings, contestsFeed, eventBoards,
}) {
const {
  currentEvents, eventRowCounts, mergedEventProgress, setEventOptIn, scanLogForEvents, setEventWatchlist, setEventSnooze,
  setEventMeter, answerEventAnnouncement, setEventBanner, getEventProgress, markEventRegion, setEventItemManual,
  pushEventsToRenderer,
} = eventBoards;
let win = null;
windows.watch('main', (w) => { win = w; });

// Each is called by main.js at start, where its handlers have always been registered.
function registerContests() {
  ipcMain.handle('get-contests', () => {
    const now = new Date();
    const resolved = contestsFeed.resolvedAt(now);
    // Unified-registry Phase B: contests superseded by a live tracked event
    // (alias-resolved — 13 Colonies exists in both catalogs) carry the event
    // linkage so the Contests view renders ONE connected row: tracked state,
    // live progress, and a jump to the event board instead of a static
    // disconnected entry.
    const aliasByContest = new Map();
    for (const ev of currentEvents()) {
      const cid = EventRegistry.contestIdForEvent(ev);
      if (cid) aliasByContest.set(cid, ev.id);
    }
    const eventStates = getSettings().events || {};
    const rows = resolved.map((c) => {
      const out = {
        ...c,
        kind: EventRegistry.kindForContest(c),
        start: c.start ? c.start.toISOString() : null,
        end: c.end ? c.end.toISOString() : null,
      };
      const evId = aliasByContest.get(c.id);
      if (evId) {
        const ev = currentEvents().find((e) => e.id === evId);
        const st = eventStates[evId];
        out.supersededBy = evId;
        out.eventTracked = !!(st && st.optedIn);
        Object.assign(out, eventRowCounts(ev, st));
      }
      return out;
    });
    // Phase B, the server-drivable half: scheduled events with NO catalog
    // counterpart (WRTC 2026) render as contest rows too — push a definition
    // to events/active.json and it appears in this view within the 4-hour
    // refetch, no release. `supersededBy` here points at the event itself so
    // the existing tracked-chip renderer links the row to the event board.
    for (const ev of currentEvents()) {
      const synth = EventRegistry.synthesizeContestEntry(ev, resolved);
      if (!synth) continue;
      const st = eventStates[ev.id];
      synth.supersededBy = ev.id;
      synth.eventTracked = !!(st && st.optedIn);
      Object.assign(synth, eventRowCounts(ev, st));
      rows.push(synth);
    }
    return { now: now.toISOString(), contests: rows };
  });
}

function registerBoards() {
  ipcMain.handle('get-active-events', () => {
    const eventStates = getSettings().events || {};
    return currentEvents().map(ev => ({
      ...ev,
      optedIn: !!(eventStates[ev.id] && eventStates[ev.id].optedIn),
      dismissed: !!(eventStates[ev.id] && eventStates[ev.id].dismissed),
      watchlistOn: !!(eventStates[ev.id] && eventStates[ev.id].watchlistOn),
      snoozeUntil: (eventStates[ev.id] && eventStates[ev.id].snoozeUntil) || 0,
      bannerHidden: !!(eventStates[ev.id] && eventStates[ev.id].bannerHidden),
      progress: mergedEventProgress(eventStates[ev.id]),
    }));
  });

  ipcMain.handle('set-event-optin', (_e, { eventId, optedIn, dismissed }) => {
    setEventOptIn(eventId, optedIn, dismissed);
    // Scan existing log for matching QSOs when user opts in
    if (optedIn) scanLogForEvents();
    return true;
  });

  ipcMain.handle('set-event-watchlist', (_e, { eventId, on }) => {
    setEventWatchlist(eventId, on);
    return true;
  });

  ipcMain.handle('set-event-snooze', (_e, { eventId, snoozeUntil }) => {
    setEventSnooze(eventId, snoozeUntil);
    return true;
  });

  // "Not now" on the wolf meter (shown: false), or "Show the meter" on the board.
  ipcMain.handle('set-event-meter', (_e, /** @type {any} */ { eventId, shown } = {}) => {
    setEventMeter(String(eventId || ''), !!shown);
    return true;
  });

  // The announcement dialog's answer: 'cta' or 'later'. Both mark it seen.
  ipcMain.handle('event-announce-answer', (_e, /** @type {any} */ { id, answer } = {}) => {
    return answerEventAnnouncement(String(id || ''), answer === 'cta' ? 'cta' : 'later');
  });

  ipcMain.handle('set-event-banner', (_e, /** @type {any} */ { eventId, shown } = {}) => {
    setEventBanner(String(eventId || ''), !!shown);
    return true;
  });

  ipcMain.handle('get-event-progress', (_e, eventId) => {
    return getEventProgress(eventId);
  });

  ipcMain.handle('mark-event-region', (_e, { eventId, region, qsoData }) => {
    markEventRegion(eventId, region, qsoData);
    return true;
  });

  // Manual checklist toggle from the desktop board (station worked outside POTACAT).
  ipcMain.handle('set-event-item', (_e, { eventId, itemId, worked }) => {
    setEventItemManual(eventId, itemId, !!worked);
    return true;
  });

  ipcMain.handle('reset-event-progress', (_e, eventId) => {
    if (getSettings().events && getSettings().events[eventId]) {
      getSettings().events[eventId].progress = {};
      saveSettings(getSettings());
      pushEventsToRenderer();
    }
    return true;
  });
}

function registerExport() {
  ipcMain.handle('export-event-adif', async (_e, { eventId }) => {
    const state = getSettings().events && getSettings().events[eventId];
    const event = currentEvents().find(ev => ev.id === eventId);
    if (!event) return { success: false, error: 'Event not found' };

    // Preferred source: log records stamped with this event at save time
    // (APP_POTACAT_EVENT) — the COMPLETE set with full fidelity, including
    // repeat contacts with the same station on other bands/modes (a WRTC
    // chaser can work each of the 50 stations up to 10 times; the progress
    // board keeps one per checklist item). Falls back to progress-derived
    // records for events/QSOs that predate stamping.
    let records = [];
    try {
      const logPath = getSettings().adifLogPath || path.join(app.getPath('userData'), 'potacat_qso_log.adi');
      if (fs.existsSync(logPath)) {
        records = parseAllRawQsos(logPath)
          .filter((r) => String(r.APP_POTACAT_EVENT || '').trim() === eventId)
          .map((r) => {
            // Strip app-internal bookkeeping from the share copy.
            const { APP_POTACAT_UUID, APP_POTACAT_VERSION, APP_POTACAT_MERGED_UUIDS, ...out } = r;
            return out;
          });
      }
    } catch { /* fall through to progress-derived records */ }

    if (!records.length) {
      if (!state || !state.progress) return { success: false, error: 'No progress data' };
      // Build ADIF records from progress entries (legacy pre-stamping path)
      for (const [region, qso] of Object.entries(state.progress)) {
        const entry = (event.schedule || []).find(s => s.region === region);
        // The progress entry keeps the app mode; ADIF wants MFSK/JS8 etc.
        const ms = adifModeSubmode(qso.mode, '');
        records.push({
          CALL: qso.call,
          QSO_DATE: (qso.date || '').replace(/-/g, ''),
          TIME_ON: qso.time || '0000',
          BAND: qso.band,
          MODE: ms.mode,
          SUBMODE: ms.submode || '',
          FREQ: qso.freq ? (parseFloat(qso.freq) / 1000).toFixed(6) : '',
          RST_SENT: qso.rstSent || '59',
          RST_RCVD: qso.rstRcvd || '59',
          STATE: region,
          COMMENT: `${event.name} - ${entry ? entry.regionName : region}`,
          STATION_CALLSIGN: getSettings().myCallsign || '',
          OPERATOR: getSettings().myCallsign || '',
        });
      }
    }

    const parentWin = win;
    const startDir = (getSettings().lastAdifExportDir && fs.existsSync(getSettings().lastAdifExportDir))
      ? getSettings().lastAdifExportDir
      : app.getPath('documents');
    const result = await dialog.showSaveDialog(parentWin, {
      title: `Export ${event.name} ADIF for LOTW`,
      defaultPath: path.join(startDir, `potacat_${eventId}.adi`),
      filters: [
        { name: 'ADIF Files', extensions: ['adi', 'adif'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (result.canceled) return null;

    let content = ADIF_HEADER;
    for (const rec of records) {
      const parts = [];
      for (const [key, value] of Object.entries(rec)) {
        if (value != null && value !== '') parts.push(adifField(key, value));
      }
      content += '\n' + parts.join(' ') + ' <EOR>\n';
    }
    fs.writeFileSync(result.filePath, content, 'utf-8');
    // Remember folder for the next export
    const dir = path.dirname(result.filePath);
    if (dir && dir !== getSettings().lastAdifExportDir) {
      getSettings().lastAdifExportDir = dir;
      saveSettings(getSettings());
    }
    return { success: true, filePath: result.filePath, count: records.length };
  });
}

return { registerContests, registerBoards, registerExport };
};
