'use strict';

const path = require('path');
const { Worker } = require('worker_threads');
const log = require('../lib/qso-log');

module.exports = function registerAchievements({ ipcMain, getSettings, profileDir, getLogPath, getWin, listProfiles }) {
  const enabled = process.env.POTACAT_CW_ACHIEVEMENTS === '1';
  let worker;
  let context;
  let snapshot;
  let timer;

  function activeOperator() {
    const settings = getSettings();
    return String(settings.activeProfile || settings.myCallsign || '').trim().toUpperCase();
  }

  function publish(data) {
    snapshot = { ...data, notice: '' };
    const window = getWin();
    if (window && !window.isDestroyed()) window.webContents.send('cw-achievements-update', data);
  }

  function stop() {
    clearTimeout(timer);
    timer = null;
    if (worker) worker.terminate();
    worker = null;
    snapshot = null;
  }

  function failed(error) {
    stop();
    console.warn('[CW achievements]', error.message);
    publish({ error: 'Unable to update CW achievements. Retry to rebuild from your log.' });
  }

  function ensureWorker() {
    const operator = activeOperator();
    const logPath = path.resolve(getLogPath());
    if (!operator) {
      stop();
      context = null;
      return;
    }
    if (worker && operator === context.operator && logPath === context.logPath) return;
    stop();
    const directory = profileDir(operator);
    const allowUnmarked = path.dirname(logPath) === path.resolve(directory) && listProfiles().length === 1;
    context = { operator, logPath, allowUnmarked, statePath: path.join(directory, 'cw-achievements.json') };
    const current = new Worker(require.resolve('../lib/cw-achievements-worker.js'), { workerData: context });
    worker = current;
    current.on('message', data => {
      if (current === worker && operator === activeOperator() && logPath === path.resolve(getLogPath())) publish(data);
    });
    current.on('error', error => { if (current === worker) failed(error); });
    current.on('exit', () => { if (current === worker) failed(new Error('Worker stopped')); });
    current.unref();
  }

  function refresh(silent = false) {
    if (!enabled || !worker) return;
    if (timer && silent) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      try {
        const previous = worker;
        ensureWorker();
        if (worker && worker === previous) worker.postMessage({ type: 'refresh', silent });
      } catch (error) { failed(error); }
    }, 150);
  }

  ipcMain.handle('cw-achievements', (event, request = {}) => {
    if (!enabled || event.sender !== getWin()?.webContents) return null;
    try {
      ensureWorker();
      if (!worker) return null;
      if (request.type === 'read' && snapshot) refresh(true);
      if (request.operator === context.operator && ['pin', 'note', 'hidden', 'notifications'].includes(request.type)) {
        worker.postMessage({ type: request.type, id: request.id, value: request.value });
      }
      return snapshot || { pending: true };
    } catch (error) {
      failed(error);
      return snapshot;
    }
  });

  if (enabled) log.onCommitted((file, records) => {
    if (!context || path.resolve(file) !== context.logPath) return;
    setImmediate(() => {
      try {
        ensureWorker();
        if (context?.logPath !== path.resolve(file)) return;
        if (records?.length === 1 && !timer) worker.postMessage({ type: 'append', records });
        else refresh();
      } catch (error) { failed(error); }
    });
  });
  return { refresh };
};
