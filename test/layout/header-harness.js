'use strict';
// Renders the main window's header (renderer/index.html up to </header>, with
// renderer/styles.css and its imports) at stated widths and reports where each
// control sits. Run by test/header-wrap-layout-test.js; prints HEADER_JSON:.
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const rd = (f) => fs.readFileSync(path.join(ROOT, 'renderer', f), 'utf8');
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.on('window-all-closed', () => {});

const WIDTHS = [2240, 1920, 1440, 1080, 900, 760, 600];

function page(theme) {
  const html = rd('index.html');
  const head = html.slice(0, html.indexOf('</header>') + 9).replace(/<script[\s\S]*?<\/script>/g, '');
  const css = rd('styles.css').replace(/@import url\("([^"]+)"\);/g, (m, f) => rd(f));
  return head.replace(/<meta http-equiv[^>]*>/, '').replace(/<link[^>]*>/g, '')
    .replace('<html lang="en">', `<html lang="en" data-theme="${theme}">`)
    .replace('</head>', '<style>' + css + '</style></head>') + '</body></html>';
}

// The chips an operator with a connected radio sees, plus fixed text.
const MEASURE = `(() => {
  for (const id of ['qsos-today', 'cw-keyer-status', 'rig-panel-btn', 'parks-stats-toggle', 'remote-ptt-btn']) { const e = document.getElementById(id); if (e) e.classList.remove('hidden'); }
  document.getElementById('qsos-today-n').textContent = '47';
  document.getElementById('header-k').textContent = '5';
  document.getElementById('header-a').textContent = '123';
  document.getElementById('utc-clock').textContent = '14:02:33z';
  document.getElementById('cat-status').textContent = 'IC-7300';
  document.getElementById('spot-count').textContent = '66 spots';
  document.querySelectorAll('.multi-dropdown-menu, .spots-dropdown-panel, .rig-popover, .cw-popover, .qsos-today-panel').forEach((e) => { e.style.display = 'none'; });
  const box = (sel) => { const e = document.querySelector(sel); if (!e) return null; const b = e.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; };
  const controls = [];
  document.querySelectorAll('header button, header .status, header #spot-count, header .utc-clock, header input').forEach((e) => {
    const b = e.getBoundingClientRect();
    if (!b.width || e.offsetParent === null || getComputedStyle(e).display === 'none') return;
    controls.push({ id: e.id || e.textContent.trim().slice(0, 16), left: b.left, right: b.right, top: b.top });
  });
  const statusBar = box('.status-bar');
  document.getElementById('cw-keyer-status').classList.add('hidden');
  document.getElementById('cat-status').textContent = 'RMT';
  document.getElementById('remote-shack-status').textContent = 'Remote station with a long computer name · ICOM IC-7300 · CLOUD · 55 ms';
  for (const id of ['remote-shack-status', 'remote-audio-ctl']) document.getElementById(id).classList.remove('hidden');
  const remote = ['remote-shack-status', 'remote-ptt-btn', 'remote-audio-ctl', 'rig-panel-btn', 'parks-stats-toggle', 'spot-count'].map(id => box('#' + id));
  return {
    width: document.documentElement.clientWidth,
    controls,
    band: box('#band-filter'), logbook: box('#logbook-btn'), views: box('.view-toggle'),
    statusBar, remote, clock: box('#utc-clock'),
    conditions: box('#header-conditions'), today: box('#qsos-today'),
  };
})()`;

app.whenReady().then(async () => {
  try {
    const out = {};
    for (const theme of ['dark', 'light']) {
      const url = 'data:text/html;charset=utf-8;base64,' + Buffer.from(page(theme), 'utf8').toString('base64');
      for (const width of WIDTHS) {
        const w = new BrowserWindow({ show: false, width: 400, height: 300, webPreferences: { offscreen: true, sandbox: false } });
        try {
          await w.loadURL(url);
          w.webContents.enableDeviceEmulation({ screenPosition: 'desktop', screenSize: { width, height: 400 }, viewPosition: { x: 0, y: 0 }, viewSize: { width, height: 400 }, deviceScaleFactor: 1, scale: 1 });
          for (let i = 0; i < 150; i++) {
            if (await w.webContents.executeJavaScript('window.innerWidth') === width) break;
            await new Promise((r) => setTimeout(r, 20));
          }
          await w.webContents.executeJavaScript('document.fonts ? document.fonts.ready.then(() => true) : true');
          out[`${theme}-${width}`] = await w.webContents.executeJavaScript(MEASURE);
        } finally { w.destroy(); }
      }
    }
    process.stdout.write('HEADER_JSON:' + JSON.stringify(out) + '\n');
  } catch (e) {
    process.stdout.write('HEADER_ERROR:' + (e && e.stack || e) + '\n');
  }
  app.exit(0);
});
