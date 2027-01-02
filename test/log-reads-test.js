#!/usr/bin/env node
'use strict';
// main/log-reads.js: every answer, from a log in a folder of the test's own.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ownedValue } = require('../lib/owned-value');
const QsosToday = require('../lib/qsos-today');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-log-reads-'));
let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message).slice(0, 700)); }
}

const record = (q) => Object.entries(q).map(([k, v]) => `<${k}:${String(v).length}>${v}`).join(' ') + ' <EOR>\n';
const log = (name, qsos) => { const f = path.join(dir, name); fs.writeFileSync(f, 'test\n<EOH>\n' + qsos.map(record).join('')); return f; };
const qso = (CALL, MODE, more) => ({ CALL, QSO_DATE: '20260704', TIME_ON: '120000', BAND: '20m', FREQ: '14.074', MODE, ...more });

const t = { asks: {}, file: path.join(dir, 'none.adi'), cty: ownedValue(null) };
require('../main/log-reads')({
  ipcMain: { handle: (ch, fn) => { assert.ok(!t.asks[ch], ch + ' twice'); t.asks[ch] = fn; } },
  ctyOwner: t.cty, qsoLogPath: () => t.file,
  resolveCallsign: (c, db) => db[c] || null, getCallAreaCoords: (c, name) => (name === 'Big' ? { lat: 1, lon: 2 } : null),
  callZonesOf: (call) => (call === 'W1AW' ? { cqZone: 5, ituZone: 8 } : undefined), streakForPanel: () => 'the streak',
}).register();
const ask = (ch, ...a) => t.asks[ch]({}, ...a);

test('no log yet: nothing, and no error', () => {
  assert.deepStrictEqual(ask('get-qso-counts'), { total: 0, ssb: 0, cw: 0, digital: 0, sstv: 0, other: 0, logPath: t.file });
  assert.deepStrictEqual([ask('get-recent-qsos'), ask('get-all-qsos')], [[], []]);
  const today = ask('qsos-today-summary');
  assert.deepStrictEqual([today.total, today.streak], [0, 'the streak']);
});
test('a log that cannot be read: nothing, and no error', () => {
  t.file = dir;
  const was = console.error; console.error = () => {};
  try {
    assert.strictEqual(ask('get-qso-counts').total, 0);
    assert.deepStrictEqual([ask('get-recent-qsos'), ask('get-all-qsos'), ask('qsos-today-summary').total], [[], [], 0]);
  } finally { console.error = was; }
});
test('counts per mode: the submode decides; the log in use now is the one read', () => {
  t.file = log('modes.adi', [qso('A1A', 'CW'), qso('A1B', 'USB'), qso('A1C', 'SSB'), qso('A1D', 'MFSK', { SUBMODE: 'FT4' }), qso('A1E', 'FT8'), qso('A1F', 'SSTV'), qso('A1G', 'ODD'),
    qso('A2A', 'DATA', { SUBMODE: 'CW' }), qso('A2B', 'am'), qso('A2C', 'FM'), qso('A2D', 'JT65'),
    { CALL: 'A1H', QSO_DATE: '20260704', TIME_ON: '120000' }]);
  const before = fs.readFileSync(t.file, 'utf8');
  assert.deepStrictEqual(ask('get-qso-counts'), { total: 12, ssb: 4, cw: 2, digital: 3, sstv: 1, other: 2, logPath: t.file });
  assert.strictEqual(fs.readFileSync(t.file, 'utf8'), before, 'reading changes nothing');
});
test('the last ten, newest first, whatever their order in the file', () => {
  t.file = log('recent.adi', Array.from({ length: 12 }, (_, i) => qso('A' + i, 'CW', { TIME_ON: String(100000 + ((i * 5) % 12) * 100), RST_SENT: '599', COMMENT: 'n' + i })));
  const r = ask('get-recent-qsos');
  assert.strictEqual(r.length, 10);
  assert.deepStrictEqual(r.map((q) => q.timeOn), r.map((q) => q.timeOn).sort().reverse());
  assert.strictEqual(r[0].timeOn, '101100');
  assert.deepStrictEqual([r[0].band, r[0].mode, r[0].freq, r[0].rstSent], ['20m', 'CW', '14.074', '599']);
  t.file = log('days.adi', [qso('OLDLATE', 'CW', { QSO_DATE: '20260703', TIME_ON: '235900' }), qso('NEWEARLY', 'CW', { QSO_DATE: '20260704', TIME_ON: '000100' })]);
  assert.deepStrictEqual(ask('get-recent-qsos').map((q) => q.call), ['NEWEARLY', 'OLDLATE'], 'the day counts before the time');
  assert.deepStrictEqual(Object.keys(r[0]), ['call', 'qsoDate', 'timeOn', 'band', 'mode', 'freq', 'rstSent', 'rstRcvd', 'comment']);
});
test('all contacts carry their place in the file and their zones; the file is not touched', () => {
  t.file = log('all.adi', [qso('W1AW', 'CW'), qso('K1ABC', 'SSB')]);
  const before = fs.readFileSync(t.file, 'utf8'), all = ask('get-all-qsos');
  assert.deepStrictEqual(all.map((q) => [q.idx, q.CALL]), [[0, 'W1AW'], [1, 'K1ABC']]);
  assert.deepStrictEqual([all[0]._cqz, all[0]._ituz, all[1]._cqz], ['5', '8', undefined]);
  assert.strictEqual(fs.readFileSync(t.file, 'utf8'), before);
});
test('today: only contacts of this UTC day, by the mode people know, with the streak', () => {
  const key = () => QsosToday.utcDateKey(Date.now());
  let day, r;
  do { // once more when UTC midnight falls between
    day = key();
    t.file = log('today.adi', [qso('OLD', 'CW', { QSO_DATE: '20200101' }), qso('N1', 'MFSK', { SUBMODE: 'FT4', QSO_DATE: day.replace(/-/g, ''), BAND: '' })]);
    r = ask('qsos-today-summary');
  } while (key() !== day);
  assert.deepStrictEqual([r.total, r.latest[0].call, r.latest[0].bandMode, r.streak], [1, 'N1', '20m FT4', 'the streak']);
});
test('where calls are: nothing before the country file is in; the call area for a large country', () => {
  assert.deepStrictEqual(ask('resolve-callsign-locations', ['X1']), {});
  t.cty.set({ X1: { lat: 10, lon: 20, name: 'Small', continent: 'EU' }, X2: { lat: 30, lon: 40, name: 'Big' }, X3: { name: 'Nowhere' } });
  assert.deepStrictEqual(ask('resolve-callsign-locations', 'X1'), {});
  assert.deepStrictEqual(ask('resolve-callsign-locations', ['X1', 'X2', 'X3', 'X4']), {
    X1: { lat: 10, lon: 20, name: 'Small', continent: 'EU' }, X2: { lat: 1, lon: 2, name: 'Big', continent: '' },
  });
});

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
