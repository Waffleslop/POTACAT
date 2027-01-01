const { parseRawAdifBackup } = require('../lib/adif');

// Register handlers when Electron is ready, in the original startup order.
const path = require('path');
const { isSqliteFile, parseSqliteFile, parseAllRawQsos } = require('../lib/adif');
const { sqliteQsoToAdifFields } = require('../lib/adif-writer');

module.exports = function startLogImport({
  windows, ipcMain, BrowserWindow, dialog, importQsoRecords, loadWorkedQsos, loadWorkedParks, scanLogForEvents, rebuildContestHistory,
  workedParkCount, getQsoWindow,
}) {
let win = null;
windows.watch('main', (w) => { win = w; });

function register() {
  // --- Log Import IPC ---
  ipcMain.handle('import-adif', async (event) => {
    const parentWin = BrowserWindow.fromWebContents(event.sender) || win;
    const result = await dialog.showOpenDialog(parentWin, {
      title: 'Import Log File(s)',
      filters: [
        { name: 'Log Files', extensions: ['adi', 'adif', 'sqlite', 'db', 'gz'] },
        { name: 'All Files', extensions: ['*'] },
      ],
      properties: ['openFile', 'multiSelections'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;

    const incoming = [];
    const backups = []; // POTACAT's own log backups
    const fileNames = [];

    for (const filePath of result.filePaths) {
      try {
        if (isSqliteFile(filePath)) {
          const qsos = await parseSqliteFile(filePath);
          for (const qso of qsos) incoming.push(sqliteQsoToAdifFields(qso));
        } else if (/\.gz$/i.test(filePath)) {
          backups.push({ name: path.basename(filePath), qsos: parseRawAdifBackup(filePath) });
        } else {
          incoming.push(...parseAllRawQsos(filePath));
        }
        fileNames.push(path.basename(filePath));
      } catch (err) {
        dialog.showMessageBox(parentWin, {
          type: 'error',
          title: 'Import Failed',
          message: `Failed to parse ${path.basename(filePath)}`,
          detail: err.message,
        });
        return { success: false, error: `Failed to parse ${path.basename(filePath)}: ${err.message}` };
      }
    }

    // All files are read before anything is written: one duplicate check
    // across the whole set, one append, one journal write. The date is in a
    // backup's name: of a contact in two backups, the newer one counts.
    const backup = backups.sort((a, b) => (a.name < b.name ? 1 : -1)).flatMap((b) => b.qsos);
    const { imported: totalImported, skipped: totalSkipped, updated: totalUpdated, unique: uniqueCallCount } = importQsoRecords(incoming, { backup });

    // Reload worked callsigns from updated log and push to renderer
    loadWorkedQsos();
    // Re-harvest parks from the now-larger log so imported QSOs' park
    // refs flow into workedParks for new-park / hide-worked-parks
    // detection — without this, freshly imported logs wouldn't influence
    // the spots view until next app start. Snapshot the worked-parks
    // count before/after so the import-result dialog can lead with the
    // bridge between "import" and "filter" — KE4WLE saw v1.5.9's
    // worked-parks-from-log change land but couldn't tell from the UI
    // that running Import Log here was the action that wires it up.
    const parksBefore = workedParkCount();
    loadWorkedParks();
    const parksAfter = workedParkCount();
    const parksAdded = Math.max(0, parksAfter - parksBefore);
    // Scan imported QSOs for event matches + contest history
    scanLogForEvents();
    rebuildContestHistory();

    // Notify pop-out logbook to refresh (if open and not the caller)
    const qsoPopoutWin = getQsoWindow();
    if (qsoPopoutWin && !qsoPopoutWin.isDestroyed() &&
        BrowserWindow.fromWebContents(event.sender) !== qsoPopoutWin) {
      qsoPopoutWin.webContents.send('qso-popout-refresh');
    }

    const fileList = fileNames.join(', ');
    const detailLines = [
      `${totalImported.toLocaleString()} QSOs (${uniqueCallCount.toLocaleString()} unique callsigns) added.`,
    ];
    if (totalUpdated > 0) {
      detailLines.push(`${totalUpdated.toLocaleString()} ${totalUpdated === 1 ? 'QSO' : 'QSOs'} already in your log updated with QSL or LoTW confirmations from this file.`);
    }
    if (totalSkipped > 0) {
      detailLines.push(`${totalSkipped.toLocaleString()} skipped: already in your log${backups.length ? '' : ' (same call, mode, frequency and time)'}.`);
    }
    if (parksAdded > 0) {
      detailLines.push('');
      detailLines.push(`Worked-parks list now has ${parksAfter.toLocaleString()} references (${parksAdded.toLocaleString()} new from this import).`);
      detailLines.push('Use “Hide worked parks” in Settings → Spots or Quick Settings to filter the spots table by them.');
    } else if (parksAfter > 0) {
      detailLines.push('');
      detailLines.push(`Worked-parks list has ${parksAfter.toLocaleString()} references (no new park refs in this import).`);
    }
    dialog.showMessageBox(parentWin, {
      type: 'info',
      title: 'Import Complete',
      message: `Successfully imported ${fileList}`,
      detail: detailLines.join('\n'),
    });

    return {
      success: true,
      imported: totalImported,
      skipped: totalSkipped,
      updated: totalUpdated,
      unique: uniqueCallCount,
      parksTotal: parksAfter,
      parksAdded,
    };
  });
}

return { register };
};
