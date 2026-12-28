'use strict';
// Runs the first run's "which radio" screen for real: the page's own Welcome
// dialog, styles.css, the lib modules and renderer/first-run-radio.js, with
// window.api replaced by a stub whose ports the script changes. Nothing here
// lists or opens a real port. Run by test/first-run-found-test.js; prints
// FOUND_JSON:. FOUND_SHOTS=<folder> also saves a picture of each state.
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AppTheme = require('../../lib/app-theme');
const { getModelList } = require('../../lib/rig-models');

const ROOT = path.join(__dirname, '..', '..');
const rd = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-found-'));
app.setPath('userData', path.join(tmp, 'profile'));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.on('window-all-closed', () => {});
const SHOTS = process.env.FOUND_SHOTS || '';

const IC7300 = { path: 'COM5', manufacturer: 'Silicon Labs', friendlyName: 'Silicon Labs CP210x USB to UART Bridge (COM5)', serialNumber: 'IC-7300 03001234', pnpId: 'USB\\VID_10C4&PID_EA60\\IC-7300_03001234', vendorId: '10C4', productId: 'EA60' };
const CP2105 = ['Enhanced', 'Standard'].map((n, i) => ({ path: 'COM' + (8 + i), manufacturer: 'Silicon Labs', friendlyName: `Silicon Labs Dual CP2105 USB to UART Bridge: ${n} COM Port (COM${8 + i})`, serialNumber: '', pnpId: `USB\\VID_10C4&PID_EA70&MI_0${i}\\7&2A6C1B3&0&000${i}`, vendorId: '10C4', productId: 'EA70' }));
const CABLE = { path: 'COM24', manufacturer: 'wch.cn', friendlyName: 'USB-SERIAL CH340 (COM24)', serialNumber: '7&32C54C9D&0&2', pnpId: 'USB\\VID_1A86&PID_7523\\7&32C54C9D&0&2', vendorId: '1A86', productId: '7523' };
const NASTY = { ...CABLE, path: 'COM30', friendlyName: '<img src=x onerror="window.__xss=1"><b>radio</b> (COM30)', pnpId: 'USB\\VID_1A86&PID_7523\\9' };
const FLEX = { ip: '192.168.1.50', model: 'FLEX-6600M', nickname: 'Shack', serial: '1' };

function page(theme) {
  const html = rd('renderer/index.html');
  const a = html.indexOf('<dialog id="welcome-dialog"');
  const dialog = html.slice(a, html.indexOf('</dialog>', a) + 9);
  const css = rd('renderer/styles.css').replace(/@import url\("([^"]+)"\);/g, (m, f) => rd('renderer/' + f));
  const libs = ['first-run', 'rig-model-connection', 'rig-record', 'rig-family', 'rig-quick-setup', 'radio-check', 'radio-detect'];
  const stub = `
    window.T = { ports: [], flex: [], calls: [], settings: { rigs: [] }, listing: 0, most: 0 };
    // The screen's own 2 s waits, shortened.
    const _st = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...x) => _st(fn, ms >= 1000 ? 25 : ms, ...x);
    const say = (n, v) => { T.calls.push([n, v]); };
    window.api = {
      getRigModels: async () => ${JSON.stringify(getModelList())},
      getSettings: async () => JSON.parse(JSON.stringify(T.settings)),
      saveSettings: async (p) => { say('saveSettings', p); if (T.failSave) throw new Error('disk full'); Object.assign(T.settings, p); },
      listPorts: async () => { T.listing++; T.most = Math.max(T.most, T.listing); say('listPorts'); await new Promise((r) => _st(r, 5)); T.listing--; return JSON.parse(JSON.stringify(T.ports)); },
      discoverFlex: async () => { say('discoverFlex'); await new Promise((r) => _st(r, 15)); return JSON.parse(JSON.stringify(T.flex)); },
      getRigSetupNotes: async () => [],
      connectCat: (t) => say('connectCat', t),
      stationSetupGet: async () => null,
    };
    let state = window.FirstRun.normalize({ step: 'radio', where: 'here' });
    const showStep = (step) => {
      for (const el of document.querySelectorAll('.welcome-screen')) el.classList.toggle('hidden', el.dataset.step !== step);
      document.getElementById('welcome-step-label').textContent = window.FirstRun.stepLabel(step);
      window.FirstRunRadio.show(step);
    };
    window.WelcomeFlow = { getState: () => state, setState: (s) => { state = s; }, showStep, goTo: async (s) => showStep(s), closeFlow: () => document.getElementById('welcome-dialog').close() };
    T.open = () => { document.getElementById('welcome-dialog').showModal(); showStep('radio'); };
  `.replace(/<\//g, '<\\/');
  return `<!DOCTYPE html><html lang="en" data-theme="${theme.scheme}"${theme.column ? ` data-ds="${theme.column}"` : ''}><head><meta charset="utf-8"><style>${css}</style></head><body>${dialog}
${libs.map((l) => `<script>${rd('lib/' + l + '.js')}</script>`).join('\n')}<script>${stub}</script><script>${rd('renderer/first-run-radio.js')}</script></body></html>`;
}

const LOOK = `(() => {
  const vis = (e) => !!e && e.offsetParent !== null;
  const $ = (id) => document.getElementById(id);
  const a = document.activeElement;
  const box = $('welcome-dialog').getBoundingClientRect();
  return {
    line: vis($('wfr-found-text')) ? $('wfr-found-text').textContent : '',
    live: vis($('wfr-found')) ? $('wfr-found-live').textContent : '',
    cards: vis($('wfr-found-cards')) ? [...document.querySelectorAll('.wfr-card')].map((c) => ({ kind: c.dataset.kind, title: c.querySelector('.wfr-card-title').textContent, where: c.querySelector('.wfr-card-where').textContent, buttons: [...c.querySelectorAll('button')].map((b) => b.textContent) })) : [],
    listButton: vis($('wfr-open-list')), showButton: vis($('wfr-found-show')),
    list: vis($('wfr-search')), search: $('wfr-search').value, searchTop: Math.round($('wfr-search').getBoundingClientRect().top),
    setup: vis($('wfr-setup')) ? { name: $('wfr-chosen-name').textContent, port: $('wfr-port').value, note: $('wfr-port-note').textContent, error: vis($('wfr-error')) ? $('wfr-error').textContent : '' } : null,
    check: vis($('welcome-screen-check')),
    focus: a ? (a.id || (a.closest('.wfr-card') ? 'card:' + a.closest('.wfr-card').querySelector('.wfr-card-title').textContent + ':' + a.textContent : a.tagName)) : '',
    wide: [...document.querySelectorAll('#welcome-screen-radio *')].filter((e) => vis(e) && e.id !== 'wfr-found-live' && e.getBoundingClientRect().right > box.right + 1).map((e) => e.id || e.className),
    imgs: document.querySelectorAll('.wfr-card img').length, xss: window.__xss || 0,
  };
})()`;

// Text against what is painted behind it, for every line of the cards.
const CONTRAST = `(() => {
  const cv = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const rgb = (c, under) => { cv.fillStyle = under ? 'rgb(' + under.join(',') + ')' : '#000'; cv.fillRect(0, 0, 1, 1); cv.fillStyle = c; cv.fillRect(0, 0, 1, 1); return [...cv.getImageData(0, 0, 1, 1).data].slice(0, 3); };
  const bg = (e) => { const up = []; for (let x = e; x; x = x.parentElement) up.unshift(getComputedStyle(x).backgroundColor); let c = [0, 0, 0]; for (const b of up) c = rgb(b, c); return c; };
  const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const out = {};
  for (const e of document.querySelectorAll('.wfr-card-title, .wfr-card-where, .wfr-card-note, .wfr-card button, #wfr-open-list, #wfr-found-text')) {
    if (e.offsetParent === null || !e.textContent) continue;
    const b = bg(e), f = rgb(getComputedStyle(e).color, b), l = [lum(b), lum(f)].sort((x, y) => y - x);
    const k = (e.id || e.className) + ':' + e.textContent.slice(0, 20);
    out[k] = { ratio: Math.round((l[0] + 0.05) / (l[1] + 0.05) * 100) / 100, px: parseFloat(getComputedStyle(e).fontSize) };
  }
  return out;
})()`;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function withPage(theme, size, fn) {
  const w = new BrowserWindow({ show: false, width: 400, height: 300, webPreferences: { offscreen: true, sandbox: false } });
  const file = path.join(tmp, 'page.html');
  fs.writeFileSync(file, page(theme));
  try {
    await w.loadFile(file);
    const js = (code) => w.webContents.executeJavaScript(code);
    w.webContents.enableDeviceEmulation({ screenPosition: 'desktop', screenSize: size, viewPosition: { x: 0, y: 0 }, viewSize: size, deviceScaleFactor: 1, scale: 1 });
    for (let i = 0; i < 150 && await js('window.innerWidth') !== size.width; i++) await wait(20);
    const p = {
      js,
      open: async (set) => { await js(`${set || ''}; T.open(); 0`); await wait(150); },
      set: async (what, v) => { await js(`T.${what} = ${JSON.stringify(v)}; 0`); await wait(200); },
      click: async (sel) => { await js(`document.querySelector(${JSON.stringify(sel)}).click(); 0`); await wait(120); },
      look: () => js(LOOK),
      count: () => js(`T.calls.filter((c) => c[0] === 'listPorts' || c[0] === 'discoverFlex').length`),
      calls: (names) => js(`T.calls.filter((c) => ${JSON.stringify(names)}.includes(c[0]))`),
      shot: async (name) => {
        if (!SHOTS) return;
        await wait(120);
        w.setContentSize(size.width, size.height);
        w.webContents.disableDeviceEmulation();
        await wait(250);
        fs.writeFileSync(path.join(SHOTS, name + '.png'), (await w.webContents.capturePage()).toPNG());
      },
    };
    return await fn(p);
  } finally { w.destroy(); }
}

const WIDE = { width: 900, height: 760 };

app.whenReady().then(async () => {
  const out = {};
  try {
    const dark = AppTheme.APP_THEMES.find((t) => t.id === 'potacat-dark');
    // The states, one after another, on one open screen.
    out.live = await withPage(dark, WIDE, async (p) => {
      const r = {};
      await p.open();
      r.nothing = await p.look();
      await p.set('ports', [IC7300]); r.one = await p.look();
      await p.js(`document.querySelector('.wfr-card .log-save-btn').focus(); 0`);
      await p.set('flex', [FLEX]); r.two = await p.look();
      await p.set('ports', [CP2105[1], IC7300, CP2105[0]]); r.three = await p.look();
      await p.set('ports', [CP2105[1], CP2105[0]]); r.focusedGone = await p.look();
      await p.set('flex', []); await p.set('ports', []); await wait(200); r.gone = await p.look();
      await p.set('ports', [NASTY]); r.nasty = await p.look();
      await p.set('ports', [CABLE]); r.cable = await p.look();
      r.sent = await p.calls(['connectCat', 'saveSettings']);
      r.most = await p.js('T.most');
      await p.js(`document.getElementById('welcome-dialog').close(); 0`); await wait(80);
      const n = await p.count(); await wait(300);
      r.afterClose = await p.count() - n;
      return r;
    });
    // Typing in the list while radios come and go.
    out.typing = await withPage(dark, WIDE, async (p) => {
      const r = {};
      await p.open();
      await p.click('#wfr-open-list'); r.opened = await p.look();
      await p.js(`(() => { const s = document.getElementById('wfr-search'); s.value = 'ts-5'; s.dispatchEvent(new Event('input')); s.setSelectionRange(2, 2); })(); 0`);
      r.before = await p.look();
      await p.set('ports', [IC7300, CP2105[0], CP2105[1]]); r.after = await p.look();
      r.caret = await p.js(`document.getElementById('wfr-search').selectionStart`);
      r.results = await p.js(`document.querySelectorAll('.wfr-result').length`);
      await p.click('#wfr-found-show'); r.shown = await p.look();
      return r;
    });
    // Connect: nothing before the press, then saved, connected, and the check.
    out.connect = await withPage(dark, WIDE, async (p) => {
      const r = {};
      await p.open(`T.ports = ${JSON.stringify([IC7300])}`);
      r.before = await p.calls(['connectCat', 'saveSettings']);
      await p.js(`(() => { const b = document.querySelector('.wfr-card .log-save-btn'); b.click(); b.click(); })(); 0`); await wait(150);
      r.after = await p.look();
      r.calls = await p.calls(['connectCat', 'saveSettings']);
      const n = await p.count(); await wait(300);
      r.stillLooking = await p.count() - n;
      return r;
    });
    out.connectFlex = await withPage(dark, WIDE, async (p) => {
      await p.open(`T.flex = ${JSON.stringify([FLEX])}`);
      await p.click('.wfr-card .log-save-btn');
      return { look: await p.look(), rig: await p.js('T.settings.rigs[0]') };
    });
    out.saveFails = await withPage(dark, WIDE, async (p) => {
      await p.open(`T.failSave = true; T.ports = ${JSON.stringify([IC7300])}`);
      await p.click('.wfr-card .log-save-btn');
      return { look: await p.look(), connects: await p.calls(['connectCat']) };
    });
    // Model unknown: the operator picks it and the port is already chosen.
    out.pick = await withPage(dark, WIDE, async (p) => {
      const r = {};
      await p.open(`T.ports = ${JSON.stringify([...CP2105, CABLE])}`);
      await p.click('.wfr-card .log-save-btn'); r.list = await p.look();
      await p.js(`(() => { const s = document.getElementById('wfr-search'); s.value = 'FT-710'; s.dispatchEvent(new Event('input')); })(); 0`);
      await p.click('.wfr-result'); r.setup = await p.look();
      const n = await p.count(); await wait(300);
      r.stillLooking = await p.count() - n; // Look again is the operator's there
      r.connects = await p.calls(['connectCat']);
      return r;
    });
    out.notThis = await withPage(dark, WIDE, async (p) => {
      const r = {};
      await p.open(`T.ports = ${JSON.stringify([IC7300, CABLE])}`);
      r.first = await p.look();
      await p.click('.wfr-card .welcome-back-btn'); r.second = await p.look();
      await p.click('.wfr-card .welcome-back-btn'); r.none = await p.look();
      await p.set('ports', []); await p.set('ports', [IC7300]); r.again = await p.look();
      return r;
    });
    out.saved = await withPage(dark, WIDE, async (p) => {
      await p.open(`T.settings.rigs = [{ id: 'x', catTarget: { type: 'icom', path: 'COM5' } }]; T.ports = ${JSON.stringify([IC7300])}`);
      return p.look();
    });
    // This computer is the screen of another shack's radio.
    out.remote = await withPage(dark, WIDE, async (p) => {
      await p.open(`T.settings.remoteShack = true; T.ports = ${JSON.stringify([IC7300])}`);
      await wait(200);
      return { look: await p.look(), asked: await p.count() };
    });
    // Every theme, and a small window.
    out.themes = {};
    for (const theme of AppTheme.APP_THEMES) {
      out.themes[theme.id] = await withPage(theme, WIDE, async (p) => {
        await p.open(`T.ports = ${JSON.stringify([IC7300, ...CP2105])}; T.flex = ${JSON.stringify([FLEX])}`);
        const c = await p.js(CONTRAST);
        await p.shot(theme.id + '-several');
        return c;
      });
    }
    out.small = await withPage(dark, { width: 420, height: 560 }, async (p) => {
      await p.open(`T.ports = ${JSON.stringify([{ ...CP2105[0], path: '/dev/serial/by-id/usb-Silicon_Labs_CP2105_Dual_USB_to_UART_Bridge_Controller_01234567-if00-port0', friendlyName: 'usb-Silicon_Labs_CP2105_Dual_USB_to_UART_Bridge_Controller_01234567-if00-port0 (ttyUSB0)', pnpId: '' }])}`);
      const l = await p.look(); await p.shot('small-window'); return l;
    });
    if (SHOTS) {
      for (const id of ['potacat-dark', 'potacat-light', 'acid-burn']) {
        const theme = AppTheme.APP_THEMES.find((t) => t.id === id);
        await withPage(theme, WIDE, async (p) => { await p.open(); await p.shot(id + '-nothing'); });
        await withPage(theme, WIDE, async (p) => { await p.open(`T.ports = ${JSON.stringify([IC7300])}`); await p.shot(id + '-one'); });
        await withPage(theme, WIDE, async (p) => { await p.open(`T.ports = ${JSON.stringify([CABLE])}`); await p.shot(id + '-unknown'); });
        await withPage(theme, WIDE, async (p) => { await p.open(`T.ports = ${JSON.stringify([CABLE])}`); await p.click('.wfr-card .log-save-btn'); await p.shot(id + '-list'); });
      }
    }
    process.stdout.write('FOUND_JSON:' + JSON.stringify(out) + '\n');
  } catch (e) {
    process.stdout.write('FOUND_ERROR:' + (e && e.stack || e) + '\n');
  }
  app.exit(0);
});
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
