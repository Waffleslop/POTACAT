'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { compare } = require('./logbook-compare');

function fail(err) {
  parentPort.postMessage({ error: err.code === 'EEXIST' ? 'That file already exists. Choose a new filename.' : err.message });
}

compare(workerData, (stage, count) => parentPort.postMessage({ stage, count })).then(result => {
  parentPort.on('message', async ({ group, offset, candidate, indices, destination, selection, recover, fieldRequest }) => {
    try {
      if (fieldRequest) {
        parentPort.postMessage(result.fieldPlan(fieldRequest.index, fieldRequest.names, fieldRequest.replace));
      } else if (recover) {
        parentPort.postMessage({ additions: result.recoveryRows(indices) });
      } else if (selection !== undefined) {
        parentPort.postMessage({ plan: result.select(selection) });
      } else if (destination) {
        await result.exportSelected(indices, destination);
        parentPort.postMessage({ message: 'Exported ' + indices.length + ' backup contact(s) to ' + destination });
      } else parentPort.postMessage({ rows: result.page(group, offset, candidate) });
    } catch (err) { fail(err); }
  });
  parentPort.postMessage({ ...result.summary, baseline: result.baseline });
}, fail);
