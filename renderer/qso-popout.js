// Theme applier — handles both legacy string payloads ('light'/'dark')
// and the v1.9+ {theme, variant} object form so older + newer senders
// both work. Sets data-theme and (in charcoal dark variant only) the
// data-dark-variant attribute on <html>.
function _applyPopoutTheme(payload) {
  // The shared rule (popout-theme-boot*.js) also sets data-ds (#376).
  if (window.applyPopoutTheme) return window.applyPopoutTheme(payload);
  const theme = typeof payload === 'string'
    ? payload
    : ((payload && payload.theme) || 'dark');
  const variant = (payload && typeof payload === 'object' && payload.variant) || 'navy';
  document.documentElement.setAttribute('data-theme', theme);
  if (theme === 'dark' && variant !== 'navy') {
    document.documentElement.setAttribute('data-dark-variant', variant);
  } else {
    document.documentElement.removeAttribute('data-dark-variant');
  }
}
/* POTACAT — QSO Log Pop-out Window */
'use strict';

let accentGreen = '#4ecca3'; // updated by colorblind mode

// --- Band lookup (duplicated from app.js — no Node in renderer) ---
const BAND_RANGES = [
  [1800, 2000, '160m'], [3500, 4000, '80m'], [5330, 5410, '60m'],
  [7000, 7300, '40m'], [10100, 10150, '30m'], [14000, 14350, '20m'],
  [18068, 18168, '17m'], [21000, 21450, '15m'], [24890, 24990, '12m'],
  [28000, 29700, '10m'], [50000, 54000, '6m'], [70000, 70500, '4m'], [144000, 148000, '2m'],
  [420000, 450000, '70cm'],
];
function freqKhzToBand(khz) {
  const f = parseFloat(khz);
  for (const [lo, hi, band] of BAND_RANGES) {
    if (f >= lo && f <= hi) return band;
  }
  return '';
}
function freqMhzToBandLocal(mhz) {
  return freqKhzToBand(parseFloat(mhz) * 1000);
}

// --- Grid to lat/lon (duplicated — no Node in renderer) ---
function gridToLatLonLocal(grid) {
  if (!grid || grid.length < 4) return null;
  const g = grid.toUpperCase();
  const lonField = g.charCodeAt(0) - 65;
  const latField = g.charCodeAt(1) - 65;
  const lonSquare = parseInt(g[2], 10);
  const latSquare = parseInt(g[3], 10);
  let lon = lonField * 20 + lonSquare * 2 - 180;
  let lat = latField * 10 + latSquare * 1 - 90;
  if (grid.length >= 6) {
    const lonSub = g.charCodeAt(4) - 65;
    const latSub = g.charCodeAt(5) - 65;
    lon += lonSub * (2 / 24) + (1 / 24);
    lat += latSub * (1 / 24) + (1 / 48);
  } else {
    lon += 1;
    lat += 0.5;
  }
  return { lat, lon };
}

// --- Columns ---
// The logbook was a fixed table: sixteen <th> in the HTML, a positional
// cells[] array, an EDITABLE map keyed by INDEX, and colours applied by
// nth-child. Every one of those broke the moment a column could be hidden or
// moved, so the whole thing is defined here instead and the header, the rows
// and the CSS classes all come from this one list (LZ3AW item 8: MY_SIG_INFO,
// resize, arrange, and a right-click picker like the Spots table has).
//
//   key    — stable id, used for prefs, the CSS class (.col-<key>) and dedupe
//   label  — header text
//   sort   — ADIF field to sort on (omit for a column that can't be sorted)
//   field  — ADIF field this cell EDITS in place (omit for read-only)
//   get    — cell text from a QSO record
//   w      — default width in px
//   off    — true to start hidden (the operator opts in from the picker)
/** The mode a record is: MFSK/JS8 reads JS8, MODE=FT4 reads FT4 (lib/adif-mode.js, #381). */
function qsoMode(q) { return AdifMode.recordMode(q); }
// The Mode filter (and every other Logbook filter rule) is in
// lib/logbook-filter.js, shared with the Logbook map and ECHOCAT Web (#702).

const ALL_COLUMNS = [
  { key: 'QSO_DATE', label: 'Date', sort: 'QSO_DATE', field: 'QSO_DATE', w: 82,
    get: (q) => (q.QSO_DATE ? q.QSO_DATE.replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3') : '') },
  { key: 'TIME_ON', label: 'Time', sort: 'TIME_ON', field: 'TIME_ON', w: 52,
    get: (q) => (q.TIME_ON ? q.TIME_ON.slice(0, 2) + ':' + q.TIME_ON.slice(2, 4) : '') },
  { key: 'CALL', label: 'Callsign', sort: 'CALL', field: 'CALL', w: 92, get: (q) => q.CALL || '' },
  { key: 'FREQ', label: 'Freq', sort: 'FREQ', field: 'FREQ', w: 72, get: (q) => q.FREQ || '' },
  { key: 'MODE', label: 'Mode', sort: 'MODE', field: 'MODE', w: 56, get: (q) => qsoMode(q) },
  { key: 'APP_POTACAT_LOG_SOURCE', label: 'Source', sort: 'APP_POTACAT_LOG_SOURCE', w: 85, off: true,
    get: (q) => q.APP_POTACAT_LOG_SOURCE || '' },
  { key: 'BAND', label: 'Band', sort: 'BAND', w: 52, get: (q) => q.BAND || '' },
  { key: 'TX_PWR', label: 'Pwr', sort: 'TX_PWR', field: 'TX_PWR', w: 46, get: (q) => q.TX_PWR || '' },
  // ADIF MY_RIG: the radio this contact was logged on (#633). Off by default:
  // only an operator who switches radios needs it.
  { key: 'MY_RIG', label: 'Rig', sort: 'MY_RIG', field: 'MY_RIG', w: 100, off: true, get: (q) => q.MY_RIG || '' },
  { key: 'RST_SENT', label: 'RST S', field: 'RST_SENT', w: 48, get: (q) => q.RST_SENT || '' },
  { key: 'RST_RCVD', label: 'RST R', field: 'RST_RCVD', w: 48, get: (q) => q.RST_RCVD || '' },
  // POTA_REF alone: a log imported from QLog before the import filled SIG_INFO (KC9FOZ).
  { key: 'SIG_INFO', label: 'Park', sort: 'SIG_INFO', field: 'SIG_INFO', w: 86, get: (q) => q.SIG_INFO || q.POTA_REF || '' },
  // THEIR park is SIG_INFO; MY park — the reference being activated — is
  // MY_SIG_INFO (MY_POTA_REF on older logs). An activator's own log has
  // SIG_INFO empty on every ordinary QSO, so without this column their own
  // activations are invisible in their logbook.
  { key: 'MY_SIG_INFO', label: 'My Park', sort: 'MY_SIG_INFO', field: 'MY_SIG_INFO', w: 86, off: true,
    get: (q) => q.MY_SIG_INFO || q.MY_POTA_REF || '' },
  // My refs for the other programs (LZ3AW item 7: MY_SOTA_REF). The writer
  // fills MY_<PROGRAM>_REF from MY_SIG on every activation record, and a
  // cross-program activation writes the second program's ref only there, so
  // a summit activator could not see or fix it. Editable like My Park.
  { key: 'MY_SOTA_REF', label: 'My Summit', sort: 'MY_SOTA_REF', field: 'MY_SOTA_REF', w: 90, off: true,
    get: (q) => q.MY_SOTA_REF || (q.MY_SIG === 'SOTA' ? q.MY_SIG_INFO || '' : '') },
  { key: 'MY_WWFF_REF', label: 'My WWFF', sort: 'MY_WWFF_REF', field: 'MY_WWFF_REF', w: 86, off: true,
    get: (q) => q.MY_WWFF_REF || (q.MY_SIG === 'WWFF' ? q.MY_SIG_INFO || '' : '') },
  { key: 'MY_LLOTA_REF', label: 'My LLOTA', sort: 'MY_LLOTA_REF', field: 'MY_LLOTA_REF', w: 86, off: true,
    get: (q) => q.MY_LLOTA_REF || (q.MY_SIG === 'LLOTA' ? q.MY_SIG_INFO || '' : '') },
  { key: 'GRIDSQUARE', label: 'Grid', sort: 'GRIDSQUARE', field: 'GRIDSQUARE', w: 62, get: (q) => q.GRIDSQUARE || '' },
  { key: 'STATE', label: 'State', sort: 'STATE', field: 'STATE', w: 52, get: (q) => q.STATE || '' },
  { key: 'COUNTRY', label: 'Country', sort: 'COUNTRY', field: 'COUNTRY', w: 110, get: (q) => q.COUNTRY || '' },
  // CQ / ITU zones (LZ3AW item 30): the record's own CQZ/ITUZ, else main's
  // cty.dat value (`_cqz`/`_ituz`, display only). Editing writes the real field.
  { key: 'CQZ', label: 'CQ', sort: 'CQZ', field: 'CQZ', w: 36, off: true, get: (q) => q.CQZ || q._cqz || '',
    title: 'CQ zone — the QSO\'s own, or from cty.dat when the record has none' },
  { key: 'ITUZ', label: 'ITU', sort: 'ITUZ', field: 'ITUZ', w: 36, off: true, get: (q) => q.ITUZ || q._ituz || '',
    title: 'ITU zone — the QSO\'s own, or from cty.dat when the record has none' },
  { key: 'QSL', label: 'QSL', sort: 'LOTW_QSL_SENT', w: 56, get: (q) => qslMarks(q),
    title: 'QSL status: L = uploaded to LoTW, L✓ = LoTW confirmed, P = paper QSL received. Double-click to toggle paper QSL.' },
  { key: 'COMMENT', label: 'Notes', field: 'COMMENT', w: 150, get: (q) => q.COMMENT || '' },
];

const COL_PREFS_KEY = 'potacat-log-cols-v1';
let colPrefs = { order: [], hidden: [], shown: [], widths: {} };
try {
  const saved = JSON.parse(localStorage.getItem(COL_PREFS_KEY) || 'null');
  if (saved && typeof saved === 'object') {
    colPrefs = {
      order: Array.isArray(saved.order) ? saved.order : [],
      hidden: Array.isArray(saved.hidden) ? saved.hidden : [],
      shown: Array.isArray(saved.shown) ? saved.shown : [],
      widths: (saved.widths && typeof saved.widths === 'object') ? saved.widths : {},
    };
  }
} catch { /* corrupt prefs are not worth a broken logbook */ }

function saveColPrefs() {
  try { localStorage.setItem(COL_PREFS_KEY, JSON.stringify(colPrefs)); } catch { /* private mode */ }
}

/** Columns in the operator's order. Unknown saved keys are dropped and columns
 *  a later release ADDS are appended, so prefs never freeze the column set. */
function orderedColumns() {
  const byKey = new Map(ALL_COLUMNS.map((c) => [c.key, c]));
  const out = [];
  for (const key of colPrefs.order) {
    const c = byKey.get(key);
    if (c && !out.includes(c)) out.push(c);
  }
  for (const c of ALL_COLUMNS) if (!out.includes(c)) out.push(c);
  return out;
}

/** Hidden = explicitly hidden, or off-by-default and never opted into. Two
 *  lists rather than one so a column added by a later release keeps its own
 *  default instead of inheriting a decision the operator never made. */
function isColHidden(c) {
  if (colPrefs.hidden.includes(c.key)) return true;
  if (c.off) return !colPrefs.shown.includes(c.key);
  return false;
}

function visibleColumns() {
  return orderedColumns().filter((c) => !isColHidden(c));
}

function colWidth(c) {
  const w = Number(colPrefs.widths[c.key]);
  return Number.isFinite(w) && w >= 24 ? w : c.w;
}

// QSL column marks: L = uploaded to LoTW (Phase 1.5 stamps it after each
// successful upload), L + check = LoTW confirmed (Phase 3 download), P =
// paper card received (manual dblclick toggle).
function qslMarks(q) {
  const marks = [];
  if (String(q.LOTW_QSL_RCVD || '').toUpperCase() === 'Y') marks.push('L✓');
  else if (String(q.LOTW_QSL_SENT || '').toUpperCase() === 'Y') marks.push('L');
  if (String(q.QSL_RCVD || '').toUpperCase() === 'Y') marks.push('P');
  return marks.join(' ');
}

// --- State ---
let allQsos = [];
let filtered = [];
let sortCol = 'QSO_DATE';
let sortAsc = false;
let searchText = '';
let toastTimer = null;
let callsignInfo = {}; // { CALL: { lat, lon, continent, name } }
let homeGrid = '';

// --- Filter state ---
let filterBand = '';
let filterMode = '';
let filterRegion = '';
let filterFrom = '';
let filterTo = '';

// --- Selection state ---
let selectedIdxs = new Set(); // QSO idx values currently selected
let lastClickedIdx = null;    // for shift-click range select

// --- Map state ---
let map = null;
let mapMarkers = [];
let homeMarker = null;
let mapVisible = false;
let hoverArcs = []; // Leaflet polyline layers for hover arcs
let parkLocationCache = {}; // { 'K-1234': { lat, lon } }

// --- Elements ---
const tbody = document.getElementById('qso-tbody');
const table = document.getElementById('qso-table');
const emptyMsg = document.getElementById('qso-empty');
const countEl = document.getElementById('qso-count');
const searchInput = document.getElementById('qso-search');
const filterBandEl = document.getElementById('qso-filter-band');
const filterModeEl = document.getElementById('qso-filter-mode');
const filterRegionEl = document.getElementById('qso-filter-region');
const filterFromEl = document.getElementById('qso-filter-from');
const filterToEl = document.getElementById('qso-filter-to');
const mapToggleBtn = document.getElementById('qso-map-toggle');
const mapContainer = document.getElementById('qso-map-container');
const mapSplitter = document.getElementById('qso-map-splitter');

// --- Toast ---
/** Main refused because the log changed under this window (#988): reload it. */
async function reloadIfRefused(result) {
  if (!result || !result.reason) return;
  allQsos = await window.api.getAllQsos();
  clearSelection();
  render();
}
/** A refusal already says "Nothing was changed: ..."; other failures get the prefix. */
function refusalText(prefix, result) {
  if (result && result.reason && result.error) return result.error;
  return prefix + ': ' + ((result && result.error) || 'unknown error');
}

// ms: how long it stays; a long Send result gets longer to read (#155).
function toast(msg, ms) {
  const el = document.getElementById('qso-toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms || 3000);
}

// --- Stats ---
function updateStats(list) {
  document.getElementById('qso-stat-total').textContent = `${list.length} QSOs`;
  document.getElementById('qso-stat-calls').textContent =
    `${new Set(list.map(q => (q.CALL || '').toUpperCase())).size} calls`;

  const bandCounts = {};
  for (const q of list) if (q.BAND) bandCounts[q.BAND] = (bandCounts[q.BAND] || 0) + 1;
  const topBands = Object.entries(bandCounts).sort((a, b) => b[1] - a[1]).slice(0, 5);
  document.getElementById('qso-stat-bands').textContent =
    topBands.map(([b, c]) => `${b}: ${c}`).join(', ') || '-';

  const modeCounts = {};
  for (const q of list) { const m = qsoMode(q); if (m) modeCounts[m] = (modeCounts[m] || 0) + 1; }
  const topModes = Object.entries(modeCounts).sort((a, b) => b[1] - a[1]).slice(0, 4);
  document.getElementById('qso-stat-modes').textContent =
    topModes.map(([m, c]) => `${m}: ${c}`).join(', ') || '-';
}

// --- Check if any filter is active ---
function currentFilter() {
  return { query: searchText, band: filterBand, mode: filterMode, region: filterRegion, from: filterFrom, to: filterTo };
}
function hasActiveFilters() {
  return LogbookFilter.isActive(currentFilter());
}
function continentOf(call) {
  const info = callsignInfo[call];
  return info ? info.continent : '';
}

function updateResendLabel() {
  const btn = document.getElementById('qso-send');
  btn.textContent = selectedIdxs.size > 0 ? `Send ${selectedIdxs.size} selected` : 'Send';
}

function clearSelection() {
  selectedIdxs.clear();
  lastClickedIdx = null;
  _virt.invalidate();
  updateResendLabel();
}

// --- Render ---
function render() {
  // One filter for the list and the map (lib/logbook-filter.js, #702).
  filtered = LogbookFilter.filterQsos(allQsos, currentFilter(), { continentOf });

  // Sort
  const dir = sortAsc ? 1 : -1;
  filtered.sort((a, b) => {
    let va = (a[sortCol] || ''), vb = (b[sortCol] || '');
    if (sortCol === 'MODE') { va = qsoMode(a); vb = qsoMode(b); }
    if (sortCol === 'FREQ') return (parseFloat(va) - parseFloat(vb)) * dir;
    if (sortCol === 'CQZ' || sortCol === 'ITUZ') {
      // Numeric, and the derived cty.dat zone counts when the record has none.
      const d = sortCol === 'CQZ' ? '_cqz' : '_ituz';
      return ((parseInt(a[sortCol] || a[d], 10) || 0) - (parseInt(b[sortCol] || b[d], 10) || 0)) * dir;
    }
    if (sortCol === 'QSO_DATE') {
      const ka = (a.QSO_DATE || '') + (a.TIME_ON || '');
      const kb = (b.QSO_DATE || '') + (b.TIME_ON || '');
      return ka.localeCompare(kb) * dir;
    }
    return va.localeCompare(vb) * dir;
  });

  // Count
  countEl.textContent = hasActiveFilters()
    ? `${filtered.length} / ${allQsos.length} QSOs`
    : `${allQsos.length} QSOs`;

  updateStats(filtered);

  if (allQsos.length === 0) {
    table.classList.add('hidden');
    emptyMsg.classList.remove('hidden');
    mapFollower.filterChanged();
    return;
  }
  table.classList.remove('hidden');
  emptyMsg.classList.add('hidden');

  // Sort indicators
  table.querySelectorAll('th').forEach(th => {
    th.classList.remove('sort-asc', 'sort-desc');
    if (th.dataset.sort === sortCol) {
      th.classList.add(sortAsc ? 'sort-asc' : 'sort-desc');
    }
  });

  // Virtual scrolling — only render visible rows
  _virt.filtered = filtered;
  _virt.lastStart = -1; // invalidate cache so renderVisible() always re-renders on data change
  _virt.renderVisible();

  // Prune selection to only include QSOs still in filtered view
  for (const idx of selectedIdxs) {
    if (!filtered.some(q => q.idx === idx)) selectedIdxs.delete(idx);
  }
  updateResendLabel();

  mapFollower.filterChanged();
}

// --- Virtual scroll engine ---
const _virt = {
  ROW_HEIGHT: 26, // px — matches CSS padding + line-height
  BUFFER: 20,     // extra rows above/below viewport
  filtered: [],
  scrollEl: document.getElementById('qso-body'),
  topSpacer: null,
  botSpacer: null,
  lastStart: -1,
  lastEnd: -1,

  init() {
    // Create spacer elements
    this.topSpacer = document.createElement('tr');
    this.topSpacer.style.cssText = 'height:0;border:none;padding:0;';
    this.botSpacer = document.createElement('tr');
    this.botSpacer.style.cssText = 'height:0;border:none;padding:0;';
    this.scrollEl.addEventListener('scroll', () => this.renderVisible());
  },

  renderVisible() {
    const total = this.filtered.length;
    if (total === 0) { tbody.innerHTML = ''; return; }

    const scrollTop = this.scrollEl.scrollTop;
    const viewH = this.scrollEl.clientHeight;
    const start = Math.max(0, Math.floor(scrollTop / this.ROW_HEIGHT) - this.BUFFER);
    const end = Math.min(total, Math.ceil((scrollTop + viewH) / this.ROW_HEIGHT) + this.BUFFER);

    // Skip re-render if range unchanged
    if (start === this.lastStart && end === this.lastEnd) return;
    this.lastStart = start;
    this.lastEnd = end;

    const frag = document.createDocumentFragment();

    // Top spacer
    this.topSpacer.style.height = (start * this.ROW_HEIGHT) + 'px';
    frag.appendChild(this.topSpacer);

    // Visible rows
    for (let i = start; i < end; i++) {
      frag.appendChild(this.buildRow(this.filtered[i]));
    }

    // Bottom spacer
    this.botSpacer.style.height = ((total - end) * this.ROW_HEIGHT) + 'px';
    frag.appendChild(this.botSpacer);

    tbody.innerHTML = '';
    tbody.appendChild(frag);
  },

  buildRow(q) {
    const tr = document.createElement('tr');
    tr.dataset.idx = q.idx;
    if (selectedIdxs.has(q.idx)) tr.classList.add('selected');

    for (const c of visibleColumns()) {
      const td = document.createElement('td');
      const text = c.get(q);
      if (c.key === 'CALL') fillCallCell(td, text);
      else td.textContent = text;
      td.className = 'col-' + c.key;   // colour follows the column, not its position
      td.style.width = colWidth(c) + 'px';
      if (c.field) {
        td.dataset.field = c.field;
        td.classList.add('editable');
      }
      if (c.key === 'QSL') {
        td.classList.add('qsl-cell');
        td.title = (text ? text + ' — ' : '') + 'double-click to toggle paper QSL';
      }
      tr.appendChild(td);
    }

    const tdDel = document.createElement('td');
    // Contact details for this QSO's station (lib/contact-card.js).
    const info = document.createElement('button');
    info.className = 'log-details-btn';
    info.textContent = 'Details';
    info.title = 'Contact details for ' + (q.CALL || 'this station');
    tdDel.appendChild(info);
    const btn = document.createElement('button');
    btn.className = 'log-delete-btn';
    btn.textContent = '\u00D7';
    btn.title = 'Delete QSO';
    tdDel.appendChild(btn);
    tr.appendChild(tdDel);

    return tr;
  },

  // Force re-render (e.g. after selection change)
  invalidate() { this.lastStart = -1; this.lastEnd = -1; this.renderVisible(); },
};
_virt.init();

// --- Header: sort, resize, drag-to-arrange, right-click picker ---
const headRow = document.getElementById('qso-head-row');

function renderHead() {
  headRow.innerHTML = '';
  for (const c of visibleColumns()) {
    const th = document.createElement('th');
    th.textContent = c.label;
    th.dataset.key = c.key;
    th.className = 'col-' + c.key;
    th.style.width = colWidth(c) + 'px';
    if (c.title) th.title = c.title;
    if (c.sort) {
      th.dataset.sort = c.sort;
      if (sortCol === c.sort) th.classList.add(sortAsc ? 'sort-asc' : 'sort-desc');
      th.addEventListener('click', (e) => {
        if (e.target.classList.contains('col-resize')) return; // dragging the edge
        if (sortCol === c.sort) sortAsc = !sortAsc;
        else { sortCol = c.sort; sortAsc = c.sort !== 'QSO_DATE'; }
        render();
      });
    }

    // Drag to arrange. Header only — rows are virtualised and keep their own
    // click/dblclick editing behaviour.
    th.draggable = true;
    th.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', c.key);
      e.dataTransfer.effectAllowed = 'move';
      th.classList.add('col-dragging');
    });
    th.addEventListener('dragend', () => th.classList.remove('col-dragging'));
    th.addEventListener('dragover', (e) => { e.preventDefault(); th.classList.add('col-drop'); });
    th.addEventListener('dragleave', () => th.classList.remove('col-drop'));
    th.addEventListener('drop', (e) => {
      e.preventDefault();
      th.classList.remove('col-drop');
      const from = e.dataTransfer.getData('text/plain');
      if (!from || from === c.key) return;
      const order = orderedColumns().map((x) => x.key);
      order.splice(order.indexOf(from), 1);
      order.splice(order.indexOf(c.key), 0, from);
      colPrefs.order = order;
      saveColPrefs();
      renderHead();
      _virt.invalidate();
    });

    // Resize grip on the trailing edge.
    const grip = document.createElement('span');
    grip.className = 'col-resize';
    grip.addEventListener('click', (e) => e.stopPropagation());
    grip.addEventListener('dragstart', (e) => { e.preventDefault(); e.stopPropagation(); });
    grip.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startW = colWidth(c);
      // While the table is stretched to the window, a saved pixel shows wider
      // than a pixel: scale the drag so the grip stays under the mouse.
      const stretch = Math.max(1, table.offsetWidth / totalColumnsWidth());
      const onMove = (ev) => {
        const w = Math.max(28, Math.round(startW + (ev.clientX - startX) / stretch));
        colPrefs.widths[c.key] = w;
        th.style.width = w + 'px';
        syncTableWidth();
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        saveColPrefs();
        _virt.invalidate();   // cells carry their own width
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
    th.appendChild(grip);
    headRow.appendChild(th);
  }
  // Trailing delete-button column — not arrangeable, not hideable.
  const thDel = document.createElement('th');
  thDel.className = 'col-actions';
  // Wide enough for Details and "Sure?" — at 34 px the confirmation was
  // clipped to a sliver (GitHub #94).
  thDel.style.width = ACTIONS_COL_PX + 'px';
  headRow.appendChild(thDel);
  syncTableWidth();
}

/** table-layout is fixed, so the table needs a width of its own — otherwise
 *  the last column absorbs the slack and a resize looks like it did nothing.
 *  It is never narrower than the window: a fixed table wider than its columns
 *  shares the extra among them in proportion, so a maximized Logbook fills
 *  with content instead of black space (Casey 2026-11-02). Saved widths stay
 *  as they are; a narrow window still scrolls sideways. */
const ACTIONS_COL_PX = 128;
function totalColumnsWidth() {
  return visibleColumns().reduce((n, c) => n + colWidth(c), 0) + ACTIONS_COL_PX;
}
function syncTableWidth() {
  const body = document.querySelector('.qso-body');
  table.style.width = Math.max(totalColumnsWidth(), body ? body.clientWidth : 0) + 'px';
}
new ResizeObserver(syncTableWidth).observe(document.querySelector('.qso-body'));

// Right-click the header for the column picker — the same gesture the Spots
// table uses, so there is one thing to learn.
const colMenu = document.getElementById('qso-col-menu');
function closeColMenu() { colMenu.classList.add('hidden'); }
document.addEventListener('click', (e) => { if (!colMenu.contains(e.target)) closeColMenu(); });
headRow.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  colMenu.innerHTML = '';
  for (const c of orderedColumns()) {
    const row = document.createElement('label');
    row.className = 'qso-col-menu-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !isColHidden(c);
    cb.addEventListener('change', () => {
      colPrefs.hidden = colPrefs.hidden.filter((k) => k !== c.key);
      colPrefs.shown = colPrefs.shown.filter((k) => k !== c.key);
      if (cb.checked) { if (c.off) colPrefs.shown.push(c.key); }
      else if (!c.off) colPrefs.hidden.push(c.key);
      saveColPrefs();
      renderHead();
      _virt.invalidate();
    });
    row.appendChild(cb);
    row.appendChild(document.createTextNode(' ' + c.label));
    colMenu.appendChild(row);
  }
  const reset = document.createElement('button');
  reset.className = 'qso-col-menu-reset';
  reset.textContent = 'Reset columns';
  reset.addEventListener('click', () => {
    colPrefs = { order: [], hidden: [], shown: [], widths: {} };
    saveColPrefs();
    closeColMenu();
    renderHead();
    _virt.invalidate();
  });
  colMenu.appendChild(reset);
  colMenu.style.left = Math.min(e.clientX, window.innerWidth - 190) + 'px';
  colMenu.style.top = e.clientY + 'px';
  colMenu.classList.remove('hidden');
});

renderHead();

// --- Search ---
searchInput.addEventListener('input', () => {
  searchText = searchInput.value.trim();
  render();
});

// External search trigger — used by the ragchew log pop-out's
// "View all in Logbook →" link. Sets the search box and re-renders.
if (window.api && window.api.onSetSearch) {
  window.api.onSetSearch((q) => {
    searchInput.value = q || '';
    searchText = (q || '').trim();
    render();
    searchInput.focus();
  });
}

// "Open today in the Logbook" (#1239): show one date range, the other filters cleared.
if (window.api && window.api.onSetDates) {
  window.api.onSetDates((r) => {
    searchInput.value = ''; searchText = '';
    filterBandEl.value = ''; filterBand = '';
    filterModeEl.value = ''; filterMode = '';
    filterRegionEl.value = ''; filterRegion = '';
    filterFromEl.value = (r && r.from) || ''; filterFrom = filterFromEl.value;
    filterToEl.value = (r && r.to) || ''; filterTo = filterToEl.value;
    render();
  });
}

// --- Filter bar events ---
filterBandEl.addEventListener('change', () => { filterBand = filterBandEl.value; render(); });
filterModeEl.addEventListener('change', () => { filterMode = filterModeEl.value; render(); });
filterRegionEl.addEventListener('change', () => { filterRegion = filterRegionEl.value; render(); });
filterFromEl.addEventListener('change', () => { filterFrom = filterFromEl.value; render(); });
filterToEl.addEventListener('change', () => { filterTo = filterToEl.value; render(); });

// --- Clear filters ---
document.getElementById('qso-filter-clear').addEventListener('click', () => {
  searchInput.value = '';
  searchText = '';
  filterBandEl.value = '';
  filterBand = '';
  filterModeEl.value = '';
  filterMode = '';
  filterRegionEl.value = '';
  filterRegion = '';
  filterFromEl.value = '';
  filterFrom = '';
  filterToEl.value = '';
  filterTo = '';
  render();
});

// --- Map toggle ---
mapToggleBtn.addEventListener('click', () => {
  mapVisible = !mapVisible;
  document.body.classList.toggle('map-visible', mapVisible);
  mapToggleBtn.classList.toggle('active', mapVisible);

  if (mapVisible) {
    if (!map) initMap();
    const saved = parseInt(localStorage.getItem('pota-cat-qso-map-height'), 10);
    mapContainer.style.height = (saved || 250) + 'px';
    setTimeout(() => { map.invalidateSize(); updateMap(); }, 50);
  } else {
    mapContainer.style.height = '';
  }
});

// --- Splitter drag ---
(function setupSplitter() {
  let startY = 0, startH = 0;

  mapSplitter.addEventListener('mousedown', (e) => {
    e.preventDefault();
    startY = e.clientY;
    startH = mapContainer.offsetHeight;
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });

  function onMove(e) {
    const delta = startY - e.clientY; // dragging up = bigger map
    const newH = Math.max(80, Math.min(window.innerHeight - 200, startH + delta));
    mapContainer.style.height = newH + 'px';
    if (map) map.invalidateSize();
  }

  function onUp() {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    localStorage.setItem('pota-cat-qso-map-height', mapContainer.offsetHeight);
  }
})();

// --- Great circle arc (duplicated — no Node in renderer) ---
function greatCircleArc(lat1, lon1, lat2, lon2, numPoints) {
  const toRad = Math.PI / 180;
  const toDeg = 180 / Math.PI;
  const p1 = lat1 * toRad, l1 = lon1 * toRad;
  const p2 = lat2 * toRad, l2 = lon2 * toRad;
  const d = 2 * Math.asin(Math.sqrt(
    Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((l2 - l1) / 2) ** 2
  ));
  if (d < 1e-10) return [[lat1, lon1]];
  const pts = [];
  for (let i = 0; i <= numPoints; i++) {
    const f = i / numPoints;
    const A = Math.sin((1 - f) * d) / Math.sin(d);
    const B = Math.sin(f * d) / Math.sin(d);
    const x = A * Math.cos(p1) * Math.cos(l1) + B * Math.cos(p2) * Math.cos(l2);
    const y = A * Math.cos(p1) * Math.sin(l1) + B * Math.cos(p2) * Math.sin(l2);
    const z = A * Math.sin(p1) + B * Math.sin(p2);
    pts.push([Math.atan2(z, Math.sqrt(x * x + y * y)) * toDeg, Math.atan2(y, x) * toDeg]);
  }
  return pts;
}

function drawArc(fromLat, fromLon, toLat, toLon, color) {
  const arcPoints = greatCircleArc(fromLat, fromLon, toLat, toLon, 50);
  // Split at antimeridian discontinuities
  const segments = [[arcPoints[0]]];
  for (let i = 1; i < arcPoints.length; i++) {
    if (Math.abs(arcPoints[i][1] - arcPoints[i - 1][1]) > 180) {
      segments.push([]);
    }
    segments[segments.length - 1].push(arcPoints[i]);
  }
  const layers = [];
  for (const seg of segments) {
    if (seg.length < 2) continue;
    for (const offset of [-360, 0, 360]) {
      const offsetPts = seg.map(([lat, lon]) => [lat, lon + offset]);
      layers.push(
        L.polyline(offsetPts, {
          color, weight: 1.5, opacity: 0.5, dashArray: '6,4', interactive: false,
        }).addTo(map)
      );
    }
  }
  return layers;
}

function clearHoverArcs() {
  for (const l of hoverArcs) map.removeLayer(l);
  hoverArcs = [];
}

// Determine "from" location for a QSO: park coords if activating, else home QTH
function getQsoOrigin(q) {
  const parkRef = (q.MY_SIG_INFO || '').toUpperCase();
  if (parkRef && parkLocationCache[parkRef]) {
    return parkLocationCache[parkRef];
  }
  // Fall back to home QTH
  if (homeGrid) return gridToLatLonLocal(homeGrid);
  return null;
}

// Show arcs on hover — from origin(s) to the hovered station's location.
// qsos are that station's filtered contacts, so the arcs follow the filter too.
function showArcsForStation(qsos, toLat, toLon) {
  clearHoverArcs();
  // Collect unique origins
  const origins = new Map(); // key -> {lat,lon}
  for (const q of qsos) {
    const origin = getQsoOrigin(q);
    if (!origin) continue;
    const key = `${origin.lat.toFixed(4)},${origin.lon.toFixed(4)}`;
    if (!origins.has(key)) origins.set(key, origin);
  }
  for (const origin of origins.values()) {
    const arcs = drawArc(origin.lat, origin.lon, toLat, toLon, '#4fc3f7');
    hoverArcs.push(...arcs);
  }
}

// --- Map initialization ---
function initMap() {
  // Canvas, not one SVG node per dot: a big log stays quick to pan and filter.
  map = L.map('qso-map', { zoomControl: true, attributionControl: false, preferCanvas: true }).setView([20, 0], 2);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    className: 'dark-tiles',
    maxZoom: 18,
  }).addTo(map);

  // Home marker
  if (homeGrid) {
    const pos = gridToLatLonLocal(homeGrid);
    if (pos) {
      homeMarker = L.circleMarker([pos.lat, pos.lon], {
        radius: 6, fillColor: '#e94560', color: '#e94560', fillOpacity: 0.9, weight: 2,
      }).addTo(map).bindPopup(`Home: ${homeGrid}`);
    }
  }
}

// --- Map marker update ---
// The map plots exactly the rows the list shows: the filtered rows, grouped
// per station by lib/logbook-filter.js. It re-plots from those rows in memory
// (never re-reading the log), debounced while the operator types (#702).
function locateQso(q) {
  if (q.GRIDSQUARE) {
    const pos = gridToLatLonLocal(q.GRIDSQUARE);
    if (pos) return pos;
  }
  const info = callsignInfo[(q.CALL || '').toUpperCase()];
  return info && info.lat != null ? { lat: info.lat, lon: info.lon } : null;
}

const mapFollower = LogbookFilter.mapFollower({
  rows: () => filtered,
  locate: locateQso,
  draw: drawMap,
  visible: () => !!(map && mapVisible),
});

function updateMap() {
  if (!map || !mapVisible) return;
  mapFollower.refreshNow();
}

function drawMap(summary) {
  // Clear old markers and arcs
  clearHoverArcs();
  for (const m of mapMarkers) map.removeLayer(m);
  mapMarkers = [];

  for (const st of summary.stations) {
    const { call, lat, lon, qsos } = st;

    // Build popup content
    const lines = qsos.slice(0, 8).map(q => {
      const d = q.QSO_DATE ? q.QSO_DATE.replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3') : '';
      const parts = [d, q.FREQ ? (FreqDots.mhzMhz(q.FREQ) || q.FREQ + ' MHz') : '', qsoMode(q), q.SIG_INFO || ''].filter(Boolean);
      return parts.join(' &middot; ');
    });
    if (qsos.length > 8) lines.push(`... +${qsos.length - 8} more`);
    const popup = `<b>${call}</b> (${qsos.length} QSO${qsos.length > 1 ? 's' : ''})<br>${lines.join('<br>')}`;

    // World wrapping offsets
    for (const offset of [-360, 0, 360]) {
      const marker = L.circleMarker([lat, lon + offset], {
        radius: 5, fillColor: accentGreen, color: accentGreen, fillOpacity: 0.8, weight: 1,
      }).bindPopup(popup);
      marker.on('mouseover', () => showArcsForStation(qsos, lat, lon));
      marker.on('mouseout', () => clearHoverArcs());
      marker.addTo(map);
      mapMarkers.push(marker);
    }
  }

  // What the map shows, and the cap when a very large log reaches it.
  const note = document.getElementById('qso-map-note');
  if (note) {
    note.textContent = LogbookFilter.mapNote(summary);
    note.classList.toggle('capped', !!summary.capped);
  }
}

// --- Paper QSL toggle (dblclick on the QSL cell) ---
tbody.addEventListener('dblclick', async (e) => {
  const td = e.target.closest('td.qsl-cell');
  if (!td) return;
  const tr = td.closest('tr');
  const idx = parseInt(tr.dataset.idx, 10);
  const qso = allQsos.find(q => q.idx === idx);
  if (!qso) return;
  const nowReceived = String(qso.QSL_RCVD || '').toUpperCase() !== 'Y';
  const fields = { QSL_RCVD: nowReceived ? 'Y' : '' };
  // QSLRDATE rides along like LOTW_QSLSDATE does — blanked when untoggled.
  fields.QSLRDATE = nowReceived ? new Date().toISOString().slice(0, 10).replace(/-/g, '') : '';
  // The identity rides along: main edits only this QSO (lib/qso-identity.js, #988).
  const result = await window.api.updateQso({ idx, fields, identity: QsoIdentity.of(qso) });
  if (result.success) {
    Object.assign(qso, fields);
    render();
    toast(nowReceived ? `Paper QSL received from ${qso.CALL}` : `Paper QSL cleared for ${qso.CALL}`);
  } else {
    await reloadIfRefused(result);
    toast(refusalText('Update failed', result));
  }
});

// --- Callsign: opens its QRZ.com page (Casey 2026-12-02) ---
// The call in each row is a link to https://www.qrz.com/db/<base call>
// (lib/qrz-link.js), opened in the browser through main's open-external
// allowlist. Its click is its own: it does not select the row. A double-click
// still edits the call, so the page opens only once no second click came.
const QRZ_OPEN_DELAY_MS = 450;
let qrzOpenTimer = null;
function fillCallCell(td, call) {
  td.textContent = '';
  const url = QrzLink.qrzUrl(call);
  if (!url) { td.textContent = call; return; }
  const link = document.createElement('span');
  link.className = 'log-call-link';
  link.setAttribute('role', 'link');
  link.textContent = call;
  link.title = 'Open ' + call + ' on QRZ.com. Double-click to edit the call.';
  link.addEventListener('click', (e) => {
    e.stopPropagation(); // the row's selection, Details and Delete do not see this click
    clearTimeout(qrzOpenTimer);
    qrzOpenTimer = null;
    if (e.detail > 1) return; // the second click of a double-click: editing, not QRZ
    qrzOpenTimer = setTimeout(() => { qrzOpenTimer = null; window.api.openExternal(url); }, QRZ_OPEN_DELAY_MS);
  });
  td.appendChild(link);
}

// --- Inline edit (dblclick) ---
tbody.addEventListener('dblclick', (e) => {
  const td = e.target.closest('td.editable');
  if (!td || td.querySelector('input')) return;
  const tr = td.closest('tr');
  const idx = parseInt(tr.dataset.idx, 10);
  const field = td.dataset.field;
  const original = td.textContent;

  const input = document.createElement('input');
  if (field === 'QSO_DATE') {
    input.type = 'date';
    input.value = original; // already YYYY-MM-DD display format
  } else if (field === 'TIME_ON') {
    input.type = 'time';
    input.value = original; // already HH:MM display format
  } else {
    input.type = 'text';
    input.value = original;
  }
  td.textContent = '';
  td.appendChild(input);
  input.focus();
  if (input.type === 'text') input.select();

  function cancel() { if (field === 'CALL') fillCallCell(td, original); else td.textContent = original; }

  async function save() {
    let newVal = input.value.trim();
    if (newVal === original) { cancel(); return; }

    // Convert display formats back to storage formats
    if (field === 'QSO_DATE') newVal = newVal.replace(/-/g, ''); // YYYY-MM-DD -> YYYYMMDD
    if (field === 'TIME_ON') newVal = newVal.replace(/:/g, '') + '00'; // HH:MM -> HHMM00

    // AG5B: pasting "US-1595, US-4567, US-4581, US-4582" into the SIG_INFO
    // cell is a request to split a 1-park QSO into the N-fer it actually
    // was. POTA needs separate records to credit each park. Offer the
    // split; on No, save the comma list as-is (legacy behavior).
    if (field === 'SIG_INFO' && newVal.includes(',')) {
      const refs = newVal.split(',').map(r => r.trim().toUpperCase()).filter(Boolean);
      if (refs.length >= 2) {
        const ok = confirm(
          `Split this QSO into ${refs.length} POTA records?\n\n` +
          refs.map(r => `  • ${r}`).join('\n') +
          '\n\nOK = create ' + (refs.length - 1) + ' additional QSO row' +
          (refs.length - 1 === 1 ? '' : 's') + '.\nCancel = save as a single row.'
        );
        if (ok) {
          const result = await window.api.expandQsoMultipark({ idx, refs });
          if (result.success) {
            allQsos = await window.api.getAllQsos();
            render();
            toast(`Split into ${refs.length} QSOs`);
          } else {
            cancel();
            toast('Split failed: ' + (result.error || 'unknown error'));
          }
          return;
        }
        // User chose "save as single row" — fall through and write the
        // raw comma string. Uppercase the input for consistency.
        newVal = refs.join(',');
      }
    }

    const fields = { [field]: newVal };
    if (field === 'FREQ') fields.BAND = freqMhzToBandLocal(newVal);

    const qso = allQsos.find(q => q.idx === idx);
    if (!qso) { cancel(); return; }
    // The identity rides along: main edits only this QSO (lib/qso-identity.js, #988).
    const result = await window.api.updateQso({ idx, fields, identity: QsoIdentity.of(qso) });
    if (result.success) {
      // Main's fields: a My Park edit also writes MY_SIG (#509); a Park edit
      // writes SIG and POTA_REF (or its program's REF), which POTA.app reads.
      Object.assign(qso, result.fields || fields);
      render();
      toast(`Updated ${qso.CALL}`);
    } else {
      cancel();
      await reloadIfRefused(result);
      toast(refusalText('Update failed', result));
    }
  }

  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); save(); }
    if (ev.key === 'Escape') { ev.preventDefault(); cancel(); }
  });
  input.addEventListener('blur', save);
});

// --- Row selection (click / ctrl+click / shift+click) ---
tbody.addEventListener('click', (e) => {
  // Skip clicks on the row buttons, editable inputs, or inline-edit cells being edited
  if (e.target.closest('.log-delete-btn') || e.target.closest('.log-details-btn') || e.target.closest('input')) return;
  const tr = e.target.closest('tr');
  if (!tr || tr.dataset.idx == null) return;
  const idx = parseInt(tr.dataset.idx, 10);

  if (e.ctrlKey || e.metaKey) {
    // Toggle single row
    if (selectedIdxs.has(idx)) { selectedIdxs.delete(idx); tr.classList.remove('selected'); }
    else { selectedIdxs.add(idx); tr.classList.add('selected'); }
    lastClickedIdx = idx;
  } else if (e.shiftKey && lastClickedIdx != null) {
    // Range select from lastClickedIdx to this row
    const idxList = filtered.map(q => q.idx);
    const from = idxList.indexOf(lastClickedIdx);
    const to = idxList.indexOf(idx);
    if (from !== -1 && to !== -1) {
      const lo = Math.min(from, to), hi = Math.max(from, to);
      selectedIdxs.clear();
      for (let i = lo; i <= hi; i++) selectedIdxs.add(idxList[i]);
      tbody.querySelectorAll('tr').forEach(r => {
        const rIdx = parseInt(r.dataset.idx, 10);
        r.classList.toggle('selected', selectedIdxs.has(rIdx));
      });
    }
  } else {
    // Single select (clear others)
    selectedIdxs.clear();
    selectedIdxs.add(idx);
    tbody.querySelectorAll('tr.selected').forEach(r => r.classList.remove('selected'));
    tr.classList.add('selected');
    lastClickedIdx = idx;
  }
  updateResendLabel();
});

// --- Contact details (Details button) ---
// Opens the Contact details window for this row's station. The QSO is named by
// its identity, so a stale row number can never show another contact (#988).
tbody.addEventListener('click', (e) => {
  const btn = e.target.closest('.log-details-btn');
  if (!btn) return;
  const tr = btn.closest('tr');
  const idx = parseInt(tr.dataset.idx, 10);
  const qso = allQsos.find((q) => q.idx === idx);
  if (!qso || !qso.CALL || !window.api.openContactCard) return;
  window.api.openContactCard({ call: qso.CALL, idx, identity: QsoIdentity.of(qso) });
});

// --- Delete (two-click) ---
tbody.addEventListener('click', async (e) => {
  const btn = e.target.closest('.log-delete-btn');
  if (!btn) return;

  if (btn.classList.contains('confirming')) {
    const tr = btn.closest('tr');
    const idx = parseInt(tr.dataset.idx, 10);
    const qso = allQsos.find(q => q.idx === idx);
    if (!qso) return;
    const call = qso.CALL || '?';

    // The identity rides along: main deletes only this QSO (lib/qso-identity.js, #988).
    const result = await window.api.deleteQso(idx, QsoIdentity.of(qso));
    if (result.success) {
      // Reload: every later record moved up one in the file, and idx must
      // stay the file position (#988: renumbering in display order made the
      // next delete or edit hit another QSO).
      allQsos = await window.api.getAllQsos();
      clearSelection();
      render();
      toast(`Deleted QSO with ${call}`);
    } else {
      await reloadIfRefused(result);
      toast(refusalText('Delete failed', result));
    }
  } else {
    btn.classList.add('confirming');
    btn.textContent = 'Sure?';
    setTimeout(() => {
      btn.classList.remove('confirming');
      btn.textContent = '\u00D7';
    }, 3000);
  }
});

// --- New QSO form ---
const newQsoBtn = document.getElementById('qso-new');
const newQsoForm = document.getElementById('qso-new-form');
const newQsoCall = document.getElementById('qso-new-call');
const newQsoFreq = document.getElementById('qso-new-freq');
const newQsoMode = document.getElementById('qso-new-mode');
const newQsoRstS = document.getElementById('qso-new-rst-s');
const newQsoRstR = document.getElementById('qso-new-rst-r');
const newQsoDate = document.getElementById('qso-new-date');
const newQsoTime = document.getElementById('qso-new-time');
const newQsoComment = document.getElementById('qso-new-comment');
const newQsoGrid = document.getElementById('qso-new-grid');
const newQsoGridHint = document.getElementById('qso-new-grid-hint');
// RST by mode, the rule main uses for an empty one (lib/log-fields.js
// defaultRst): 59 phone, 599 CW, -00 digital. A box follows the mode while it
// still holds the value the form put there (dataset.auto); a report the
// operator typed stays.
function followModeRst(el) {
  const mode = newQsoMode.value;
  const next = LogFields.rstOnModeChange(el.value, el.dataset.auto || '', mode);
  if (next === LogFields.defaultRst(mode)) el.dataset.auto = next;
  el.value = next;
}
function resetNewQsoRst() {
  for (const el of [newQsoRstS, newQsoRstR]) {
    el.value = LogFields.defaultRst(newQsoMode.value);
    el.dataset.auto = el.value;
  }
}
resetNewQsoRst();
if (newQsoMode) newQsoMode.addEventListener('change', () => {
  followModeRst(newQsoRstS);
  followModeRst(newQsoRstR);
});

// Grid: typed (wins over QRZ's), or the one the station said on FT8/FT4 in
// the last 30 minutes (lib/heard-grids.js), else blank and QRZ fills it.
// dataset.source: 'typed' | 'heard' | ''.
function showNewQsoGridHint(text) {
  newQsoGridHint.textContent = text || '';
  newQsoGridHint.classList.toggle('hidden', !text);
}
function resetNewQsoGrid() {
  newQsoGrid.value = '';
  newQsoGrid.dataset.source = '';
  showNewQsoGridHint('');
}
newQsoGrid.addEventListener('input', () => {
  newQsoGrid.dataset.source = newQsoGrid.value.trim() ? 'typed' : '';
  showNewQsoGridHint('');
});
newQsoGrid.addEventListener('blur', () => {
  const g = LogFields.gridField(newQsoGrid.value);
  if (!g.ok) showNewQsoGridHint('Not a grid: 4 or 6 characters, like FN42 or FN42AB');
  else if (g.grid) newQsoGrid.value = g.grid;
});
let _heardGridSeq = 0;
let _heardGridTimer = null;
async function fillHeardGrid() {
  if (newQsoGrid.dataset.source === 'typed' || !window.api.getHeardGrid) return;
  const call = newQsoCall.value.trim().toUpperCase();
  const seq = ++_heardGridSeq;
  // One station only: a comma list has no one grid to show.
  const grid = call && !call.includes(',') ? await window.api.getHeardGrid(call).catch(() => '') : '';
  if (seq !== _heardGridSeq || newQsoGrid.dataset.source === 'typed') return;
  if (grid) {
    newQsoGrid.value = grid;
    newQsoGrid.dataset.source = 'heard';
    showNewQsoGridHint('Heard on the air');
  } else if (newQsoGrid.dataset.source === 'heard') {
    resetNewQsoGrid();
  }
}
newQsoCall.addEventListener('input', () => {
  clearTimeout(_heardGridTimer);
  _heardGridTimer = setTimeout(fillHeardGrid, 300);
});
// Pre-fill UTC now; an operator entering a past QSO overwrites it.
function stampNewQsoNow() {
  const iso = new Date().toISOString();
  if (newQsoDate) newQsoDate.value = iso.slice(0, 10);
  if (newQsoTime) newQsoTime.value = iso.slice(11, 16);
}
const newQsoTypeChips = document.getElementById('qso-new-type-chips');
const newQsoRef = document.getElementById('qso-new-ref');
const newQsoRespotLabel = document.getElementById('qso-new-respot-label');
const newQsoRespot = document.getElementById('qso-new-respot');
const newQsoRespotHint = document.getElementById('qso-new-respot-hint');

// Per-type ref placeholder + which programs have a respot endpoint.
// Respot is hidden for SOTA/Tiles/DX (no public spot-submit API today —
// SOTAwatch requires a registered spotter account, Tiles back-end is
// activator-only, DX cluster respots go through a different flow).
const NEW_QSO_TYPE_META = {
  dx:    { placeholder: '',                   canRespot: false, respotHint: '' },
  pota:  { placeholder: 'e.g. US-1234',       canRespot: true,  respotHint: '' },
  sota:  { placeholder: 'e.g. W6/CT-001',     canRespot: false, respotHint: 'SOTA respot needs a registered spotter — submit on sotawatch.org' },
  wwff:  { placeholder: 'e.g. KFF-1234',      canRespot: true,  respotHint: '' },
  llota: { placeholder: 'e.g. US-0001',       canRespot: true,  respotHint: '' },
  tiles: { placeholder: 'Maidenhead grid',    canRespot: false, respotHint: 'Tiles spot-submit API not yet available' },
};
let newQsoSelectedType = 'dx';

function updateNewQsoTypeUI() {
  const meta = NEW_QSO_TYPE_META[newQsoSelectedType] || NEW_QSO_TYPE_META.dx;
  // Ref input shown for any non-DX type
  if (newQsoSelectedType === 'dx') {
    newQsoRef.classList.add('hidden');
    newQsoRef.value = '';
  } else {
    newQsoRef.classList.remove('hidden');
    newQsoRef.placeholder = meta.placeholder;
  }
  // Respot UI visibility — only meaningful for programs we can actually
  // submit spots to. Default-checked stays sticky across type switches
  // so toggling DX→POTA→DX→POTA doesn't keep resetting it.
  if (meta.canRespot) {
    newQsoRespotLabel.classList.remove('hidden');
    newQsoRespotHint.classList.add('hidden');
  } else if (newQsoSelectedType !== 'dx') {
    newQsoRespotLabel.classList.add('hidden');
    if (meta.respotHint) {
      newQsoRespotHint.textContent = meta.respotHint;
      newQsoRespotHint.classList.remove('hidden');
    } else {
      newQsoRespotHint.classList.add('hidden');
    }
  } else {
    newQsoRespotLabel.classList.add('hidden');
    newQsoRespotHint.classList.add('hidden');
  }
  // Update chip active state
  for (const chip of newQsoTypeChips.querySelectorAll('.qnt-chip')) {
    chip.classList.toggle('active', chip.dataset.type === newQsoSelectedType);
  }
}

newQsoTypeChips.addEventListener('click', (e) => {
  const chip = e.target.closest('.qnt-chip');
  if (!chip) return;
  newQsoSelectedType = chip.dataset.type;
  updateNewQsoTypeUI();
  // Move focus into the ref input when a program type is picked so the
  // operator can keep typing without grabbing the mouse.
  if (newQsoSelectedType !== 'dx') newQsoRef.focus();
});

// Live rig frequency in kHz. Pushed by main on every cat-frequency
// update (sendCatFrequency in main.js). Used to auto-fill the Freq
// field on "+ New QSO" — N4DWJ 2026-06-09 ("cruising frequencies
// looking for DX contacts, one less field to type per QSO").
let _currentRigFreqKhz = null;
if (window.api.onCatFrequency) {
  window.api.onCatFrequency((hz) => {
    if (typeof hz === 'number' && hz > 0) {
      _currentRigFreqKhz = hz / 1000; // to the hertz; the box shows 100 Hz (#794)
    }
  });
}

newQsoBtn.addEventListener('click', () => {
  newQsoForm.classList.toggle('hidden');
  if (!newQsoForm.classList.contains('hidden')) {
    updateNewQsoTypeUI();
    stampNewQsoNow();
    // Auto-fill freq with the rig's current frequency unless the user
    // already typed something (manual edit wins). Only fires when we
    // actually have a frequency cached — opening the form before the
    // rig connects leaves the field empty to type into.
    if (_currentRigFreqKhz && !newQsoFreq.value.trim()) {
      LogFreqField.fill(newQsoFreq, _currentRigFreqKhz);
    }
    followModeRst(newQsoRstS);
    followModeRst(newQsoRstR);
    newQsoCall.focus();
  }
});

document.getElementById('qso-new-cancel').addEventListener('click', () => {
  newQsoForm.classList.add('hidden');
});

document.getElementById('qso-new-save').addEventListener('click', async () => {
  const call = newQsoCall.value.trim().toUpperCase();
  if (!call) { newQsoCall.focus(); return; }
  // The form's UTC date/time — pre-filled with now on open, edited for a
  // past QSO. Empty (an old form) still means now.
  const nowIso = new Date().toISOString();
  const qsoDate = ((newQsoDate && newQsoDate.value) || nowIso.slice(0, 10)).replace(/-/g, '');
  const timeOn = ((newQsoTime && newQsoTime.value) || nowIso.slice(11, 16)).replace(/:/g, '');
  const freqKhz = LogFreqField.value(newQsoFreq);
  const mode = newQsoMode.value;
  const ref = newQsoRef.value.trim().toUpperCase();
  const type = newQsoSelectedType;
  const respotChecked = newQsoRespot && newQsoRespot.checked;
  // A grid that is not one is never saved: say so and wait for a fix.
  const grid = LogFields.gridField(newQsoGrid.value);
  if (!grid.ok) {
    showNewQsoGridHint('Not a grid: 4 or 6 characters, like FN42 or FN42AB');
    newQsoGrid.focus();
    return;
  }

  const qsoData = {
    callsign: call,
    frequency: freqKhz,
    mode,
    qsoDate,
    timeOn,
    rstSent: newQsoRstS.value.trim(),
    rstRcvd: newQsoRstR.value.trim(),
    comment: newQsoComment.value.trim(),
  };
  // Their grid, typed or heard on the air: where they are, so it wins over
  // QRZ's home grid and, at a park, over the park's (lib/qso-expand.js gridHeard).
  if (grid.grid) {
    qsoData.gridsquare = grid.grid;
    qsoData.gridHeard = true;
  }
  // Map the type chip + ref to the ADIF SIG/SIG_INFO + the per-program
  // respot fields saveQsoRecord() understands. POTA uses the canonical
  // sig/sigInfo path (sig:'POTA' + qsoData.respot triggers postPotaRespot).
  // WWFF/LLOTA/Tiles are tracked as their own SIG and have separate
  // <type>Respot / <type>Reference fields — see main.js:saveQsoRecord.
  if (ref) {
    if (type === 'pota') {
      qsoData.sig = 'POTA';
      qsoData.sigInfo = ref;
      qsoData.respot = !!respotChecked;
    } else if (type === 'sota') {
      qsoData.sig = 'SOTA';
      qsoData.sigInfo = ref;
    } else if (type === 'wwff') {
      qsoData.sig = 'WWFF';
      qsoData.sigInfo = ref;
      qsoData.wwffReference = ref;
      qsoData.wwffRespot = !!respotChecked;
    } else if (type === 'llota') {
      qsoData.sig = 'LLOTA';
      qsoData.sigInfo = ref;
      qsoData.llotaReference = ref;
      qsoData.llotaRespot = !!respotChecked;
    } else if (type === 'tiles') {
      qsoData.sig = 'TILES';
      qsoData.sigInfo = ref; // grid square is the activation reference
    }
  }
  // Get station callsign from settings
  const s = await window.api.getSettings();
  if (s.myCallsign) qsoData.stationCallsign = s.myCallsign.toUpperCase();
  if (s.grid) qsoData.myGridsquare = s.grid;

  // logContact, like every log form: a comma list of callsigns or refs
  // becomes one record each, with each call's QRZ data and a park contact's
  // park location. activation:false — a QSO typed in here is often a past
  // one, never today's activation by assumption.
  qsoData.activation = false;
  const result = await window.api.logContact(qsoData);
  if (!result || !result.success) {
    toast(`Not saved: ${(result && result.error) || 'unknown error'}`);
    return;
  }

  // Clear form and refresh
  newQsoCall.value = '';
  newQsoFreq.value = '';
  resetNewQsoRst();
  resetNewQsoGrid();
  newQsoRef.value = '';
  newQsoComment.value = '';
  stampNewQsoNow();
  newQsoSelectedType = 'dx';
  updateNewQsoTypeUI();
  newQsoForm.classList.add('hidden');

  // Reload QSOs
  allQsos = await window.api.getAllQsos();
  allQsos.forEach((q, i) => { q.idx = i; });
  render();
  // Surface respot errors via the toast so the user knows the QSO was
  // saved but the spot didn't post (rate limit, network, etc.).
  if (result && (result.respotError || result.wwffRespotError || result.llotaRespotError)) {
    const which = result.respotError ? 'POTA' : result.wwffRespotError ? 'WWFF' : 'LLOTA';
    showToast(`QSO logged — ${which} respot failed: ${result.respotError || result.wwffRespotError || result.llotaRespotError}`);
  } else {
    showToast('QSO logged: ' + call);
  }
});

// Enter key in callsign field submits
newQsoCall.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') document.getElementById('qso-new-save').click();
});

// --- Import ADIF ---
document.getElementById('qso-import').addEventListener('click', async () => {
  try {
    const result = await window.api.importAdif();
    if (!result) return; // cancelled
    if (result.success) {
      allQsos = await window.api.getAllQsos();
      await resolveAllCallsigns();
      await resolveAllParkLocations();
      render();
      toast(`Imported ${result.imported} QSOs (${result.unique} calls)` +
        (result.skipped ? `, skipped ${result.skipped} already in the log` : ''));
    } else {
      toast('Import failed: ' + (result.error || 'unknown error'));
    }
  } catch (err) {
    toast('Import failed: ' + err.message);
  }
});

// --- Find Duplicates ---
// Groups come from main (the same-contact rule import and cloud sync use).
// Each group keeps one record — the operator can pick which — or can be left
// alone entirely. Nothing is deleted until the Delete button is pressed, and
// main refuses if the log changed since the scan.
const dupeOverlay = document.getElementById('dupe-overlay');
const dupeList = document.getElementById('dupe-list');
const dupeIntro = document.getElementById('dupe-intro');
const dupeDeleteBtn = document.getElementById('dupe-delete');
let dupeGroups = [];

function dupeCell(text, cls) {
  const el = document.createElement('span');
  if (cls) el.className = cls;
  el.textContent = text || '';
  return el;
}

function dupeRemovals() {
  const remove = [];
  for (const g of dupeGroups) {
    if (!g.include) continue;
    for (const m of g.members) if (m.idx !== g.keep) remove.push({ idx: m.idx, fp: m.fp });
  }
  return remove;
}

function renderDupeGroups() {
  dupeList.textContent = '';
  dupeGroups.forEach((g, gi) => {
    const box = document.createElement('div');
    box.className = 'dupe-group' + (g.include ? '' : ' skipped');

    const head = document.createElement('label');
    head.className = 'dupe-group-head';
    const include = document.createElement('input');
    include.type = 'checkbox';
    include.checked = g.include;
    include.addEventListener('change', () => { g.include = include.checked; renderDupeGroups(); });
    const f0 = g.members[0].fields;
    head.append(include, dupeCell(`${f0.CALL} — ${g.members.length} copies`));
    box.appendChild(head);

    for (const m of g.members) {
      const f = m.fields;
      const keep = m.idx === g.keep;
      const row = document.createElement('label');
      row.className = 'dupe-row' + (g.include && !keep ? ' remove' : '');
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = `dupe-keep-${gi}`;
      radio.checked = keep;
      radio.disabled = !g.include;
      radio.addEventListener('change', () => { g.keep = m.idx; renderDupeGroups(); });
      const date = f.QSO_DATE ? `${f.QSO_DATE.slice(0, 4)}-${f.QSO_DATE.slice(4, 6)}-${f.QSO_DATE.slice(6, 8)}` : '';
      const time = f.TIME_ON ? `${f.TIME_ON.slice(0, 2)}:${f.TIME_ON.slice(2, 4)}:${(f.TIME_ON.slice(4, 6) || '00')}` : '';
      const mode = qsoMode(f);
      const refs = [f.SIG_INFO, f.MY_SIG_INFO && `my ${f.MY_SIG_INFO}`, f.COMMENT].filter(Boolean).join(' · ');
      const filled = Object.values(f).filter((v) => v != null && v !== '').length;
      row.append(
        radio,
        dupeCell(f.CALL),
        dupeCell(`${date} ${time}`),
        dupeCell(f.FREQ ? FreqDots.fromMhz(f.FREQ) : f.BAND),
        dupeCell(mode),
        dupeCell(f.BAND),
        dupeCell(refs, 'dupe-ref'),
        dupeCell(g.include ? (keep ? `keep · ${filled} fields` : `remove · ${filled} fields`) : `${filled} fields`, 'dupe-tag'),
      );
      box.appendChild(row);
    }
    dupeList.appendChild(box);
  });
  const n = dupeRemovals().length;
  dupeDeleteBtn.textContent = n ? `Delete ${n} duplicate${n === 1 ? '' : 's'}` : 'Delete';
  dupeDeleteBtn.disabled = n === 0;
}

function closeDupes() {
  dupeOverlay.classList.add('hidden');
  dupeGroups = [];
}

document.getElementById('qso-dupes').addEventListener('click', async () => {
  const result = await window.api.findDuplicateQsos();
  if (!result || !result.success) { toast('Duplicate scan failed: ' + ((result && result.error) || 'unknown error')); return; }
  if (!result.groups.length) { toast(`No duplicates in ${result.scanned} QSOs`); return; }
  dupeGroups = result.groups.map((g) => ({ ...g, include: true }));
  const copies = dupeGroups.reduce((n, g) => n + g.members.length - 1, 0);
  dupeIntro.textContent = `${dupeGroups.length} contact${dupeGroups.length === 1 ? ' is' : 's are'} logged more than once ` +
    `(same call and mode, within 5 kHz and 3 minutes). The copy with the most fields is kept by default; ` +
    `pick a different one, or untick a contact to leave it alone. ${copies} cop${copies === 1 ? 'y' : 'ies'} selected for removal.`;
  renderDupeGroups();
  dupeOverlay.classList.remove('hidden');
});

document.getElementById('dupe-close').addEventListener('click', closeDupes);
document.getElementById('dupe-cancel').addEventListener('click', closeDupes);
dupeOverlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDupes(); });

dupeDeleteBtn.addEventListener('click', async () => {
  const remove = dupeRemovals();
  if (!remove.length) return;
  dupeDeleteBtn.disabled = true;
  const result = await window.api.deleteDuplicateQsos(remove);
  if (!result || !result.success) {
    toast('Nothing deleted: ' + ((result && result.error) || 'unknown error'));
    dupeDeleteBtn.disabled = false;
    return;
  }
  closeDupes();
  allQsos = await window.api.getAllQsos();
  render();
  toast(`Deleted ${result.removed} duplicate QSO${result.removed === 1 ? '' : 's'}`);
});

// --- Export ADIF ---
// One button, one choice of what goes in the file (#698): everything shown, a
// UTC time range, or the selected rows. The rules are lib/log-export-choice.js;
// the file is written by main's one 'export-adif' handler. Read-only.
const exportOverlay = document.getElementById('export-overlay');
const exportRangeBox = document.getElementById('export-range');
const exportSelectedRow = document.getElementById('export-selected-row');
const exportNote = document.getElementById('export-note');
const exportGoBtn = document.getElementById('export-go');
const exportRangeEls = {
  fromDate: document.getElementById('export-from-date'),
  fromTime: document.getElementById('export-from-time'),
  toDate: document.getElementById('export-to-date'),
  toTime: document.getElementById('export-to-time'),
};
const exportWhatEls = Array.from(document.querySelectorAll('input[name="export-what"]'));

function exportWhat() {
  const on = exportWhatEls.find((el) => el.checked);
  return on ? on.value : 'shown';
}
function setExportWhat(what) {
  for (const el of exportWhatEls) el.checked = el.value === what;
}

/** What the ticked choice exports: { what, rows, range, error }. */
function exportPlan() {
  const what = exportWhat();
  if (what === 'selected') {
    return { what, rows: filtered.filter((q) => selectedIdxs.has(q.idx)) };
  }
  if (what === 'range') {
    const range = LogExportChoice.parseRange({
      fromDate: exportRangeEls.fromDate.value, fromTime: exportRangeEls.fromTime.value,
      toDate: exportRangeEls.toDate.value, toTime: exportRangeEls.toTime.value,
    });
    return { what, range, rows: LogExportChoice.filterByRange(filtered, range), error: range.ok ? '' : range.error };
  }
  return { what, rows: filtered };
}

function updateExportDialog() {
  const plan = exportPlan();
  exportRangeBox.classList.toggle('off', plan.what !== 'range');
  if (plan.error) exportNote.textContent = plan.error;
  else if (plan.what === 'range') exportNote.textContent = LogExportChoice.rangeNote(plan.rows.length, filtered.length, hasActiveFilters());
  else exportNote.textContent = '';
  exportGoBtn.textContent = LogExportChoice.exportLabel(plan.rows.length);
  exportGoBtn.disabled = plan.rows.length === 0;
}

function openExportDialog() {
  document.getElementById('export-shown-label').textContent = LogExportChoice.shownLabel(filtered.length, hasActiveFilters());
  const picked = selectedIdxs.size;
  exportSelectedRow.classList.toggle('hidden', picked === 0);
  document.getElementById('export-selected-label').textContent = LogExportChoice.selectedLabel(picked);
  setExportWhat(LogExportChoice.defaultWhat(picked));
  // The range starts from the dates the filter bar already holds.
  exportRangeEls.fromDate.value = filterFrom;
  exportRangeEls.toDate.value = filterTo;
  exportRangeEls.fromTime.value = '';
  exportRangeEls.toTime.value = '';
  updateExportDialog();
  exportOverlay.classList.remove('hidden');
  (exportWhatEls.find((el) => el.checked) || exportGoBtn).focus();
}
function closeExportDialog() { exportOverlay.classList.add('hidden'); }

document.getElementById('qso-export').addEventListener('click', () => {
  if (!filtered.length) { toast('No QSOs to export'); return; }
  openExportDialog();
});
for (const el of exportWhatEls) el.addEventListener('change', updateExportDialog);
// Touching a From / To control is choosing the time range.
function exportRangeTouched() {
  setExportWhat('range');
  updateExportDialog();
}
for (const el of Object.values(exportRangeEls)) {
  for (const ev of ['focus', 'input', 'change']) el.addEventListener(ev, exportRangeTouched);
}
document.getElementById('export-close').addEventListener('click', closeExportDialog);
document.getElementById('export-cancel').addEventListener('click', closeExportDialog);
exportOverlay.addEventListener('keydown', (e) => {
  // The dialog's keys stay in the dialog: Escape closes it (not the window, and
  // the selection is kept), Ctrl+A does not reach the list behind it.
  e.stopPropagation();
  if (e.key === 'Escape') { closeExportDialog(); return; }
  if (e.key === 'Enter' && !e.target.closest('button')) { e.preventDefault(); exportGoBtn.click(); }
});

exportGoBtn.addEventListener('click', async () => {
  const plan = exportPlan();
  const rows = plan.rows;
  if (plan.error || !rows.length) return;
  closeExportDialog();
  try {
    const result = await window.api.exportAdif(rows, { fileName: LogExportChoice.fileName({ what: plan.what, range: plan.range, count: rows.length }) });
    if (!result) return;
    if (result.success) {
      const name = result.filePath.split(/[/\\]/).pop();
      toast(`Exported ${result.count} QSO${result.count === 1 ? '' : 's'} to ${name}`);
    } else {
      toast('Export failed: ' + (result.error || 'unknown error'));
    }
  } catch (err) {
    toast('Export failed: ' + err.message);
  }
});

// --- Send menu (#155): the Send button and a row's right-click ---
// Resend to your logger, LoTW (unsent only), LoTW confirmations, Club Log,
// QRZ Logbook, Wavelog. It acts on the selected rows, or the rows shown
// when none are selected. Main decides what is set up (lib/logbook-send.js);
// a service that is not is shown greyed with where to set it up.
const sendMenu = document.getElementById('qso-send-menu');
let sendBusy = false;
function closeSendMenu() { sendMenu.classList.add('hidden'); }
document.addEventListener('click', (e) => {
  if (!sendMenu.contains(e.target) && e.target.id !== 'qso-send') closeSendMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !sendMenu.classList.contains('hidden')) { e.stopImmediatePropagation(); closeSendMenu(); }
}, true);
function sendTargets() {
  const rows = selectedIdxs.size > 0 ? filtered.filter((q) => selectedIdxs.has(q.idx)) : filtered;
  const n = rows.length;
  const what = selectedIdxs.size > 0
    ? `${n} selected QSO${n === 1 ? '' : 's'}`
    : hasActiveFilters() ? `${n} QSO${n === 1 ? '' : 's'} shown` : `all ${n} QSOs`;
  return { rows, what };
}
async function openSendMenu(x, y) {
  let items = [];
  try { items = await window.api.logbookSendMenu(); } catch { items = []; }
  const { rows, what } = sendTargets();
  sendMenu.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'qso-send-head';
  head.textContent = sendBusy ? 'Sending... please wait.' : `Send ${what}`;
  sendMenu.appendChild(head);
  for (const it of items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'qso-send-item';
    b.setAttribute('role', 'menuitem');
    b.textContent = it.label;
    // Download works on the whole log; the others need rows.
    const needsRows = it.id !== 'lotw-download';
    b.disabled = sendBusy || !it.enabled || (needsRows && !rows.length);
    if (!it.enabled && it.reason) {
      const why = document.createElement('span');
      why.className = 'qso-send-why';
      why.textContent = it.reason;
      b.appendChild(why);
    }
    b.addEventListener('click', () => { closeSendMenu(); runSend(it, rows, what); });
    sendMenu.appendChild(b);
  }
  sendMenu.classList.remove('hidden');
  const w = sendMenu.offsetWidth, h = sendMenu.offsetHeight;
  sendMenu.style.left = Math.max(4, Math.min(x, window.innerWidth - w - 4)) + 'px';
  sendMenu.style.top = Math.max(4, Math.min(y, window.innerHeight - h - 4)) + 'px';
}
async function runSend(it, rows, what) {
  if (sendBusy) return;
  const ask = {
    resend: `Resend ${what} to your logger?`,
    'lotw-upload': `Upload ${what} to LoTW? Only the ones not yet sent to LoTW are signed and uploaded.`,
    clublog: `Upload ${what} to Club Log?`,
    qrz: `Upload ${what} to QRZ Logbook?`,
    wavelog: `Upload ${what} to Wavelog?`,
  }[it.id];
  if (ask && !confirm(ask)) return;
  sendBusy = true;
  toast(it.id === 'lotw-download' ? 'Downloading confirmations from LoTW...' : 'Sending...', 120000);
  try {
    const identities = it.id === 'lotw-download' ? [] : rows.map((q) => QsoIdentity.of(q));
    const r = await window.api.logbookSend({ service: it.id, identities });
    toast((r && r.message) || (r && r.ok ? 'Done.' : 'Send failed.'), 10000);
    if (r && r.ok && it.id !== 'lotw-download') clearSelection();
  } catch (err) {
    toast('Send failed: ' + (err.message || err), 10000);
  } finally {
    sendBusy = false;
  }
}
document.getElementById('qso-send').addEventListener('click', (e) => {
  if (!sendMenu.classList.contains('hidden')) { closeSendMenu(); return; }
  const r = e.currentTarget.getBoundingClientRect();
  openSendMenu(r.left, r.bottom + 2);
});
// Right-click a row: that row (or the selection it is part of), same menu.
tbody.addEventListener('contextmenu', (e) => {
  const tr = e.target.closest('tr');
  if (!tr || tr.dataset.idx == null || e.target.closest('input')) return;
  e.preventDefault();
  const idx = parseInt(tr.dataset.idx, 10);
  if (!selectedIdxs.has(idx)) {
    selectedIdxs.clear();
    selectedIdxs.add(idx);
    tbody.querySelectorAll('tr.selected').forEach((r) => r.classList.remove('selected'));
    tr.classList.add('selected');
    lastClickedIdx = idx;
    updateResendLabel();
  }
  openSendMenu(e.clientX, e.clientY);
});

// --- Titlebar ---
(function setupTitlebar() {
  if (window.api.platform === 'darwin') {
    document.body.classList.add('platform-darwin');
  }
  document.getElementById('tb-min').addEventListener('click', () => window.api.minimize());
  document.getElementById('tb-max').addEventListener('click', () => window.api.maximize());
  document.getElementById('tb-close').addEventListener('click', () => window.api.close());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (selectedIdxs.size > 0) { clearSelection(); return; }
      window.api.close();
    }
    // Ctrl+A: select all visible rows (if not typing in search)
    if ((e.ctrlKey || e.metaKey) && e.key === 'a' && document.activeElement !== searchInput) {
      e.preventDefault();
      selectedIdxs.clear();
      for (const q of filtered) selectedIdxs.add(q.idx);
      tbody.querySelectorAll('tr').forEach(r => r.classList.add('selected'));
      updateResendLabel();
    }
  });
})();

// --- Real-time listeners ---
window.api.onQsoAdded(async (qso) => {
  allQsos = await window.api.getAllQsos();
  // Resolve new callsign if needed
  const call = (qso.CALL || '').toUpperCase();
  if (call && !callsignInfo[call]) {
    const info = await window.api.resolveCallsignLocations([call]);
    if (info[call]) callsignInfo[call] = info[call];
  }
  // Resolve park location if activating
  const parkRef = (qso.MY_SIG_INFO || '').toUpperCase();
  if (parkRef && !parkLocationCache[parkRef]) {
    try {
      const park = await window.api.getPark(parkRef);
      if (park && park.latitude && park.longitude) {
        parkLocationCache[parkRef] = { lat: parseFloat(park.latitude), lon: parseFloat(park.longitude) };
      }
    } catch (_) { /* park not found */ }
  }
  render();
  toast(`Logged ${qso.CALL || 'QSO'}`);
});

window.api.onQsoUpdated(async ({ idx, fields }) => {
  const qso = allQsos.find(q => q.idx === idx);
  if (qso) {
    Object.assign(qso, fields);
    render();
  }
});

window.api.onQsoDeleted(async () => {
  allQsos = await window.api.getAllQsos();
  render();
});

window.api.onRefresh(async () => {
  allQsos = await window.api.getAllQsos();
  await resolveAllCallsigns();
  await resolveAllParkLocations();
  render();
});

// --- Theme ---
window.api.onTheme((theme) => {
  _applyPopoutTheme(theme);
});

window.api.onColorblindMode((enabled) => {
  accentGreen = enabled ? '#4fc3f7' : '#4ecca3';
  updateMap();
});

// --- Log path ---
async function showLogPath() {
  const settings = await window.api.getSettings();
  const logPath = settings.adifLogPath || await window.api.getDefaultLogPath();
  const pathName = logPath.split(/[/\\]/).pop();
  const link = document.getElementById('qso-path-link');
  link.textContent = pathName;
  link.onclick = (e) => { e.preventDefault(); window.api.openExternal('file://' + logPath); };
  document.getElementById('qso-path-wrap').title = logPath;
}

// --- Resolve callsigns for region filter + map ---
async function resolveAllCallsigns() {
  const calls = [...new Set(allQsos.map(q => (q.CALL || '').toUpperCase()).filter(Boolean))];
  if (!calls.length) return;
  callsignInfo = await window.api.resolveCallsignLocations(calls);
}

// --- Resolve park locations for arc origins ---
async function resolveAllParkLocations() {
  const refs = [...new Set(
    allQsos.map(q => (q.MY_SIG_INFO || '').toUpperCase()).filter(Boolean)
  )];
  for (const ref of refs) {
    if (parkLocationCache[ref]) continue;
    try {
      const park = await window.api.getPark(ref);
      if (park && park.latitude && park.longitude) {
        parkLocationCache[ref] = { lat: parseFloat(park.latitude), lon: parseFloat(park.longitude) };
      }
    } catch (_) { /* park not found */ }
  }
}

// --- Initial load ---
(async function init() {
  const settings = await window.api.getSettings();
  if (settings.themeNow) _applyPopoutTheme(settings.themeNow);
  if (settings.colorblindMode) accentGreen = '#4fc3f7';
  homeGrid = settings.grid || '';

  allQsos = await window.api.getAllQsos();
  await resolveAllCallsigns();
  await resolveAllParkLocations();
  render();
  showLogPath();
})();

// ── Zoom (Ctrl+= / Ctrl+- / Ctrl+0, plus Ctrl+wheel) ───────────────────────
// Matches the main window's font scaling (Ctrl+ +/-). By default the Logbook
// inherits the main window's zoom — its "table view font size" — so the two
// stay in sync. The first time the user zooms *here*, we record an override
// under OWN_KEY and the Logbook remembers its own size across close/reopen.
// Ctrl+0 clears the override and re-syncs to the main window.
//
// localStorage is shared across the app's file:// windows, so reading the
// main window's MAIN_KEY ('pota-cat-zoom', written by renderer/app.js) gives
// us its current zoom; we never write that key from here.
(function () {
  const OWN_KEY = 'potacat-qso-popout-zoom';   // popout's remembered override
  const MAIN_KEY = 'pota-cat-zoom';            // main window's zoom (read-only)
  const ZOOM_MIN = 0.6, ZOOM_MAX = 2.0, ZOOM_STEP = 0.1;
  const clamp = (z) => Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z));

  // Main window's current zoom, or 1 if it has never been zoomed.
  function mainZoom() {
    const m = parseFloat(localStorage.getItem(MAIN_KEY));
    return isFinite(m) ? clamp(m) : 1;
  }
  // Apply + persist as an explicit popout override.
  function setZoom(z) {
    const clamped = clamp(z);
    window.api.setZoom(clamped);
    try { localStorage.setItem(OWN_KEY, clamped.toFixed(2)); } catch {}
  }

  // Restore on open: own override if set, otherwise follow the main window.
  try {
    const own = parseFloat(localStorage.getItem(OWN_KEY));
    window.api.setZoom(isFinite(own) ? clamp(own) : mainZoom());
  } catch { window.api.setZoom(mainZoom()); }

  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    if (e.key === '=' || e.key === '+') {
      e.preventDefault();
      setZoom((window.api.getZoom() || 1) + ZOOM_STEP);
    } else if (e.key === '-') {
      e.preventDefault();
      setZoom((window.api.getZoom() || 1) - ZOOM_STEP);
    } else if (e.key === '0') {
      e.preventDefault();
      // Reset = drop the override and snap back to the main window's size.
      try { localStorage.removeItem(OWN_KEY); } catch {}
      window.api.setZoom(mainZoom());
    }
  });

  // Ctrl+wheel zoom — matches every browser convention.
  document.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const dir = e.deltaY < 0 ? 1 : -1;
    setZoom((window.api.getZoom() || 1) + dir * ZOOM_STEP);
  }, { passive: false });
})();
