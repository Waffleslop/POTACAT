#!/usr/bin/env node
'use strict';
// main/winlink-window.js, and the mail window's messages answered by main/winlink-folders.js, -catalog.js, -gateways.js
// and -vara.js, started with fakes. Every file here is written in a folder of the test's own.
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { ownedValue, ownedValues } = require('../lib/owned-value');

let pass = 0, fail = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-winlink-window-'));
const never = (what) => () => { throw new Error(what + ' must not be asked'); };

function ipc() {
  const handlers = {};
  const ipcMain = Object.assign(new EventEmitter(), { handle: (ch, fn) => { assert.ok(!handlers[ch], ch + ' twice'); handlers[ch] = fn; } });
  return { ipcMain, ask: (ch, ...a) => handlers[ch]({}, ...a), names: () => Object.keys(handlers).sort() };
}
function start() {
  const t = Object.assign(ipc(), { log: [], opened: [], answer: null });
  class BrowserWindow extends EventEmitter {
    constructor(opts) {
      super(); this.opts = opts; this.gone = false; this.max = false; t.opened.push(this);
      this.webContents = Object.assign(new EventEmitter(), { owner: this, toggleDevTools() {} });
    }
    static fromWebContents(wc) { return wc && wc.owner ? wc.owner : null; }
    isDestroyed() { return this.gone; } isMaximized() { return this.max; }
    maximize() { this.max = true; } unmaximize() { this.max = false; } minimize() { t.log.push('minimize'); }
    focus() { t.log.push('focus'); } show() {} setMenuBarVisibility() {}
    loadFile(f, o) { this.file = f.replace(/\\/g, '/'); this.query = o.query; }
    close() { this.gone = true; this.emit('closed'); }
  }
  t.windows = ownedValues(['main', 'winlink']);
  t.mainWin = { name: 'main window' };
  t.windows.set('main', t.mainWin);
  const dialog = async (over, o) => { t.over = over; t.asked = o; return t.answer || { canceled: true }; };
  t.mod = require('../main/winlink-window')({
    appRoot: '/app', app: { getPath: () => '/downloads' }, ipcMain: t.ipcMain, BrowserWindow, windows: t.windows,
    dialog: { showSaveDialog: dialog, showOpenDialog: dialog },
    windowLook: { rememberWindowPlace: (w, key, min) => t.log.push([key, min]), getIconPath: () => 'icon', windowFrame: () => ({ frame: false }), themeQuery: () => ({ theme: 'dark' }), getThemeWindowBg: () => '#111' },
    winlinkAttachment: async (...a) => { t.attachment = a; return t.file || { ok: false, error: 'Pat is not running' }; },
    onLoaded: () => t.log.push('loaded'), onClosed: () => t.log.push(['closed', t.windows.get('winlink')]),
  });
  t.mod.register();
  return t;
}

test('opens in the theme and keeps its place; opened twice it only comes forward', () => {
  const t = start();
  t.mod.open();
  const w = t.opened[0];
  assert.strictEqual(t.windows.get('winlink'), w);
  assert.ok(w.file.endsWith('/app/renderer/winlink-popout.html'));
  assert.deepStrictEqual([w.query, w.opts.backgroundColor, t.log], [{ theme: 'dark' }, '#111', [['winlinkPopoutBounds', { minWidth: 600, minHeight: 420 }]]]);
  t.log.length = 0;
  t.mod.open();
  assert.deepStrictEqual([t.log, t.opened.length], [['focus'], 1]);
  t.log.length = 0;
  w.webContents.emit('did-finish-load');
  assert.deepStrictEqual(t.log, ['loaded']);
});
test('its buttons; closing tells main.js once, with the window already gone, and it opens again', () => {
  const t = start();
  t.mod.open();
  const w = t.opened[0], press = (b) => { t.log.length = 0; t.ipcMain.emit('winlink-popout-' + b, { sender: w.webContents }); return t.log.slice(); };
  assert.deepStrictEqual(press('minimize'), ['minimize']);
  press('maximize'); assert.strictEqual(w.max, true);
  press('maximize'); assert.strictEqual(w.max, false);
  assert.deepStrictEqual(press('close'), [['closed', null]]);
  t.mod.open();
  assert.strictEqual(t.opened.length, 2);
});
test('an attachment is saved where the operator says, and its name cannot point anywhere else', async () => {
  const t = start(), save = (name) => t.ask('winlink-cmd-save-attachment', { box: 'in', mid: 'M1', name });
  assert.deepStrictEqual(await save('a.txt'), { ok: false, error: 'Pat is not running' });
  assert.strictEqual(t.asked, undefined, 'no dialog for a file that is not there');
  t.file = { ok: true, data: Buffer.from('hello') };
  assert.deepStrictEqual(await save('../../etc/a:b?.txt'), { ok: false, canceled: true });
  assert.deepStrictEqual(t.attachment, ['in', 'M1', '../../etc/a:b?.txt']);
  assert.strictEqual(path.basename(t.asked.defaultPath), 'a_b_.txt');
  assert.strictEqual(path.dirname(t.asked.defaultPath), path.join('/downloads'));
  assert.strictEqual(t.over, t.mainWin, 'over the main window when its own is closed');
  t.mod.open();
  t.answer = { filePath: path.join(dir, 'saved.txt') };
  assert.deepStrictEqual(await save('a.txt'), { ok: true, path: t.answer.filePath });
  assert.strictEqual(t.over, t.opened[0]);
  assert.strictEqual(fs.readFileSync(t.answer.filePath, 'utf8'), 'hello');
});
test('files to attach come back with their size and content; over 2 MB is refused by name', async () => {
  const t = start(), pick = () => t.ask('winlink-pick-attachments');
  assert.deepStrictEqual(await pick(), { ok: false, canceled: true });
  assert.strictEqual(t.over, t.mainWin);
  t.mod.open();
  const small = path.join(dir, 'small.txt'), big = path.join(dir, 'big.bin');
  fs.writeFileSync(small, 'abc'); fs.writeFileSync(big, Buffer.alloc(2 * 1024 * 1024 + 1));
  t.answer = { filePaths: [small] };
  assert.deepStrictEqual(await pick(), { ok: true, files: [{ name: 'small.txt', size: 3, dataBase64: 'YWJj' }] });
  assert.strictEqual(t.over, t.opened[0], 'over its own window when that is open');
  const whole = path.join(dir, 'whole.bin');
  fs.writeFileSync(whole, Buffer.alloc(2 * 1024 * 1024)); // exactly 2 MB still goes
  t.answer = { filePaths: [whole] };
  assert.strictEqual((await pick()).files[0].size, 2 * 1024 * 1024);
  t.answer = { filePaths: [small, big] };
  const r = await pick();
  assert.ok(!r.ok && !r.files && /^big\.bin is 2\.0 MB/.test(r.error), JSON.stringify(r));
});

const settingsOwner = (s) => { const o = ownedValue(null); o.set(s); return o; };
test('folders: list refreshes the folder asked for (an unknown one is the Inbox); move and delete reach their rules', async () => {
  const t = ipc(), asked = [];
  require('../main/winlink-folders')({
    ipcMain: t.ipcMain, patOwner: ownedValue(null), settingsOwner: settingsOwner({}), winlinkPaths: () => ({ mbox: dir }), winlinkLog() {},
    winlinkState: { list: (b) => ['mail of ' + b] }, winlinkPushMailbox() {}, winlinkRefreshMailboxes: async (b) => { asked.push(b); }, winlinkPush() {},
  }).register();
  assert.deepStrictEqual(t.names(), ['winlink-cmd-delete', 'winlink-cmd-list', 'winlink-cmd-move']);
  assert.deepStrictEqual(await t.ask('winlink-cmd-list', 'sent'), { ok: true, box: 'sent', messages: ['mail of sent'] });
  assert.deepStrictEqual(await t.ask('winlink-cmd-list', '../x'), { ok: true, box: 'in', messages: ['mail of in'] });
  assert.deepStrictEqual(asked, [['sent'], ['in']]);
  assert.match((await t.ask('winlink-cmd-delete', { box: 'nowhere', mid: 'M1' })).error, /no such folder/);
  assert.match((await t.ask('winlink-cmd-delete', { box: 'in', mid: '../M1' })).error, /not a message id/);
  assert.strictEqual((await t.ask('winlink-cmd-delete', { box: 'in', mid: 'ABCDEFGHIJKL' })).error, 'Pat is not running');
  assert.match((await t.ask('winlink-cmd-move', { box: 'in', mid: 'ABCDEFGHIJKL', to: 'out' })).error, /cannot be moved/);
  assert.strictEqual((await t.ask('winlink-cmd-move', { box: 'in', mid: 'ABCDEFGHIJKL', to: 'archive' })).error, 'Pat is not running');
});
test('catalog and gateways: each message is answered by its own rule', async () => {
  const t = ipc(), settings = { winlinkFavourites: [] };
  require('../main/winlink-catalog')({
    ipcMain: t.ipcMain, settingsOwner: settingsOwner(settings), patOwner: ownedValue(null), app: { getPath: () => dir }, winlinkMailboxDir: () => dir, fs,
    _writeJsonAtomic: never('a write'), _settingsWriteStatus: {}, saveSettings() {}, winlinkState: { list: () => [] }, winlinkPopoutSend() {}, winlinkPush() {},
    winlinkSend: never('a message'), winlinkLog() {},
  }).register();
  require('../main/winlink-gateways')({
    ipcMain: t.ipcMain, patOwner: ownedValue(null), patCodesOwner: ownedValue(null), settingsOwner: settingsOwner(settings), winlinkLog() {}, saveSettings() {},
    winlinkReachOpts: () => ({}), winlinkState: { list: () => [] }, _voacapService: null, winlinkPaths: () => ({ eventLog: path.join(dir, 'none.json') }),
  }).register();
  assert.deepStrictEqual(t.names(), ['winlink-catalog-get', 'winlink-catalog-offer', 'winlink-catalog-request', 'winlink-catalog-request-list', 'winlink-catalog-star', 'winlink-cmd-gateways', 'winlink-cmd-history']);
  assert.strictEqual(typeof t.ask('winlink-catalog-get'), 'object');
  assert.strictEqual((await t.ask('winlink-catalog-request-list', true)).error, 'Pat is not running');
  const noCall = await t.ask('winlink-catalog-request', ['X']);
  assert.ok(!noCall.ok && noCall.messages === 0);
  assert.strictEqual(t.ask('winlink-catalog-star', { id: 'not one', on: true }).error, 'Unknown item');
  assert.strictEqual((await t.ask('winlink-catalog-offer', true)).ok, false);
  assert.deepStrictEqual(await t.ask('winlink-cmd-history'), { ok: true, gateways: [] });
  assert.strictEqual((await t.ask('winlink-cmd-gateways')).ok, false, 'no Pat, no list');
});
test('VARA: Test uses what is typed, else what is saved, and says what it found', async () => {
  const t = ipc(), heard = [], saved = settingsOwner({ winlinkVaraHost: 'bad host:1' });
  const server = net.createServer((c) => { c.on('error', () => {}); c.on('data', (d) => { heard.push(String(d)); c.write('VERSION 4.9.1\r'); }); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const port = server.address().port;
  require('../main/winlink-vara')({
    ipcMain: t.ipcMain, settingsOwner: saved, saveSettings: never('a save'), winlinkActiveRig: () => null, _findBinary: () => ({ found: false, path: '' }),
    findArdop: () => null, winlinkAutoAudio: never('a sound search'), listArdopDevices: async () => ({ ok: true, devices: ['a sound card'] }), winlinkLog() {}, winlinkVaraReady: never('VARA'), winlinkPush() {},
  }).register();
  assert.deepStrictEqual(t.names(), ['winlink-list-ardop-devices', 'winlink-vara-find', 'winlink-vara-setup']);
  const r = await t.ask('winlink-vara-find', { kind: 'fm', host: '127.0.0.1', port: String(port) });
  assert.deepStrictEqual([r.kind, r.host, r.port, r.running, r.version], ['fm', '127.0.0.1', port, true, '4.9.1']);
  assert.deepStrictEqual(heard, ['VERSION\r'], 'asked its version, nothing else');
  saved.set({ winlinkVaraHost: 'localhost', winlinkVaraPort: String(port), winlinkVaraFmHost: '127.0.0.1', winlinkVaraFmPort: port });
  const hf = await t.ask('winlink-vara-find', {}), fm = await t.ask('winlink-vara-find', { kind: 'fm' });
  assert.deepStrictEqual([hf.kind, hf.host, hf.port], ['hf', 'localhost', port], 'nothing typed: what is saved');
  assert.deepStrictEqual([fm.kind, fm.host, fm.port, fm.running], ['fm', '127.0.0.1', port, true]);
  const cards = await t.ask('winlink-list-ardop-devices');
  if (require('../lib/ardop-process').ardopSupported(process.platform)) assert.deepStrictEqual(cards, { ok: true, devices: ['a sound card'] });
  else assert.match(cards.error, /not available on this system/);
  server.close();
  const bad = await t.ask('winlink-vara-find', { host: 'pc:8300' });
  assert.ok(!bad.ok && bad.kind === 'hf' && /has a port in it/.test(bad.text));
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message).slice(0, 700)); }
  }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
