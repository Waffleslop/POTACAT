'use strict';
// One log backup, off the main thread (lib/log-backup.js). Started for the job and gone after it.
const { parentPort, workerData } = require('worker_threads');
const { runJob } = require('./log-backup');

parentPort.postMessage(runJob(workerData.job, new Int32Array(workerData.gate)));
