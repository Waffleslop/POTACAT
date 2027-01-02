#!/usr/bin/env node
'use strict';
// main/scope-window.js and main/tuner-memories-window.js, started with fakes. Closing the Band Scope window lets
// main.js stop the scope; closing Tuner Memories ends a run, each once and with the window already gone. The saved
// runs are read from a folder of the test's own.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { ownedValues } = require('../lib/owned-value');

let pass = 0, fail = 0;
const tests = [], dirs = [];
const test = (name, fn) => tests.push([name, fn]);

function world() {
  const handlers = {}, log = [], opened = [];
  const ipcMain = Object.assign(new EventEmitter(), { handle: (ch, fn) => { assert.ok(!handlers[ch], ch + ' twice'); handlers[ch] = fn; } });
  class BrowserWindow extends EventEmitter {
    constructor(opts) {
      super(); this.opts = opts; this.gone = false; this.max = false; opened.push(this);
      this.webContents = Object.assign(new EventEmitter(), { owner: this, send: (ch, v) => log.push([ch, v]), toggleDevTools: () => log.push(['devtools']) });
    }
    static fromWebContents(wc) { return wc && wc.owner ? wc.owner : null; }
    isDestroyed() { return this.gone; } isMaximized() { return this.max; }
    maximize() { this.max = true; } unmaximize() { this.max = false; } minimize() { log.push(['minimize']); }
    focus() { log.push(['focus']); } show() {} setMenuBarVisibility() {}
    loadFile(f, o) { this.file = f.replace(/\\/g, '/'); this.query = o.query; }
    close() { this.gone = true; this.emit('closed'); }
  }
  const windows = ownedValues(['main', 'scope', 'tunerMemories']);
  const mainWin = { name: 'main window' };
  windows.set('main', mainWin);
  const windowLook = { rememberWindowPlace: (w, key, min) => log.push(['place', key, min]), getIconPath: () => 'icon', windowFrame: () => ({ frame: false }), themeQuery: () => ({ theme: 'dark' }), getThemeWindowBg: () => '#111' };
  const say = (ch, v, e = {}) => { log.length = 0; ipcMain.emit(ch, e, v); return log.slice(); };
  return { handlers, log, opened, say, windows, mainWin, given: { appRoot: '/app', ipcMain, BrowserWindow, windows, windowLook } };
}
function scope() {
  const t = world();
  t.open = require('../main/scope-window')({ ...t.given, onLoaded: () => t.log.push(['loaded']), onClosed: () => t.log.push(['closed', t.windows.get('scope')]) }).register();
  return t;
}
function tuner(more = {}) {
  const t = Object.assign(world(), { rig: { id: 'rig 1', name: 'Flex' }, last: null, picked: null });
  t.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-tuner-'));
  dirs.push(t.dir);
  t.mod = require('../main/tuner-memories-window')({
    ...t.given, app: { getPath: (k) => { assert.strictEqual(k, 'userData'); return t.dir; } },
    dialog: { showSaveDialog: async (over, o) => { t.over = over; t.asked = o; return t.picked ? { filePath: t.picked } : { canceled: true }; } },
    getActiveRig: () => t.rig, lastRunState: () => t.last, onClosed: () => t.log.push(['closed', t.windows.get('tunerMemories')]), ...more,
  });
  t.open = t.mod.register();
  t.save = (file, run) => { const d = t.mod.atuWizardRunsDir('rig 1'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, file), typeof run === 'string' ? run : JSON.stringify(run)); };
  return t;
}

for (const [name, make, owner, open, key, min, page, preload, theme] of [
  ['Band Scope', scope, 'scope', 'scope-popout-open', 'scopePopoutBounds', { minWidth: 480, minHeight: 300 }, 'scope-popout.html', 'preload-scope-popout.js', 'scope-popout-theme'],
  ['Tuner Memories', tuner, 'tunerMemories', 'atu-wizard-popout-open', 'atuWizardPopoutBounds', { minWidth: 560, minHeight: 420 }, 'atu-wizard-popout.html', 'preload-atu-wizard-popout.js', 'atu-wizard-popout-theme'],
]) {
  const buttons = open.replace(/-open$/, '-');
  test(`${name}: opens in the theme, keeps its place; opened twice it only comes forward`, () => {
    const t = make();
    assert.deepStrictEqual(t.say(open), [['place', key, min]]);
    const w = t.opened[0];
    assert.strictEqual(t.windows.get(owner), w);
    assert.ok(w.file.endsWith('/app/renderer/' + page) && w.opts.webPreferences.preload.replace(/\\/g, '/').endsWith('/app/' + preload));
    assert.deepStrictEqual([w.query, w.opts.backgroundColor, w.opts.minWidth, w.opts.minHeight], [{ theme: 'dark' }, '#111', min.minWidth, min.minHeight]);
    assert.deepStrictEqual(t.say(open), [['focus']]);
    t.log.length = 0;
    t.open();
    assert.deepStrictEqual([t.log, t.opened.length], [[['focus']], 1], 'what main.js opens it with is the same window');
    t.log.length = 0;
    w.webContents.emit('did-finish-load');
    assert.deepStrictEqual(t.log[0], [theme, { theme: 'dark' }]);
  });
  test(`${name}: closing tells main.js once, with the window already gone, and it opens again`, () => {
    const t = make();
    t.say(open);
    const w = t.opened[0], from = { sender: w.webContents };
    assert.deepStrictEqual(t.say(buttons + 'minimize', null, from), [['minimize']]);
    t.say(buttons + 'maximize', null, from); assert.strictEqual(w.max, true);
    t.say(buttons + 'maximize', null, from); assert.strictEqual(w.max, false);
    assert.deepStrictEqual(t.say(buttons + 'close', null, from), [['closed', null]]);
    t.log.length = 0;
    w.webContents.emit('did-finish-load');
    assert.deepStrictEqual(t.log, [], 'a page that loads after its window closed is told nothing');
    t.say(open);
    assert.strictEqual(t.opened.length, 2);
  });
}
test('Band Scope: main.js is asked to start the scope once the page has loaded; a theme change reaches it', () => {
  const t = scope();
  assert.deepStrictEqual(t.say('scope-popout-theme', 'light'), []);
  t.say('scope-popout-open');
  assert.ok(!t.log.some((x) => x[0] === 'loaded'));
  t.opened[0].webContents.emit('did-finish-load');
  assert.deepStrictEqual(t.log.slice(-1), [['loaded']]);
  assert.deepStrictEqual(t.say('scope-popout-theme', 'light'), [['scope-popout-theme', 'light']]);
});
test('Tuner Memories: a run\'s last state is shown again in a window opened later', () => {
  const t = tuner();
  t.say('atu-wizard-popout-open');
  t.log.length = 0;
  t.opened[0].webContents.emit('did-finish-load');
  assert.strictEqual(t.log.length, 1);
  t.last = { phase: 'done', points: [] };
  t.opened[0].webContents.emit('did-finish-load');
  assert.deepStrictEqual(t.log.slice(-1), [['atu-wizard-state', t.last]]);
});
test('Tuner Memories: saved runs are listed newest first; a damaged file is left out; a name cannot leave the folder', () => {
  const t = tuner(), run = (extra) => ({ runAt: 1, phase: 'done', points: [], ...extra });
  assert.deepStrictEqual(t.mod.atuWizardListRuns('rig 1'), [], 'no folder yet');
  t.save('2026-01-01.json', run()); t.save('2026-02-01.json', run({ verify: true })); t.save('2026-03-01.json', '{ half'); t.save('notes.txt', 'x');
  assert.deepStrictEqual(t.mod.atuWizardListRuns('rig 1').map((r) => [r.file, r.verify]), [['2026-02-01.json', true], ['2026-01-01.json', false]]);
  const get = (f) => t.handlers['atu-wizard-run-get']({}, f);
  assert.strictEqual(get('2026-01-01.json').phase, 'done');
  fs.writeFileSync(path.join(t.mod.atuWizardRunsDir('rig 1'), '..', 'outside.json'), '{}');
  for (const f of ['../outside.json', '..\\outside.json', '', null, 'gone.json', '2026-03-01.json']) assert.strictEqual(get(f), null, String(f));
  assert.deepStrictEqual(t.mod.atuWizardTrend('rig 1'), [], 'one calibration is no trend');
  t.rig = null;
  assert.strictEqual(get('2026-01-01.json'), null, 'no radio');
});
test('Tuner Memories: the newest calibration is compared with the one before it, verify runs left out', () => {
  const t = tuner(), run = (bypassSwr, verify) => ({ runAt: 1, phase: 'done', verify, points: [{ id: 'a', band: '20m', freqKhz: 14074, bypassSwr }] });
  t.save('1.json', run(1.5)); t.save('2.json', run(9)); t.save('3.json', run(1.1, true));
  assert.deepStrictEqual(t.mod.atuWizardTrend('rig 1'), [{ id: 'a', band: '20m', freqKhz: 14074, from: 1.5, to: 9 }]);
});
test('Tuner Memories: export writes the run asked for, else the last one, and says why when it can\'t', async () => {
  const t = tuner(), save = (f) => t.handlers['atu-wizard-export-csv']({}, f);
  assert.deepStrictEqual(await save(), { ok: false, reason: 'No run to export.' });
  t.last = { points: [] };
  assert.deepStrictEqual(await save(), { ok: false, reason: 'cancelled' });
  assert.strictEqual(t.over, t.mainWin, 'over the main window when its own is closed');
  assert.match(t.asked.defaultPath, /^tuner-memories-Flex-\d{4}-\d\d-\d\d\.csv$/);
  t.say('atu-wizard-popout-open');
  t.picked = path.join(t.dir, 'out.csv');
  assert.deepStrictEqual(await save(), { ok: true, path: t.picked });
  assert.strictEqual(t.over, t.opened[0]);
  assert.strictEqual(fs.readFileSync(t.picked, 'utf8'), require('../lib/atu-wizard').csvFor({ points: [] }));
  const asked = { points: [{ band: '40m', mode: 'FT8', freqKhz: 7074 }] };
  t.save('asked.json', asked);
  await save('asked.json');
  assert.strictEqual(fs.readFileSync(t.picked, 'utf8'), require('../lib/atu-wizard').csvFor(asked), 'the run asked for, not the last one');
  t.picked = path.join(t.dir, 'no', 'such', 'folder.csv');
  assert.strictEqual((await save()).ok, false);
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
  }
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
