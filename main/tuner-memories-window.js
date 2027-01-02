// The Tuner Memories window: open and close, and the runs saved on this PC: list, read, compare, export.
const fs = require('fs');
const path = require('path');
const AtuWizard = require('../lib/atu-wizard');

// Starting, pausing and ending a run, and everything it asks of the radio, stay in main.js. onClosed ends a run.
module.exports = function startTunerMemoriesWindow({
  appRoot, app, ipcMain, dialog, BrowserWindow, windows, windowLook, getActiveRig, lastRunState, onClosed,
}) {
const { rememberWindowPlace, getIconPath, windowFrame, themeQuery, getThemeWindowBg } = windowLook;
let atuWizardWin = null;             // the pop-out window

function atuWizardRunsDir(rigId) { return path.join(app.getPath('userData'), 'atu-runs', String(rigId || 'rig').replace(/[^\w.-]/g, '_')); }
function atuWizardListRuns(rigId) {
  try {
    const dir = atuWizardRunsDir(rigId);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort().reverse().map(f => {
      try {
        const run = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        const s = AtuWizard.summarize(run.points || []);
        return { file: f, at: run.runAt, verify: !!run.verify, phase: run.phase, total: s.total, green: s.green, problems: s.problems, counts: s.counts, antennaPort: run.antennaPort || '' };
      } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}
function atuWizardReadRun(rigId, file) {
  if (!/^[\w.-]+\.json$/.test(String(file || ''))) return null;
  try { return JSON.parse(fs.readFileSync(path.join(atuWizardRunsDir(rigId), file), 'utf8')); } catch { return null; }
}
/** Bypass-SWR rises since the previous calibration (antenna or coax trouble, early). */
function atuWizardTrend(rigId) {
  const runs = atuWizardListRuns(rigId).filter(r => !r.verify);
  if (runs.length < 2) return [];
  return AtuWizard.trendFlags(atuWizardReadRun(rigId, runs[0].file), atuWizardReadRun(rigId, runs[1].file));
}

// Called by main.js at start, where these handlers have always been registered. Gives back what opens the window.
function register() {
  // --- Tuner Memories pop-out: the ATU Calibration Wizard (lib/atu-wizard.js) ---
  const open = () => {
    if (atuWizardWin && !atuWizardWin.isDestroyed()) { atuWizardWin.focus(); return; }
    const isMac = process.platform === 'darwin';
    atuWizardWin = new BrowserWindow({
      minWidth: 560, minHeight: 420,
      width: 920, height: 700,
      title: 'POTACAT — Tuner Memories',
      backgroundColor: getThemeWindowBg(),
      show: false,
      ...windowFrame(),
      icon: getIconPath(),
      webPreferences: {
        preload: path.join(appRoot, 'preload-atu-wizard-popout.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    windows.set('tunerMemories', atuWizardWin);
    rememberWindowPlace(atuWizardWin, 'atuWizardPopoutBounds', { minWidth: 560, minHeight: 420 });
    atuWizardWin.show();
    atuWizardWin.setMenuBarVisibility(false);
    atuWizardWin.loadFile(path.join(appRoot, 'renderer', 'atu-wizard-popout.html'), { query: themeQuery() });
    // Closing the window ends a run: a carrier nobody is watching is not a thing to leave keyed.
    atuWizardWin.on('closed', () => { atuWizardWin = null; windows.set('tunerMemories', atuWizardWin); onClosed(); });
    atuWizardWin.webContents.on('did-finish-load', () => {
      if (!atuWizardWin || atuWizardWin.isDestroyed()) return;
      atuWizardWin.webContents.send('atu-wizard-popout-theme', themeQuery());
      if (lastRunState()) atuWizardWin.webContents.send('atu-wizard-state', lastRunState());
    });
    atuWizardWin.webContents.on('before-input-event', (_e, input) => {
      if (input.key === 'F12' && input.type === 'keyDown') atuWizardWin.webContents.toggleDevTools();
    });
  };
  ipcMain.on('atu-wizard-popout-open', () => open());
  ipcMain.on('atu-wizard-popout-minimize', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) w.minimize(); });
  ipcMain.on('atu-wizard-popout-maximize', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) { if (w.isMaximized()) w.unmaximize(); else w.maximize(); } });
  ipcMain.on('atu-wizard-popout-close', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) w.close(); });
  ipcMain.handle('atu-wizard-run-get', (_e, file) => { const rig = getActiveRig(); return rig ? atuWizardReadRun(rig.id, file) : null; });
  ipcMain.handle('atu-wizard-export-csv', async (_e, file) => {
    const rig = getActiveRig();
    const run = rig && file ? atuWizardReadRun(rig.id, file) : (lastRunState() ? { points: lastRunState().points } : null);
    if (!run) return { ok: false, reason: 'No run to export.' };
    const pick = await dialog.showSaveDialog(atuWizardWin || windows.get('main'), {
      title: 'Save the tuner memory results',
      defaultPath: `tuner-memories-${((rig && rig.name) || 'rig').replace(/[^\w.-]/g, '_')}-${new Date().toISOString().slice(0, 10)}.csv`,
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    });
    if (pick.canceled || !pick.filePath) return { ok: false, reason: 'cancelled' };
    try { fs.writeFileSync(pick.filePath, AtuWizard.csvFor(run)); return { ok: true, path: pick.filePath }; }
    catch (err) { return { ok: false, reason: err.message }; }
  });
  return open;
}

return { register, atuWizardRunsDir, atuWizardListRuns, atuWizardTrend };
};
