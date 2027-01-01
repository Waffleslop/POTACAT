'use strict';
// The daily streak in the real main window (renderer/index.html with its own preload), hidden. This file plays main.js:
// it sends the worked list, answers the Today panel and keeps what is saved. Run by test/streak-layout-test.js; prints
// STREAK_JSON:. No radio, no sound device (permissions denied) and no network (blocked).
// SHOTS=<folder> also saves pictures.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Q = require('../../lib/qsos-today');
const Streak = require('../../lib/streak');
const { APP_THEMES } = require('../../lib/app-theme');

const ROOT = path.join(__dirname, '..', '..');
const SHOTS = process.env.SHOTS || '';
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-streak-')));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.on('window-all-closed', () => {});
process.on('unhandledRejection', () => {});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = Streak.dayNumber(Streak.utcDate(Date.now()));
/** 'xx.x' is the days up to today: x has a contact. */
const workedOf = (days) => [['N0CAL', [...days].flatMap((c, i) => (c === 'x' ? [{ date: Streak.dateOf(today - (days.length - 1 - i)) }] : []))]];
let worked = [], extra = {}, settings = { showQsosToday: true };
const saved = [];
ipcMain.handle('get-settings', () => settings);
ipcMain.handle('save-settings', (_e, s) => { saved.push(s); settings = { ...settings, ...s }; });
ipcMain.handle('qsos-today-summary', () => {
  const day = Streak.dateOf(today);
  const n = worked.flatMap((kv) => kv[1]).filter((q) => q.date === day).length;
  const records = Array.from({ length: n }, (_v, i) => ({ CALL: 'N' + i + 'CAL', QSO_DATE: day, TIME_ON: '12' + (10 + i), MODE: i % 2 ? 'FT8' : 'CW', BAND: '20m', GRIDSQUARE: 'FN20' }));
  return { ...Q.summarize(records, day, {}), streak: extra === null ? null : { ...Streak.ofWorked(worked, day), asked: true, phone: false, ...extra } };
});

// Whatever else the real Settings window asks on opening: an empty answer.
for (const [ch, answer] of [['get-default-log-path', ''], ['get-local-ips', []], ['list-ports', []]]) ipcMain.handle(ch, () => answer);

const STATE = `(() => {
  const p = document.getElementById('streak-pill'), b = p.getBoundingClientRect(), t = document.getElementById('qsos-today').getBoundingClientRect();
  return { shown: b.width > 0, text: document.getElementById('streak-n').textContent, waiting: p.classList.contains('waiting'), title: p.title,
    gap: b.left - t.right, level: Math.abs(b.top - t.top), colour: getComputedStyle(document.getElementById('streak-n')).color,
    header: getComputedStyle(document.querySelector('header')).backgroundColor };
})()`;
const PANEL = `(async () => {
  const p = document.getElementById('qsos-today-panel');
  if (!p.classList.contains('hidden')) document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  p.textContent = '';
  document.getElementById('streak-pill').click();
  for (let i = 0; i < 300 && !p.querySelector('.qtp-open'); i++) await new Promise((r) => setTimeout(r, 20));
  const r = p.getBoundingClientRect(), t = (s) => [...p.querySelectorAll(s)].map((e) => e.textContent);
  const c = (s) => { const e = p.querySelector(s); return e ? getComputedStyle(e).color : ''; };
  return { shown: r.width > 0, left: r.left, right: r.right, now: t('.qtp-streak-now')[0], best: t('.qtp-streak-best')[0], notes: t('.qtp-streak-note'), ask: t('.qtp-ask')[0] || '', buttons: t('.qtp-ask-btn'),
    colours: [c('.qtp-streak-now'), c('.qtp-streak-best'), c('.qtp-ask-btn')], back: getComputedStyle(p).backgroundColor };
})()`;
const CLOSE = `(() => { const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }); document.dispatchEvent(e); return document.getElementById('qsos-today-panel').classList.contains('hidden'); })()`;

app.whenReady().then(async () => {
  try {
    session.defaultSession.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    session.defaultSession.webRequest.onBeforeRequest((d, cb) => cb({ cancel: /^https?:|^wss?:/.test(d.url) }));
    const w = new BrowserWindow({ show: false, width: 1400, height: 800, useContentSize: true, webPreferences: { preload: path.join(ROOT, 'preload.js'), contextIsolation: true, nodeIntegration: false, offscreen: true, sandbox: false } });
    const js = (code) => w.webContents.executeJavaScript(code);
    const shot = async (name, rect) => { if (SHOTS) { await sleep(250); fs.writeFileSync(path.join(SHOTS, name + '.png'), (await w.webContents.capturePage(rect)).toPNG()); } };
    const give = async (days) => { worked = workedOf(days); w.webContents.send('worked-qsos', worked); await sleep(120); };
    await w.loadFile(path.join(ROOT, 'renderer', 'index.html'));
    w.setContentSize(1400, 800);
    for (let i = 0; i < 100 && await js('innerWidth') !== 1400; i++) await sleep(20);
    await sleep(500);
    await js("document.querySelectorAll('.modal, .welcome-overlay').forEach((e) => { e.style.display = 'none'; }); true");
    const out = { before: await js(STATE), states: {}, panels: {}, themes: {} };
    for (const days of ['.', 'x', 'xx', 'xx.', 'xxxxx.xxxxxxx', 'xxx...', 'x'.repeat(1200)]) { await give(days); out.states[days.length > 20 ? 'long' : days] = await js(STATE); }
    const area = { x: 900, y: 0, width: 500, height: 440 };
    for (const t of APP_THEMES) {
      await js(`document.documentElement.dataset.theme = '${t.scheme}'; document.documentElement.dataset.ds = '${t.column}'; true`);
      extra = { asked: false };
      await give('xxxxx.xxxxxx.'); await sleep(350);
      const waiting = await js(STATE), panel = await js(PANEL);
      await shot('waiting-' + t.id, area);
      await js(CLOSE); extra = {};
      await give('xxxxx.xxxxxxx'); await sleep(350);
      out.themes[t.id] = { waiting, panel, done: await js(STATE) };
      await js(PANEL); await shot('done-' + t.id, area); await js(CLOSE);
    }
    await js("document.documentElement.dataset.theme = 'dark'; document.documentElement.dataset.ds = 'night'; true");
    for (const [name, e] of Object.entries({ phone: { asked: false, phone: true }, off: null })) { extra = e; out.panels[name] = await js(PANEL); await shot('panel-' + name, area); out.closed = await js(CLOSE); }
    extra = { asked: false };
    await js(PANEL); await js("document.querySelectorAll('.qtp-ask-btn')[0].click(); true"); await sleep(100);
    out.answered = await js("document.querySelector('.qtp-ask').textContent"); await js(CLOSE);
    extra = { asked: false, phone: true };
    await js(PANEL); await js("document.querySelectorAll('.qtp-ask-btn')[0].click(); true"); await sleep(100); await js(CLOSE);
    extra = { asked: false };
    await js(PANEL); await js("document.querySelectorAll('.qtp-ask-btn')[1].click(); true"); await sleep(100); await js(CLOSE);
    out.saved = saved.splice(0);
    // The three switches in Settings, as its open and its Save use them.
    const form = (s, change) => js(`(() => { streakPill.fillSettings(${JSON.stringify(s)}); ${change || ''}; return streakPill.readSettings(); })()`);
    const box = (id, on) => `document.getElementById('${id}').checked = ${on}`;
    out.form = {
      untouched: await form({}), yes: await form({}, box('set-streak-reminders', true)),
      off: await form({ streakReminders: true, streakRemindHere: true }, box('set-streak-reminders', false)),
      hidden: await form({}, box('set-show-streak', false)),
    };
    out.hidden = await js(STATE);
    // TODAY switched off: the panel opened from the streak stays when the log changes, and follows it.
    extra = {};
    await js('streakPill.setEnabled(true); setQsosTodayEnabled(false); true');
    await give('xx.'); const open = await js(PANEL);
    await give('xxx'); await sleep(200);
    out.todayOff = { open: open.now, then: await js("(() => { const p = document.getElementById('qsos-today-panel'); return p.classList.contains('hidden') ? 'closed' : p.querySelector('.qtp-streak-now').textContent; })()") };
    await js(CLOSE);
    // The real Settings window, opened and saved with nothing changed but the streak.
    settings = { showQsosToday: true, showStreak: true, streakReminders: true };
    out.dialog = await js(`(async () => {
      document.querySelectorAll('.modal').forEach((e) => { e.style.display = ''; });
      await openSettingsDialog('display');
      const on = ['set-show-streak', 'set-streak-reminders', 'set-streak-remind-here'].map((id) => document.getElementById(id).checked);
      return on;
    })()`).catch((e) => 'could not open: ' + e.message);
    saved.length = 0;
    out.dialogSave = await js("(async () => { document.getElementById('set-streak-reminders').checked = false; await saveSettingsDialog(); return 'saved'; })()").catch((e) => 'could not save: ' + e.message);
    const whole = saved.find((s) => 'showQsosToday' in s) || {};
    out.wrote = Object.fromEntries(Object.entries(whole).filter(([k]) => /streak/i.test(k)));
    if (SHOTS) {
      await js("openSettingsDialog('display').then(() => true)");
      await js("document.getElementById('set-show-streak').scrollIntoView({ block: 'center' }); true");
      await shot('settings');
    }
    process.stdout.write('STREAK_JSON:' + JSON.stringify(out) + '\n');
  } catch (e) {
    process.stdout.write('STREAK_ERROR:' + (e && e.stack || e) + '\n');
  }
  app.exit(0);
});
setTimeout(() => { process.stdout.write('STREAK_ERROR:timed out\n'); app.exit(0); }, 60000);
