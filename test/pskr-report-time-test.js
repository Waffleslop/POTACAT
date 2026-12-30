#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// #1246: PSKReporter reports carry the time the signal was on the air, not
// the time the decode finished. Run: node test/pskr-report-time-test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { wsprReportTimeSec, slotReportTimeSec } = require('../lib/pskr-report-time');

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

t('FT8: a 14:06:15 slot decoded at 14:06:31 is reported at 14:06:15', () => {
  assert.strictEqual(slotReportTimeSec(at(14, 6, 15), at(14, 6, 31)), at(14, 6, 15) / 1000);
});
t('FT4: slot start with milliseconds rounds down to the second', () => {
  assert.strictEqual(slotReportTimeSec(at(14, 6, 7) + 500, at(14, 6, 16)), at(14, 6, 7) / 1000);
});
t('FT8: slot unknown falls back to the clock at arrival', () => {
  assert.strictEqual(slotReportTimeSec(null, at(14, 6, 31)), at(14, 6, 31) / 1000);
});

const main = readSrc(path.join(__dirname, '..', 'main.js'));
t('main.js: WSPR reports are stamped with the window start', () => {
  const i = main.indexOf('function pskrQueueWsprSpots(');
  assert.ok(i > 0, 'pskrQueueWsprSpots not found');
  const body = main.slice(i, main.indexOf('\n}\n', i));
  assert.ok(/wsprReportTimeSec\(periodStartMs/.test(body), 'WSPR report time must come from wsprReportTimeSec(periodStartMs, ...)');
  assert.ok(/pskrQueueWsprSpots\(spots, data\.periodStartMs\)/.test(main), 'the wspr-spots handler must pass data.periodStartMs');
});
t('main.js: FT8/FT4 reports are stamped with the slot start', () => {
  const i = main.indexOf('function pskrQueueDecodes(');
  assert.ok(i > 0, 'pskrQueueDecodes not found');
  const body = main.slice(i, main.indexOf('\n}\n', i));
  assert.ok(/slotReportTimeSec\(data\.periodStartMs/.test(body), 'FT8/FT4 report time must come from slotReportTimeSec(data.periodStartMs, ...)');
});

console.log(`\npskr-report-time: ${pass} passed`);
