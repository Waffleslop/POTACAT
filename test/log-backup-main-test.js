'use strict';
// main/log-backups.js over the real worker: what Settings > Logging > Log
// Backups shows, and that the program goes on without a backup (#1541).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, after } = require('node:test');
const Module = require('module');
const QsoLog = require('../lib/qso-log');
const LogKeep = require('../lib/log-keep');
const B = require('../lib/log-backup');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'log-backups-main-'));
const electron = { picked: [], opened: [], dialog: { showOpenDialog: async () => ({ canceled: !electron.picked.length, filePaths: electron.picked }) }, shell: { openPath: async (d) => { electron.opened.push(d); return ''; } } };
const load = Module._load;
Module._load = function (name, ...rest) { return name === 'electron' ? electron : load.call(this, name, ...rest); };
after(() => { Module._load = load; LogKeep.setKeeper(null); fs.rmSync(root, { recursive: true, force: true }); });
const contact = (i) => ({ CALL: 'K1TST', QSO_DATE: '20261231', TIME_ON: String(100000 + i).slice(-6), BAND: '20m', MODE: 'CW' });

let n = 0;
function app(settings = {}) {
  const dir = path.join(root, 'u' + (++n));
  fs.mkdirSync(dir);
  const logPath = path.join(dir, 'potacat_qso_log.adi');
  QsoLog.appendRecords(logPath, [contact(1), contact(2)]);
  const s = { logPath, dir, settings, said: [], saves: 0 };
  const win = { isDestroyed: () => false, webContents: {} };
  const backups = require('../main/log-backups')({
    app: { getPath: () => dir, whenReady: () => new Promise(() => {}) }, ipcMain: { handle: (name, fn) => { assert.equal(name, 'log-backups'); s.fn = fn; } },
    getSettings: () => settings, saveSettings: () => { s.saves++; }, getLogPath: () => logPath, sendCatLog: (t) => s.said.push(t), getWin: () => win, headless: false,
  });
  backups.start();
  s.ask = (action) => s.fn({ sender: win.webContents }, action);
  return s;
}

test('on by default, and Back up now', async () => {
  const s = app();
  const before = await s.ask('status');
  assert.equal(before.on, true);
  assert.equal(before.last, null);
  assert.equal(before.folder, B.folderFor(path.join(s.dir, 'log-backups'), s.logPath));
  const done = await s.ask('now');
  assert.equal(done.message, 'Backed up.');
  assert.equal(done.last.contacts, 2);
  assert.equal((await s.ask('now')).message, 'Nothing has changed since the last backup.');
  assert.equal(await s.fn({ sender: {} }, 'now'), null, 'another window is not answered');
});

test('switching off is remembered and stops the copies before changes', async () => {
  const s = app();
  assert.equal((await s.ask('off')).on, false);
  assert.equal(s.settings.logBackups, false);
  QsoLog.mutateLog(s.logPath, () => []);
  assert.deepEqual(LogKeep.leftBeside(s.logPath, fs.readdirSync(s.dir)), []);
  assert.equal((await s.ask('on')).on, true);
});

test('B: the chosen drive is unplugged: said in plain words, and the backup is made all the same', async () => {
  const s = app();
  const drive = path.join(root, 'usb');
  fs.mkdirSync(drive);
  electron.picked = [drive];
  const on = await s.ask('choose');
  assert.equal(on.folder, B.folderFor(path.join(drive, 'POTACAT Log Backups'), s.logPath));
  assert.equal(on.away, false);
  fs.renameSync(drive, drive + '-gone');
  QsoLog.appendRecords(s.logPath, [contact(3)]);
  const off = await s.ask('now');
  assert.equal(off.away, true);
  assert.equal(off.problem, '');
  assert.equal(off.last.contacts, 3);
  assert.ok(!fs.existsSync(drive));
  assert.ok(s.said.some((t) => /cannot be used/.test(t)));
  assert.equal((await s.ask('standard')).ownFolder, false);
  await s.ask('open');
  assert.equal(electron.opened.pop(), B.folderFor(path.join(s.dir, 'log-backups'), s.logPath));
});

test('a backup that fails is told, never thrown; the log goes on', async () => {
  const s = app();
  fs.writeFileSync(path.join(s.dir, 'log-backups'), 'a file in the way');
  const a = await s.ask('now');
  assert.match(a.problem, /a file with that name is in the way|drive|not allowed/);
  QsoLog.appendRecords(s.logPath, [contact(4)]);
  assert.equal(QsoLog.readLog(s.logPath).length, 3);
});

test('the words in Settings name real buttons', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const part = html.slice(html.indexOf('id="log-backups"'), html.indexOf('id="adif-import-btn"'));
  assert.match(part, /<strong>Import Log<\/strong> below/);
  assert.match(html, /id="adif-import-btn">Import Log</);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'main', 'log-import.js'), 'utf8'), /'gz'\]/);
});
