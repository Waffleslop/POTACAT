#!/usr/bin/env node
'use strict';
// #1246: PSKReporter reports carry the time the signal was on the air, not
// the time the decode finished. Run: node test/pskr-report-time-test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { wsprReportTimeSec } = require('../lib/pskr-report-time');

let pass = 0;
function t(name, fn) { fn(); pass++; console.log('  ok  ' + name); }

const at = (hh, mm, ss) => Date.UTC(2026, 11, 9, hh, mm, ss);

t('WSPR: a 14:06 window decoded at 14:07:52 is reported at 14:06:00', () => {
  assert.strictEqual(wsprReportTimeSec(at(14, 6, 0), at(14, 7, 52)), at(14, 6, 0) / 1000);
});
t('WSPR: a decode that lands after the next window began keeps its own window', () => {
  assert.strictEqual(wsprReportTimeSec(at(14, 6, 0), at(14, 8, 30)), at(14, 6, 0) / 1000);
});
t('WSPR: window unknown falls back to the window before the one now running', () => {
  assert.strictEqual(wsprReportTimeSec(null, at(14, 8, 40)), at(14, 6, 0) / 1000);
});

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
t('main.js: WSPR reports are stamped with the window start', () => {
  const i = main.indexOf('function pskrQueueWsprSpots(');
  assert.ok(i > 0, 'pskrQueueWsprSpots not found');
  const body = main.slice(i, main.indexOf('\n}\n', i));
  assert.ok(/wsprReportTimeSec\(periodStartMs/.test(body), 'WSPR report time must come from wsprReportTimeSec(periodStartMs, ...)');
  assert.ok(/pskrQueueWsprSpots\(spots, data\.periodStartMs\)/.test(main), 'the wspr-spots handler must pass data.periodStartMs');
});

console.log(`\npskr-report-time: ${pass} passed`);
