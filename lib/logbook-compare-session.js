'use strict';

const { Worker } = require('node:worker_threads');
const { randomUUID } = require('node:crypto');

// One snapshot per main window. IPC is serialized by the backup handler,
// but starting a comparison returns immediately so the user can cancel.
function startComparison({ file, root, id, profile }, sender) {
  const token = randomUUID();
  const worker = new Worker(require.resolve('./logbook-compare-worker'), { workerData: { file, root, id, profile } });
  let status = { stage: 'Starting comparison', count: 0 };
  let baseline;
  let pending, closing = false;
  function close() {
    closing = true;
    baseline = undefined;
    sender.removeListener?.('destroyed', close);
    sender.removeListener?.('did-start-loading', close);
    if (!pending) worker.terminate();
  }
  sender.once?.('destroyed', close);
  sender.once?.('did-start-loading', close);
  worker.on('message', data => {
    if (pending) {
      pending(data);
      pending = null;
      if (closing) close();
    } else {
      // The renderer gets a token and counts. Keep write preconditions here.
      if (data.baseline && !closing) baseline = Object.freeze(data.baseline);
      delete data.baseline;
      status = data;
      if (data.error) close();
    }
  });
  function failed(err) {
    status = { error: err.message };
    pending?.(status);
    pending = null;
    close();
  }
  worker.on('error', failed);
  worker.on('exit', () => { if (!closing) failed(new Error('Comparison stopped. Please try again.')); });
  function request(data) {
    if (closing || !status.counts || pending) throw new Error('Comparison unavailable. Compare again.');
    return new Promise(resolve => {
      worker.postMessage(data);
      pending = resolve;
    });
  }
  return { file, root, profile, token, close, request, status: () => status, baseline: () => baseline };
}

module.exports = { startComparison };
