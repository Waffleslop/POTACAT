'use strict';
// The TODAY counter in the real pages (#1239, #1421): renderer/jtcat-popout.html
// and renderer/index.html with their own preloads, in hidden windows. This file
// plays main.js: it sends the count and answers the panel's totals from a
// made-up log. Run by test/jtcat-today-layout-test.js; prints TODAY_JSON:.
// No radio, no sound device (permissions denied) and no network (blocked).
// SHOTS=<folder> also saves a picture of each case.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Q = require('../../lib/qsos-today');
const { APP_THEMES } = require('../../lib/app-theme');

const ROOT = path.join(__dirname, '..', '..');
const SHOTS = process.env.SHOTS || '';
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-today-'));
app.setPath('userData', userData);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.on('window-all-closed', () => {});
process.on('unhandledRejection', () => {});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DAY = Q.utcDateKey(Date.now());
const log = (n) => Array.from({ length: n }, (_v, i) => ({ CALL: 'N0CAL' + i, QSO_DATE: DAY, TIME_ON: String(1000 + (i % 60)), MODE: 'FT8', BAND: '20m', GRIDSQUARE: 'FN20' }));
let records = [];
const opened = [];
ipcMain.handle('qsos-today-summary', () => Q.summarize(records, DAY, {}));
ipcMain.on('qso-popout-open-dates', (_e, r) => opened.push(r));
ipcMain.handle('get-settings', () => ({ showQsosToday: true }));

const MEASURE = `(() => {
  const box = (id) => { const e = document.getElementById(id); const b = e.getBoundingClientRect(); return { shown: b.width > 0, left: b.left, right: b.right, top: b.top, bottom: b.bottom }; };
  const bar = document.querySelector('.jtcat-toolbar');
  // The width the bar would take with TODAY on it and nothing squeezed: fonts
  // differ per system, so what fits at one width on Windows may not on Linux.
  const need = (() => {
    const t = document.getElementById('jp-today'), cls = t.className, css = bar.style.cssText;
    t.classList.remove('jp-no-room'); bar.classList.add('jp-measure'); bar.style.width = 'max-content';
    const n = bar.getBoundingClientRect().width;
    bar.style.cssText = css; bar.classList.remove('jp-measure'); t.className = cls;
    return n;
  })();
  return { need, inner: innerWidth, text: document.getElementById('jp-today-n').textContent, over: bar.scrollWidth - bar.clientWidth, barH: bar.offsetHeight,
    today: box('jp-today'), clock: box('jp-utc-clock'), freq: box('jp-radio-freq') };
})()`;
const PANEL = (btn, panel) => `(async () => {
  const b = document.getElementById('${btn}'), p = document.getElementById('${panel}');
  b.click();
  for (let i = 0; i < 100 && !p.querySelector('.qtp-open'); i++) await new Promise((r) => setTimeout(r, 20));
  const r = p.getBoundingClientRect();
  const top = document.elementFromPoint(r.left + r.width / 2, r.bottom - 6);
  return { shown: r.width > 0, left: r.left, right: r.right, inner: innerWidth, rows: p.querySelectorAll('.qtp-row').length,
    total: (p.querySelector('.qtp-total-n') || {}).textContent, onTop: !!top && p.contains(top), expanded: b.getAttribute('aria-expanded') };
})()`;

async function open(file, preload, query, width, height) {
  const w = new BrowserWindow({ show: false, width, height, useContentSize: true, webPreferences: { preload: path.join(ROOT, preload), contextIsolation: true, nodeIntegration: false, offscreen: true, sandbox: false } });
  await w.loadFile(path.join(ROOT, 'renderer', file), { query });
  return w;
}
const js = (w, code) => w.webContents.executeJavaScript(code);
async function shot(w, name) {
  if (!SHOTS) return;
  await sleep(250);
  fs.writeFileSync(path.join(SHOTS, name + '.png'), (await w.webContents.capturePage()).toPNG());
}

app.whenReady().then(async () => {
  try {
    session.defaultSession.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    session.defaultSession.webRequest.onBeforeRequest((d, cb) => cb({ cancel: /^https?:|^wss?:/.test(d.url) }));
    const out = { jtcat: {}, themes: {} };
    const w = await open('jtcat-popout.html', 'preload-jtcat-popout.js', { theme: 'dark', variant: 'navy', ds: 'night' }, 1400, 800);
    const send = (count, show = true) => w.webContents.send('qsos-today', { show, count: show ? count : 0, day: DAY });
    await js(w, "document.getElementById('jp-radio-freq').textContent='14.074.000'; document.getElementById('jp-ptt-mode').style.display=''; true");
    out.before = await js(w, MEASURE);
    for (const width of [1400, 1100, 900, 760]) {
      w.setContentSize(width, 800);
      for (let i = 0; i < 100 && await js(w, 'innerWidth') !== width; i++) await sleep(20);
      for (const count of [1, 42, 142, 1000]) {
        send(count); await sleep(120);
        out.jtcat[`${width}-${count}`] = await js(w, MEASURE);
      }
      await shot(w, 'jtcat-' + width);
    }
    // The WebSDR chip on a bar with room for it or for TODAY, not both.
    out.chip = {};
    for (const width of [1400, 1200, 1100, 1000]) {
      w.setContentSize(width, 800);
      for (let i = 0; i < 100 && await js(w, 'innerWidth') !== width; i++) await sleep(20);
      await js(w, "document.getElementById('jp-rx-sdr-chip').hidden = false; true"); await sleep(120);
      out.chip[width] = await js(w, `(() => { const c = document.getElementById('jp-rx-sdr-chip'); return { chip: c.offsetWidth, today: document.getElementById('jp-today').offsetWidth }; })()`);
      await js(w, "document.getElementById('jp-rx-sdr-chip').hidden = true; true"); await sleep(80);
    }
    w.setContentSize(1400, 800); await sleep(300);
    out.backWide = await js(w, MEASURE);
    send(1); await sleep(1700); send(2); await sleep(100);
    out.flash = await js(w, "document.getElementById('jp-today').classList.contains('flash')");
    records = log(42); send(42); await sleep(100);
    for (const t of APP_THEMES) {
      await js(w, `applyPopoutTheme({ theme: '${t.scheme}', ds: '${t.column}' }); true`); await sleep(60);
      out.themes[t.id] = await js(w, `(() => { const c = (id) => getComputedStyle(document.getElementById(id)); return { text: c('jp-today-n').color, bar: getComputedStyle(document.querySelector('.jtcat-toolbar')).backgroundColor }; })()`);
      if (SHOTS) { await js(w, PANEL('jp-today', 'jp-today-panel')); await shot(w, 'theme-' + t.id); await js(w, "document.getElementById('jp-today').click(); true"); }
    }
    out.panel = await js(w, PANEL('jp-today', 'jp-today-panel'));
    await js(w, "document.querySelector('#jp-today-panel .qtp-open').click(); true"); await sleep(100);
    out.afterLink = await js(w, "document.getElementById('jp-today-panel').classList.contains('hidden')");
    send(0, false); await sleep(100);
    out.off = await js(w, MEASURE);
    // The sliders and meters (#1453): the row with everything on it, and ALC
    // only for a radio that reports it.
    const rig = (alc, rigId = 'r1') => w.webContents.send('jtcat-rig-power', { watts: 50, known: true, settable: true, minPower: 5, maxPower: 100, alc, rigId });
    const ROW = `(() => {
      const wide = (id) => Math.round(document.getElementById(id).getBoundingClientRect().width);
      const row = document.querySelector('.jp-audio-row').getBoundingClientRect();
      return { h: Math.round(row.height), over: Math.round(Math.max(...[...document.querySelectorAll('.jp-audio-row *')].map((e) => e.getBoundingClientRect().right)) - innerWidth),
        sliders: ['jp-rx-gain', 'jp-rf-power', 'jp-tx-gain'].map(wide), alc: wide('jp-alc-group'), alcText: document.getElementById('jp-alc-val').textContent };
    })()`;
    out.audioRow = {};
    rig(false); await sleep(100);
    out.alcBefore = await js(w, ROW);
    rig(true); w.webContents.send('cat-fwd-power', 50); await sleep(100);
    out.alcDash = await js(w, ROW);
    w.webContents.send('cat-alc', 51); await sleep(100);
    for (const width of [1920, 1440, 1280, 1100, 1000, 900, 760]) {
      w.setContentSize(width, 800);
      for (let i = 0; i < 100 && await js(w, 'innerWidth') !== width; i++) await sleep(20);
      await sleep(80);
      out.audioRow[width] = await js(w, ROW);
      await shot(w, 'meters-' + width);
    }
    rig(true); await sleep(100);
    out.alcSameRadio = await js(w, ROW);
    rig(true, 'r2'); await sleep(100);
    out.alcOtherRadio = await js(w, ROW);
    w.destroy();

    const m = await open('index.html', 'preload.js', {}, 1400, 800);
    // Windows opens a window no larger than its screen, and the screen is 640 x 480
    // while Remote Desktop is disconnected: set the size, as for the JTCAT window.
    m.setContentSize(1400, 800);
    for (let i = 0; i < 100 && await js(m, 'innerWidth') !== 1400; i++) await sleep(20);
    await sleep(500);
    m.webContents.send('worked-qsos', [['N0CAL', Array.from({ length: 42 }, () => ({ date: DAY }))]]);
    await sleep(500);
    out.main = await js(m, "({ text: document.getElementById('qsos-today-n').textContent, hidden: document.getElementById('qsos-today').classList.contains('hidden') })");
    await js(m, "document.querySelectorAll('.modal, .welcome-overlay').forEach((e) => { e.style.display = 'none'; }); true");
    out.mainPanel = await js(m, PANEL('qsos-today', 'qsos-today-panel'));
    await shot(m, 'main');
    await js(m, "document.querySelector('#qsos-today-panel .qtp-open').click(); true"); await sleep(100);
    m.destroy();
    out.opened = opened; out.day = Q.dateInputValue(DAY);
    process.stdout.write('TODAY_JSON:' + JSON.stringify(out) + '\n');
  } catch (e) {
    process.stdout.write('TODAY_ERROR:' + (e && e.stack || e) + '\n');
  }
  app.exit(0);
});
setTimeout(() => { process.stdout.write('TODAY_ERROR:timed out\n'); app.exit(0); }, 90000);
