'use strict';
// Automatic backups of the QSO log (#1541): when one is made, and the row in
// Settings > Logging. The file work is lib/log-backup.js in a worker, so the
// decoder and the CW timing never wait for it. Nothing here is on the way of a
// saved contact, a delete, an import or a Cloud sync: they do not know of it.
const path = require('path');
const fsp = require('fs').promises;
const { Worker } = require('worker_threads');
const LogKeep = require('../lib/log-keep');
const QsoLog = require('../lib/qso-log');
const OpenFolder = require('../lib/open-folder');
const { LIMITS, STATE, folderFor } = require('../lib/log-backup');

const FIRST_MS = 60 * 1000; // after the start has settled
const EVERY_MS = 60 * 60 * 1000;
const BUSY_MS = 5 * 60 * 1000; // the log was being rewritten: try again
const DAY_MS = 24 * EVERY_MS;
const ANSWER_MS = 4000; // a folder on a drive that does not answer
const FOLDER = 'POTACAT Log Backups';

module.exports = function startLogBackups({ app, ipcMain, getSettings, saveSettings, getLogPath, sendCatLog, getWin, headless }) {
  const jobs = []; // { job, done }
  let started = false; // nothing runs in the first minute, unless the operator asks
  let working = false;
  let problem = ''; // the last backup that failed, in plain words
  let away = false; // the chosen folder could not be used
  let told = false; // one notice per run

  const isOn = () => !!getSettings() && getSettings().logBackups !== false;
  const standard = () => path.join(app.getPath('userData'), 'log-backups');
  const chosen = () => { const f = getSettings().logBackupFolder; return typeof f === 'string' && path.isAbsolute(f) ? f : ''; };
  const inTime = (p) => Promise.race([p, new Promise((_r, no) => { setTimeout(() => no(new Error('no answer')), ANSWER_MS); })]);

  function next() {
    if (!started || working || !jobs.length) return;
    working = true;
    const { job, done } = jobs.shift();
    let answer = { result: 'failed', error: 'The backup stopped' };
    let worker;
    const finish = () => {
      LogKeep.readerGone();
      working = false;
      try { heard(job, answer); done(answer); } finally { next(); }
    };
    try {
      job.waiting = jobs.map((j) => j.job.kept && j.job.kept.file).filter(Boolean);
      worker = new Worker(require.resolve('../lib/log-backup-worker.js'), { workerData: { job, gate: LogKeep.gate.buffer } });
    } catch (err) { answer.error = err.message; finish(); return; }
    worker.on('message', (m) => { answer = m; });
    worker.on('error', (err) => { answer = { result: 'failed', error: err.message }; });
    worker.on('exit', finish);
    worker.unref();
  }
  function add(logPath, kept) {
    return new Promise((done) => {
      jobs.push({ job: { logPath, kept, standard: standard(), chosen: chosen(), now: Date.now() }, done });
      next();
    });
  }

  /** What a backup's answer means for the operator. */
  function heard(job, a) {
    if (a.result === 'nothing' || a.result === 'busy') return;
    if (a.result === 'gone') { sendCatLog('[Log backup] No copy from before this change: the log was written over in place.'); return; }
    if (a.missing && !away) sendCatLog(`[Log backup] The backup folder ${job.chosen} cannot be used. Backups go to ${standard()} until it is back.`);
    if (!a.missing && away) sendCatLog('[Log backup] The backup folder is back.');
    away = !!a.missing;
    if (a.result === 'saved') sendCatLog(`[Log backup] ${a.contacts} contacts saved to ${path.join(a.dir, a.name)}`);
    if (a.result !== 'failed') { problem = ''; return; }
    const why = OpenFolder.reasonFor({ code: a.code, message: a.error });
    if (why !== problem) sendCatLog(`[Log backup] WARNING: no backup made: ${why}. Contacts are still saved in the log.`);
    problem = why;
    lastGood(job.logPath).then((last) => { if (!last || Date.now() - last.when > DAY_MS) notice(); }).catch(() => {});
  }
  function notice() {
    if (told || headless || getSettings().notifyPopup === false) return;
    told = true;
    try {
      const { Notification } = require('electron');
      if (Notification.isSupported()) new Notification({ title: 'POTACAT could not back up your log', body: 'Your contacts are still saved. See Settings, Logging, Log Backups.', silent: true }).show();
    } catch { /* no notices here */ }
  }

  /** The newest copy of this log, from whichever folder has it. */
  async function lastGood(logPath) {
    const found = await Promise.all([chosen(), standard()].filter(Boolean).map((root) =>
      inTime(fsp.readFile(path.join(folderFor(root, logPath), STATE), 'utf8')).then(JSON.parse).catch(() => null)));
    return found.filter((s) => s && s.when).sort((a, b) => b.when - a.when)[0] || null;
  }

  async function check() {
    if (!isOn()) return;
    const active = getLogPath();
    for (const log of new Set([active, ...QsoLog.knownLogs()].map((p) => path.resolve(p)))) {
      if (jobs.some((j) => !j.job.kept && j.job.logPath === log)) continue; // a slow drive: one is waiting already
      const a = await add(log);
      if (a.result === 'busy') setTimeout(() => { if (isOn()) add(log); }, BUSY_MS).unref();
    }
  }
  function applySwitch() { LogKeep.setKeeper(isOn() ? (kept) => { add(path.resolve(kept.logPath), kept); } : null); }

  /** Called once by main.js. */
  function start() {
    app.whenReady().then(() => {
      setTimeout(applySwitch, 1000).unref(); // the settings are loaded by then; copies made now wait their turn
      setTimeout(() => { started = true; next(); check(); }, FIRST_MS).unref();
      setInterval(check, EVERY_MS).unref();
    });
  }

  // --- Settings > Logging > Log Backups ---
  async function status(message) {
    const last = await lastGood(getLogPath());
    return {
      on: isOn(), folder: folderFor(chosen() || standard(), getLogPath()), ownFolder: !!chosen(), away, standard: folderFor(standard(), getLogPath()), problem, message: message || '',
      last: last ? { when: last.when, contacts: last.contacts } : null, days: LIMITS.days, limitMb: LIMITS.maxBytes / 1e6,
    };
  }
  async function backUpNow() {
    started = true;
    const a = await add(path.resolve(getLogPath()));
    if (a.result === 'saved') return 'Backed up.';
    if (a.result === 'unchanged') return 'Nothing has changed since the last backup.';
    if (a.result === 'nothing') return 'There are no contacts in the log yet.';
    if (a.result === 'busy') return 'The log is in use. Try again in a minute.';
    return ''; // status() carries the problem
  }
  async function chooseFolder() {
    const { dialog } = require('electron');
    const r = await dialog.showOpenDialog(getWin(), { title: 'Choose where to keep log backups', properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths.length) return '';
    // A folder of our own inside it: an unplugged drive's empty mount point is then not taken for the drive.
    const picked = r.filePaths[0];
    const folder = path.basename(picked) === FOLDER ? picked : path.join(picked, FOLDER);
    try { await inTime(fsp.mkdir(folder, { recursive: true })); } catch (err) { return `That folder cannot be used: ${OpenFolder.reasonFor(err)}.`; }
    getSettings().logBackupFolder = folder;
    saveSettings(getSettings());
    return backUpNow();
  }
  async function act(action) {
    if (action === 'on' || action === 'off') {
      getSettings().logBackups = action === 'on';
      saveSettings(getSettings());
      applySwitch();
      return action === 'on' ? backUpNow() : '';
    }
    if (action === 'now') return backUpNow();
    if (action === 'choose') return chooseFolder();
    if (action === 'standard') {
      getSettings().logBackupFolder = '';
      saveSettings(getSettings());
      return backUpNow();
    }
    if (action === 'open') {
      const root = chosen() && !away ? chosen() : standard();
      const r = await OpenFolder.openFolder(folderFor(root, getLogPath()), { fsp, shell: require('electron').shell, label: 'backup folder' });
      return r.ok ? '' : r.error;
    }
    return '';
  }
  ipcMain.handle('log-backups', async (event, action) => {
    const win = getWin();
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return null;
    return status(await act(action));
  });

  return { start };
};
