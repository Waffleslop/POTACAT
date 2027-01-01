// The POTA park lists: loading, keeping and searching them. A logged park's name and state are looked up in main.js.
const ParksDb = require('../lib/pota-parks-db');
const { callsignToProgram, fetchParksForProgram, loadParksCache, saveParksCache, isCacheStale, searchParks: searchParksDb, buildParksMap } = ParksDb;

module.exports = function startParkLists({
  app, ipcMain, dialog, windows, getSettings, sendCatLog, parkInfoFor, onHomeParks,
}) {
let win = null;
windows.watch('main', (w) => { win = w; });
// --- Parks DB (activator mode) ---
let parksArray = [];
let parksMap = new Map();
let parksDbPrefix = '';
let parksDbLoading = false;
const _parksLoads = new Map();   // program -> Promise of the load in flight
const _parksOther = new Map();   // program -> { array, map }, insertion order = age
const PARKS_OTHER_MAX = 5;
const _parksNoList = new Map();  // program -> { at, ms }: its list failed to load at `at`, do not ask again for `ms`
const PARKS_NO_LIST_MS = 15 * 60 * 1000; // POTA answered: no parks for this program
const PARKS_RETRY_MS = 90 * 1000;        // a network error

// --- Parks DB loader ---
// The park lists POTACAT looks references up in. POTA serves one list per
// program, and the program is the ISO country code that starts every
// reference (FI-0003 -> FI): lib/pota-parks-db.js programOfRef. The HOME list
// (from the operator's callsign) is parksArray/parksMap, used by search,
// nearby parks and every home-park lookup. A reference from another country
// loads that country's list BESIDE it (_parksOther, the last five), so an
// activator abroad finds their park (OG3E 2026-11-01: no parks at all) and a
// hunter logging P2P with several countries never reloads the home list.
// (_parksLoads / _parksOther / PARKS_OTHER_MAX are declared beside parksDbLoading,
// so parkInfoFor can never meet them in their temporal dead zone.)

/** Fetch (or read from cache) one program's parks. [] when nothing usable. */
async function readParksProgram(prefix) {
  const userDataPath = app.getPath('userData');
  const cached = loadParksCache(userDataPath, prefix);
  // An EMPTY cache is never trusted: the old program codes (OH, DL, ...)
  // answered with zero parks, and that empty list was cached for 30 days.
  if (cached && Array.isArray(cached.parks) && cached.parks.length && !isCacheStale(cached.updatedAt)) return cached.parks;
  try {
    const parks = await fetchParksForProgram(prefix);
    if (!Array.isArray(parks) || !parks.length) throw new Error(`POTA has no parks for program ${prefix}`);
    saveParksCache(userDataPath, prefix, parks);
    sendCatLog(`[ParksDB] Loaded ${parks.length} parks for ${prefix}`);
    return parks;
  } catch (err) {
    sendCatLog(`[ParksDB] Could not load parks for ${prefix}: ${err.message}`);
    // Not asked again at once (ensureParksForRef): 15 minutes when POTA
    // answered that the program has no parks, 90 s after a network error, so a
    // blip does not hide a country's parks from the park search.
    _parksNoList.set(prefix, { at: Date.now(), ms: /^POTA has no parks/.test(String(err && err.message)) ? PARKS_NO_LIST_MS : PARKS_RETRY_MS });
    while (_parksNoList.size > 50) _parksNoList.delete(_parksNoList.keys().next().value);
    return (cached && Array.isArray(cached.parks)) ? cached.parks : [];
  }
}

/** Load a program; home = it becomes the operator's own list. */
async function loadParksDbForProgram(program, { home = true } = {}) {
  const prefix = String(program || '').toUpperCase();
  if (!prefix) return;
  if (home ? prefix === parksDbPrefix : (prefix === parksDbPrefix || _parksOther.has(prefix))) return;
  const key = (home ? 'home:' : 'other:') + prefix;
  if (_parksLoads.has(key)) return _parksLoads.get(key);
  const job = (async () => {
    if (home) parksDbLoading = true;
    try {
      const parks = await readParksProgram(prefix);
      if (!parks.length) return;
      if (home) {
        parksArray = parks;
        parksMap = buildParksMap(parksArray);
        parksDbPrefix = prefix;
        onHomeParks(parksArray, parksMap);
        _parksOther.delete(prefix);
      } else {
        _parksOther.set(prefix, { array: parks, map: buildParksMap(parks) });
        while (_parksOther.size > PARKS_OTHER_MAX) _parksOther.delete(_parksOther.keys().next().value);
      }
    } finally {
      if (home) parksDbLoading = false;
      _parksLoads.delete(key);
    }
  })();
  _parksLoads.set(key, job);
  return job;
}

async function loadParksDbForCallsign(callsign) {
  return loadParksDbForProgram(callsignToProgram(callsign));
}

/** Have the list a reference belongs to at hand. Never throws. */
async function ensureParksForRef(ref) {
  if (ParksDb.isTestRef(ref)) return;
  // K-1234 loads the US list (POTA has no program K): lib/park-ref-current.js.
  const program = ParksDb.currentProgramOfRef(ref);
  if (!program || program === parksDbPrefix) return;
  // A program whose list just failed to load is not asked for again at every
  // QSO start or keystroke (readParksProgram notes the failure and for how long).
  const failed = _parksNoList.get(program);
  if (failed && Date.now() - failed.at < failed.ms) return;
  try { await loadParksDbForProgram(program, { home: false }); } catch { /* lookup falls back to spots */ }
  if (program === parksDbPrefix || _parksOther.has(program)) _parksNoList.delete(program);
}

/** The loaded list for a reference's program (home or another), or null. */
function parksListForRef(ref) {
  const program = ParksDb.currentProgramOfRef(ref);
  if (!program || program === parksDbPrefix) return { array: parksArray, map: parksMap };
  return _parksOther.get(program) || null;
}

// The three are called by main.js at start, each where its handlers have always been registered.
function registerFileChoice() {
  ipcMain.handle('choose-pota-parks-file', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: 'Select POTA Parks Worked CSV',
      filters: [
        { name: 'CSV Files', extensions: ['csv'] },
        { name: 'All Files', extensions: ['*'] },
      ],
      properties: ['openFile'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });
}

function register() {
  // --- Activator Mode: Parks DB IPC ---
  ipcMain.handle('fetch-parks-db', async (_e, prefix) => {
    if (!prefix) return { success: false, error: 'No program prefix' };
    try {
      if (prefix === 'auto') await loadParksDbForCallsign(getSettings().myCallsign || '');
      else await loadParksDbForProgram(prefix);
      return { success: true, count: parksArray.length, prefix: parksDbPrefix };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('search-parks', async (_e, query) => {
    // Typing another country's reference ("FI-00") searches that country.
    const q = String(query || '');
    const m = /^\s*([A-Z0-9]{1,4})-/i.exec(q);
    if (m) {
      await ensureParksForRef(m[1] + '-0');
      const list = parksListForRef(m[1] + '-0');
      // An old prefix ("K-12") searches today's ("US-12").
      const program = ParksDb.currentProgram(m[1]);
      const today = program !== m[1].toUpperCase() ? q.replace(/^\s*[A-Z0-9]{1,4}-/i, program + '-') : query;
      if (list) return searchParksDb(list.array, today);
    }
    return searchParksDb(parksArray, query);
  });

  ipcMain.handle('get-park', async (_e, ref) => {
    // POTA's practice reference is a real place to test from, never in a list.
    if (ParksDb.isTestRef(ref)) return { reference: String(ref).trim().toUpperCase(), name: 'POTA test park', test: true };
    await ensureParksForRef(ref);
    // The DB, else the live spot — every log form's park lookup comes here.
    return parkInfoFor(ref);
  });
}

function registerStatus() {
  ipcMain.handle('parks-db-status', () => {
    return { prefix: parksDbPrefix, count: parksArray.length, loading: parksDbLoading };
  });
}

return { registerFileChoice, register, registerStatus, loadParksDbForCallsign, ensureParksForRef, parksListForRef };
};
