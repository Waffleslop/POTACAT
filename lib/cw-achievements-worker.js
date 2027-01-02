'use strict';

const { parentPort, workerData } = require('worker_threads');
const { readLog } = require('./qso-log');
const { readSettingsFile, writeSettingsFile } = require('./settings-file');
const { CwIndex, catalog } = require('./cw-achievements');

const { operator, logPath, statePath, allowUnmarked } = workerData;
const saved = readSettingsFile(statePath);
if (!saved.data && saved.status !== 'missing') throw new Error('Cannot read achievement history');
let state = saved.data || { history: {}, pins: [], hidden: false, notifications: false };
let index;

function processRequest(request) {
  const next = structuredClone(state);
  const goal = catalog.find(item => item.id === request.id);
  let notice = '';
  if (request.type === 'pin' && goal) {
    next.pins = next.pins.filter(id => id !== goal.id);
    if (request.value) next.pins.push(goal.id);
  } else if (request.type === 'note' && goal && next.history[goal.id]) {
    next.history[goal.id].note = String(request.value).slice(0, 2000);
  } else if (request.type === 'hidden' || request.type === 'notifications') {
    next[request.type] = Boolean(request.value);
  } else if (request.type === 'refresh' || request.type === 'append') {
    if (!index || request.type === 'refresh') {
      const rebuilt = new CwIndex(operator, allowUnmarked);
      rebuilt.add(readLog(logPath));
      index = rebuilt;
    } else {
      index.add(request.records);
    }
    const { count, contacts, earned } = index.evaluate(next.history);
    next.count = count;
    next.contacts = contacts;
    if (earned.length && next.notifications && !next.hidden && !request.silent) {
      notice = request.type === 'append' ? earned.join(' and ') + ' earned' :
        'CW history updated · ' + earned.length + ' new milestone' + (earned.length === 1 ? '' : 's');
    }
  }
  if (JSON.stringify(next) !== JSON.stringify(state)) writeSettingsFile(statePath, next);
  state = next;
  parentPort.postMessage({ ...state, operator, catalog, notice });
}

parentPort.on('message', processRequest);
processRequest({ type: 'refresh', silent: true });
