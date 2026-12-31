// The channel chart from and to a CHIRP CSV file. The chart itself is kept by main/directory.js.
const fs = require('fs');
const path = require('path');
const Channels = require('../lib/channels');

module.exports = function startChannelFiles({
  ipcMain, dialog, windows, getSettings, saveSettings, channelsSaved, pushDirectoryToRenderer, sendCatLog,
}) {
let win = null;
windows.watch('main', (w) => { win = w; });

// Called by main.js at start, where these handlers have always been registered.
function register() {
  ipcMain.handle('channels-import-csv', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Import a CHIRP CSV export', properties: ['openFile'], filters: [{ name: 'CHIRP CSV', extensions: ['csv'] }, { name: 'All files', extensions: ['*'] }] });
    if (!r || r.canceled || !r.filePaths || !r.filePaths[0]) return { canceled: true };
    const file = r.filePaths[0];
    let text;
    try {
      const st = fs.statSync(file);
      if (st.size > 5 * 1024 * 1024) return { error: 'That file is larger than 5 MB; a CHIRP export is a few hundred kB at most.' };
      text = fs.readFileSync(file, 'utf8');
    } catch (e) { return { error: 'Could not read the file: ' + e.message }; }
    const group = path.basename(file).replace(/\.[^.]+$/, '').slice(0, 40) || 'Imported';
    // A file read from this radio carries its memory numbers (CHIRP's
    // Location); a RepeaterBook export's Location is only its list order. The
    // operator says which (#308); the default keeps none.
    let keepMemory = false;
    if (Channels.parseChirpCsv(text, { group }).hasLocation) {
      const a = await dialog.showMessageBox(win, {
        type: 'question', buttons: ['No, only the frequencies', 'Yes, keep the memory numbers'], defaultId: 0, cancelId: 0,
        title: 'Memory numbers',
        message: 'Did this file come from programming your radio?',
        detail: 'If you saved it from your own radio in CHIRP, its Location column is the radio\'s memory numbers. POTACAT keeps them, and a click on a channel then calls up that memory on the radio, offset and tone included.\n\nA file from RepeaterBook or another list: choose No. Its numbers are only its own list order.',
      });
      keepMemory = a.response === 1;
    }
    const parsed = Channels.parseChirpCsv(text, { group, keepMemory });
    if (parsed.reason) return { error: parsed.reason };
    const saved = channelsSaved();
    const have = new Set(saved.list.map(c => `${c.khz}|${c.mode}|${c.name.toLowerCase()}`));
    let added = 0, dupes = 0;
    for (const c of parsed.channels) {
      const k = `${c.khz}|${c.mode}|${c.name.toLowerCase()}`;
      if (have.has(k)) { dupes++; continue; }
      have.add(k); saved.list.push(c); added++;
      if (saved.list.length >= Channels.LIST_MAX) break;
    }
    getSettings().channels = saved;
    saveSettings(getSettings());
    pushDirectoryToRenderer();
    sendCatLog(`[Channels] imported ${added} channel${added === 1 ? '' : 's'} from a CHIRP file${keepMemory ? ' with the radio\'s memory numbers' : ''}${dupes ? `, ${dupes} already in the chart` : ''}${parsed.skipped ? `, ${parsed.skipped} row${parsed.skipped === 1 ? '' : 's'} without a frequency skipped` : ''}`);
    return { added, dupes, skipped: parsed.skipped, group };
  });
  ipcMain.handle('channels-export-csv', async () => {
    const r = await dialog.showSaveDialog(win, { title: 'Export the channel chart as a CHIRP CSV', defaultPath: 'potacat-channels.csv', filters: [{ name: 'CSV', extensions: ['csv'] }] });
    if (!r || r.canceled || !r.filePath) return { canceled: true };
    try { fs.writeFileSync(r.filePath, Channels.toChirpCsv(channelsSaved().list), 'utf8'); }
    catch (e) { return { error: 'Could not write the file: ' + e.message }; }
    return { ok: true, count: channelsSaved().list.length };
  });
}

return { register };
};
