'use strict';
const { readSrc } = require('./_src');
// #1239: "QSOs today" in the main toolbar, beside VFO. The same rules as
// ECHOCAT's header count (echocat src/utils/qsosToday.ts, its tests' cases),
// so the desktop and the phone show the same number for the same log.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const Q = require('../lib/qsos-today');
const { freqToBand } = require('../lib/bands');
const { recordMode } = require('../lib/adif-mode');

const DAY = '20261205';
const opts = { freqToBand, mode: recordMode };

test('today is the UTC date, whatever the local zone', () => {
  assert.strictEqual(Q.utcDateKey(Date.UTC(2026, 11, 5, 23, 59, 59)), '20261205');
  assert.strictEqual(Q.utcDateKey(Date.UTC(2026, 11, 6, 0, 0, 0)), '20261206');
  assert.strictEqual(Q.utcDateKey(Date.UTC(2026, 0, 1, 0, 0)), '20260101');
  assert.strictEqual(Q.dateInputValue('20261205'), '2026-12-05');
});

test('it starts over at 0000z', () => {
  assert.strictEqual(Q.msUntilUtcMidnight(Date.UTC(2026, 11, 5, 23, 59, 0)), 60000);
  assert.strictEqual(Q.msUntilUtcMidnight(Date.UTC(2026, 11, 5, 0, 0, 0)), 86400000);
  assert.strictEqual(Q.rolloverText(Date.UTC(2026, 11, 5, 18, 47, 0)), '5 h 13 m');
  assert.strictEqual(Q.rolloverText(Date.UTC(2026, 11, 5, 23, 48, 0)), '12 m');
  assert.strictEqual(Q.dateKeyLabel(DAY), '5 Dec 2026');
});

test('the toolbar count is every worked entry dated today, dupes and pre-launch contacts included', () => {
  const worked = new Map([
    ['K4SWL', [{ date: DAY }, { date: DAY }, { date: '20261204' }]],
    ['N4FFF', [{ date: DAY }]],
    ['OLD', [{ date: '20261204' }]],
  ]);
  assert.strictEqual(Q.countWorked(worked, DAY), 3);
  assert.strictEqual(Q.countWorked([...worked.entries()], DAY), 3, 'the IPC entries array counts the same');
  assert.strictEqual(Q.countWorked(new Map(), DAY), 0);
  assert.strictEqual(Q.countWorked(null, DAY), 0);
});

test('the panel totals match the phone: bands from FREQ, app mode names, newest first', () => {
  const log = [
    { CALL: 'K4SWL', QSO_DATE: DAY, TIME_ON: '1809', MODE: 'CW', BAND: '40M' },
    { CALL: 'N4FFF', QSO_DATE: DAY, TIME_ON: '1821', MODE: 'SSB', BAND: '20m' },
    { CALL: 'OLD', QSO_DATE: '20261204', TIME_ON: '2359', MODE: 'CW', BAND: '20m' },
    { CALL: 'KJ5LXP', QSO_DATE: DAY, TIME_ON: '184630', MODE: 'FT8', FREQ: '14.074', GRIDSQUARE: 'EM10ab' },
    { CALL: 'N8JMS', QSO_DATE: DAY, TIME_ON: '1838', MODE: 'SSTV', BAND: '20m', GRIDSQUARE: 'EN80' },
    { QSO_DATE: DAY, TIME_ON: '1900', MODE: 'CW', BAND: '20m' }, // no CALL: not a contact
  ];
  const recs = Q.todayRecords(log, DAY);
  assert.strictEqual(recs.length, 4);
  const s = Q.summarize(recs, DAY, opts);
  assert.strictEqual(s.total, 4);
  assert.deepStrictEqual(s.byBand, [{ label: '20m', count: 3 }, { label: '40m', count: 1 }]);
  assert.deepStrictEqual(s.byMode.map((t) => t.label).sort(), ['CW', 'FT8', 'SSB', 'SSTV']);
  assert.deepStrictEqual(s.latest[0], { time: '1846z', call: 'KJ5LXP', where: 'EM10', bandMode: '20m FT8' });
  assert.deepStrictEqual(s.latest.map((l) => l.call), ['KJ5LXP', 'N8JMS', 'N4FFF', 'K4SWL']);
});

test('park ref wins over grid in the latest list; mode reads the app name', () => {
  const s = Q.summarize(Q.todayRecords([{ CALL: 'w1aw', QSO_DATE: DAY, TIME_ON: '0102', MODE: 'MFSK', SUBMODE: 'JS8', BAND: '40m', SIG_INFO: 'US-0001', GRIDSQUARE: 'FN31' }], DAY), DAY, opts);
  assert.deepStrictEqual(s.latest[0], { time: '0102z', call: 'W1AW', where: 'US-0001', bandMode: '40m JS8' });
  assert.deepStrictEqual(s.byMode, [{ label: 'JS8', count: 1 }]);
});

test('an empty day is zero, not hidden', () => {
  const s = Q.summarize(Q.todayRecords([], DAY), DAY, opts);
  assert.strictEqual(s.total, 0);
  assert.deepStrictEqual(s.latest, []);
});

test('the number stays three characters wide until 1000; the spoken label says contact or contacts', () => {
  assert.strictEqual(Q.countText(0), '0');
  assert.strictEqual(Q.countText(999), '999');
  assert.strictEqual(Q.countText(1000), '999+');
  assert.strictEqual(Q.accessibleLabel(1), "1 contact today, UTC. Open today's log.");
  assert.strictEqual(Q.accessibleLabel(37), "37 contacts today, UTC. Open today's log.");
});

test('wiring: the main window loads the module and counts from the worked list it already refreshes', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.ok(html.includes('<script src="../lib/qsos-today.js"></script>'));
  const vfo = html.indexOf('id="vfo-popout-btn"');
  const label = html.indexOf('id="qsos-today"');
  assert.ok(vfo > 0 && label > vfo && label - vfo < 400, 'the label sits right after the VFO button');
  const app = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const onWorked = app.slice(app.indexOf('window.api.onWorkedQsos('), app.indexOf('window.api.onWorkedQsos(') + 400);
  assert.ok(onWorked.includes('updateQsosToday('), 'every worked-list refresh (log, edit, delete, import, sync) recounts');
  const main = readSrc(path.join(__dirname, '..', 'main.js'));
  assert.ok(main.includes("ipcMain.handle('qsos-today-summary'"));
  assert.ok(main.includes('QsosToday.summarize('));
});
