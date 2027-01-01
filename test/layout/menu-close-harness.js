'use strict';
// The main window's real page and stylesheet with the app's own menu and
// spot-history code, clicked with real mouse clicks. Run by
// test/menu-close-click-test.js; prints MENU_JSON: (what each click did).
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const rd = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.on('window-all-closed', () => {});

function cut(text, from, to) {
  const a = text.indexOf(from), b = text.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error('not found in app.js: ' + from);
  return text.slice(a, b + to.length);
}

function page() {
  const html = rd('renderer/index.html').replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/<meta http-equiv[^>]*>/, '').replace(/<link[^>]*>/g, '');
  const css = rd('renderer/styles.css').replace(/@import url\("([^"]+)"\);/g, (m, f) => rd('renderer/' + f));
  return html.replace('</head>', () => '<style>' + css + '</style></head>');
}

// The app's own code for the pop-up and the menus; the row and the heading
// only count what reaches them.
function code() {
  const js = rd('renderer/app.js');
  return rd('lib/menu-close-click.js') + `
    window.api = { potaSpotHistory: async () => ({ ok: true, entries: [] }) };
    const esc = (s) => String(s);
    let scanning = false; const closeActivatorSettingsPanel = () => {};
    window.hits = { tune: 0, sort: 0, map: 0, esc: 0, outside: 0 };
    ${cut(js, 'function initMultiDropdown(', '\n}\n')}
    ${cut(js, '// Close dropdowns when clicking outside', '\n});\n')}
    ${cut(js, '// --- Spot history popover', '\nfunction _fmtSpotAgo')} (iso) { return iso; }
    ${cut(js, 'async function showSpotHistoryPopover(', '\n}\n')}
    document.addEventListener('click', () => { window.hits.outside++; });
    for (const id of ['band-filter', 'mode-filter']) initMultiDropdown(document.getElementById(id), 'X', () => {});
    document.getElementById('map-pane').classList.remove('hidden');
    document.getElementById('map-pane').style.cssText = 'display:block;position:fixed;left:650px;top:200px;width:200px;height:150px;z-index:5';
    const map = document.getElementById('map');
    map.classList.add('leaflet-container'); map.style.cssText = 'width:200px;height:150px';
    map.addEventListener('click', () => { window.hits.map++; });
    const bar = document.getElementById('cw-macro-bar'); bar.classList.remove('hidden');
    bar.style.cssText = 'display:block;position:fixed;left:950px;top:200px;width:200px;height:auto;z-index:5';
    document.getElementById('cw-macro-cancel').addEventListener('click', () => { window.hits.esc++; });
    document.querySelectorAll('#spots-table thead th').forEach((th) => th.addEventListener('click', () => { window.hits.sort++; }));
    // Rows as app.js builds them: new elements on every refresh.
    window.rows = () => {
      const tb = document.querySelector('#spots-table tbody'); tb.innerHTML = '';
      for (const call of ['K1ABC', 'W1AW']) {
        const tr = document.createElement('tr'); tr.id = 'row-' + call;
        const a = document.createElement('td'); a.textContent = call + ' row'; a.id = 'cell-' + call; a.colSpan = 3;
        const b = document.createElement('td');
        const i = document.createElement('span'); i.className = 'spot-history-btn'; i.textContent = 'i'; i.id = 'icon-' + call;
        i.dataset.histSource = 'pota'; i.dataset.histCall = call; i.dataset.histRef = 'US-0001';
        i.addEventListener('click', (e) => { e.stopPropagation(); showSpotHistoryPopover(i, { source: 'pota', callsign: call, reference: 'US-0001', activationCount: null }); });
        b.appendChild(i); tr.append(a, b); tr.addEventListener('click', () => { window.hits.tune++; }); tb.appendChild(tr);
      }
      const t = document.getElementById('spots-table');
      t.style.cssText = 'position:fixed;left:20px;top:400px;width:900px;z-index:5;table-layout:auto';
    };
    window.rows(); true;`;
}

app.whenReady().then(async () => {
  try {
    const w = new BrowserWindow({ show: false, width: 1200, height: 800, useContentSize: true, enableLargerThanScreen: true, webPreferences: { offscreen: true, sandbox: false } });
    await w.loadURL('data:text/html;charset=utf-8;base64,' + Buffer.from(page(), 'utf8').toString('base64'));
    w.webContents.enableDeviceEmulation({ screenPosition: 'desktop', screenSize: { width: 1200, height: 800 }, viewPosition: { x: 0, y: 0 }, viewSize: { width: 1200, height: 800 }, deviceScaleFactor: 1, scale: 1 });
    const run = (s) => w.webContents.executeJavaScript(s);
    await run('(() => {' + code().replace("typeof self !== 'undefined' ? self : this", 'window') + '})()');
    const state = () => run(`(() => { const p = document.querySelector('.spot-history-popover'); return {
      ...window.hits, popup: p ? p.querySelector('strong').textContent : '', menus: [...document.querySelectorAll('.multi-dropdown.open')].map((m) => m.id).join() }; })()`);
    const press = async (sel) => {
      const at = await run(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); const b = e.getBoundingClientRect();
        // The first spot of it, from the left, that nothing covers.
        const y = Math.round(b.top + b.height / 2); let x = Math.round(b.left + Math.min(8, b.width / 2)), t;
        for (; x < b.right; x += 8) { t = document.elementFromPoint(x, y); if (t && (e === t || e.contains(t))) return { x, y, ok: true }; }
        return { ok: false, got: t && (t.id || t.className || t.tagName) }; })()`);
      if (!at.ok) throw new Error('covered: ' + sel + ' by ' + at.got);
      await run('window.__done = new Promise((r) => window.addEventListener("click", () => setTimeout(r, 0), { once: true, capture: true })); true');
      for (const type of ['mouseDown', 'mouseUp']) w.webContents.sendInputEvent({ type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
      await run('window.__done.then(() => true)');
    };
    const key = async (keyCode) => {
      await run('window.__done = new Promise((r) => window.addEventListener("keydown", (e) => setTimeout(() => r(e.defaultPrevented), 0), { once: true, capture: true })); true');
      w.webContents.sendInputEvent({ type: 'keyDown', keyCode });
      w.webContents.sendInputEvent({ type: 'keyUp', keyCode });
      return run('window.__done');
    };
    const BAND = '#band-filter .multi-dropdown-btn', MODE = '#mode-filter .multi-dropdown-btn';
    const HEAD = '#spots-table thead th[data-col="spotTime"]';
    const CASES = {
      'plain row': ['#cell-W1AW'],
      'plain heading': [HEAD],
      'popup, row': ['#icon-W1AW', '#cell-K1ABC'],
      'popup, row, row': ['#icon-W1AW', '#cell-K1ABC', '#cell-K1ABC'],
      'popup, heading': ['#icon-W1AW', HEAD],
      'popup, map': ['#icon-W1AW', '#map'],
      'popup, same icon': ['#icon-W1AW', '#icon-W1AW'],
      'popup, rows rebuilt, same icon': ['#icon-W1AW', 'ROWS', '#icon-W1AW'],
      'popup, other icon': ['#icon-W1AW', '#icon-K1ABC'],
      'popup, inside': ['#icon-W1AW', '.spot-history-popover'],
      'popup, CW ESC button': ['#icon-W1AW', '#cw-macro-cancel'],
      'popup, Esc': ['#icon-W1AW', 'ESC'],
      'menu, row': [BAND, '#cell-K1ABC'],
      'menu, row, row': [BAND, '#cell-K1ABC', '#cell-K1ABC'],
      'menu, heading': [BAND, HEAD],
      'menu, map': [BAND, '#map'],
      'menu, icon': [BAND, '#icon-W1AW'],
      'menu, tick two': [BAND, '#band-filter input[value="160m"]', '#band-filter input[value="80m"]'],
      'menu, other menu': [BAND, MODE],
      'menu, CW ESC button': [BAND, '#cw-macro-cancel'],
      'menu, Esc': [BAND, 'ESC'],
    };
    const out = {};
    for (const [name, steps] of Object.entries(CASES)) {
      await run(`document.querySelectorAll('.multi-dropdown.open').forEach((m) => m.classList.remove('open')); _hideSpotHistoryForTest(); window.rows(); for (const k in window.hits) window.hits[k] = 0; true`
        .replace('_hideSpotHistoryForTest()', `document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }))`));
      let escTaken = false;
      for (const s of steps) {
        if (s === 'ROWS') await run('window.rows(); true');
        else if (s === 'ESC') escTaken = await key('Escape');
        else await press(s);
      }
      out[name] = { ...(await state()), escTaken };
    }
    process.stdout.write('MENU_JSON:' + JSON.stringify(out) + '\n');
  } catch (e) {
    process.stdout.write('MENU_ERROR:' + String(e && e.stack || e).replace(/\n/g, ' | ') + '\n');
  }
  app.exit(0);
});
