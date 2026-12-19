const electron = require('electron');
const { contextBridge, ipcRenderer } = electron;
const webFrame = electron.webFrame;

// webFrame is part of the sandbox-allowed surface in modern Electron, but
// if it's ever missing the zoom helpers degrade to no-ops rather than
// blowing up the whole exposeInMainWorld call. Mirrors preload-log-popout.
const setZoom = (factor) => { try { if (webFrame) webFrame.setZoomFactor(factor); } catch (e) { console.warn('[preload-qso-popout] setZoom:', e); } };
const getZoom = () => { try { return webFrame ? webFrame.getZoomFactor() : 1; } catch { return 1; } };

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  setZoom,
  getZoom,
  getAllQsos: () => ipcRenderer.invoke('get-all-qsos'),
  updateQso: (data) => ipcRenderer.invoke('update-qso', data),
  expandQsoMultipark: (data) => ipcRenderer.invoke('expand-qso-multipark', data),
  deleteQso: (idx, identity) => ipcRenderer.invoke('delete-qso', idx, identity), // identity: lib/qso-identity.js (#988)
  exportAdif: (qsos, opts) => ipcRenderer.invoke('export-adif', qsos, opts), // opts.fileName: lib/log-export-choice.js (#698)
  importAdif: () => ipcRenderer.invoke('import-adif'),
  findDuplicateQsos: () => ipcRenderer.invoke('find-duplicate-qsos'),
  deleteDuplicateQsos: (remove) => ipcRenderer.invoke('delete-duplicate-qsos', { remove }),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  getDefaultLogPath: () => ipcRenderer.invoke('get-default-log-path'),
  onQsoAdded: (cb) => ipcRenderer.on('qso-popout-added', (_e, qso) => cb(qso)),
  onQsoUpdated: (cb) => ipcRenderer.on('qso-popout-updated', (_e, data) => cb(data)),
  onQsoDeleted: (cb) => ipcRenderer.on('qso-popout-deleted', (_e, idx) => cb(idx)),
  onRefresh: (cb) => ipcRenderer.on('qso-popout-refresh', () => cb()),
  onSetSearch: (cb) => ipcRenderer.on('qso-popout-set-search', (_e, q) => cb(q)),
  onSetDates: (cb) => ipcRenderer.on('qso-popout-set-dates', (_e, r) => cb(r)), // #1239: Open today in the Logbook
  onTheme: (cb) => ipcRenderer.on('qso-popout-theme', (_e, theme) => cb(theme)),
  onColorblindMode: (cb) => ipcRenderer.on('colorblind-mode', (_e, enabled) => cb(enabled)),
  // Rig frequency push — used by "+ New QSO" to auto-fill the Freq field
  // with the radio's current frequency (N4DWJ 2026-06-09).
  onCatFrequency: (cb) => ipcRenderer.on('cat-frequency', (_e, hz) => cb(hz)),
  resolveCallsignLocations: (callsigns) => ipcRenderer.invoke('resolve-callsign-locations', callsigns),
  getPark: (ref) => ipcRenderer.invoke('get-park', ref),
  // The grid a station said on FT8/FT4 in the last 30 minutes, or '' (New QSO's Grid box).
  getHeardGrid: (call) => ipcRenderer.invoke('heard-grid', call),
  // The Send menu (#155): what is offered, then one service for the chosen rows' identities.
  logbookSendMenu: () => ipcRenderer.invoke('logbook-send-menu'),
  logbookSend: (req) => ipcRenderer.invoke('logbook-send', req),
  saveQso: (qsoData) => ipcRenderer.invoke('save-qso', qsoData),
  // One contact as logged (comma lists welcome); main builds its records.
  logContact: (entry) => ipcRenderer.invoke('log-contact', entry),
  openExternal: (url) => ipcRenderer.send('open-external', url),
  // Contact details window for a row's station: { call, idx, identity } (lib/contact-card.js).
  openContactCard: (req) => ipcRenderer.send('contact-card-open', req),
  minimize: () => ipcRenderer.send('qso-popout-minimize'),
  maximize: () => ipcRenderer.send('qso-popout-maximize'),
  close: () => ipcRenderer.send('qso-popout-close'),
});
