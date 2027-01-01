'use strict';
const { readSrc } = require('./_src');
// #1366: contacts already logged with the wrong country or state for
// W1AW/4AL-style calls. lib/slash-call-repair.js over the real country file.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require('../lib/slash-call-repair');
const QsoLog = require('../lib/qso-log');
const { loadCtyDat, resolveOperatingCall, resolveZones } = require('../lib/cty');
const { dxccCodeForEntity } = require('../lib/dxcc-codes');
const { rewriteAdifFile } = require('../lib/adif-writer');
const { parseAllRawQsos } = require('../lib/adif');

const db = loadCtyDat(path.join(__dirname, '..', 'assets', 'cty.dat'));
const ctx = { placeOf: (c) => resolveOperatingCall(c, db), zonesOf: (c) => resolveZones(c, db), dxccOf: dxccCodeForEntity };
const read = (f) => readSrc(path.join(__dirname, '..', f)).replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n    ' + (e.stack || e)); }
}
const US = { COUNTRY: 'United States', DXCC: '291', CONT: 'NA', CQZ: '5', ITUZ: '8' };
const at = { QSO_DATE: '20261225', TIME_ON: '152302', BAND: '20m' };

test('a wrong country is put right with its number, continent, zones and state', () => {
  const rec = { CALL: 'W1AW/9WI', ...at, COUNTRY: 'West Malaysia', DXCC: '299', CONT: 'AS', CQZ: '28', ITUZ: '54' };
  const d = R.decide(rec, ctx);
  assert.deepStrictEqual(d.set, { COUNTRY: 'United States', DXCC: '291', CONT: 'NA', STATE: 'WI', CQZ: '4', ITUZ: null }, 'Wisconsin is in two ITU zones: cleared');
  assert.deepStrictEqual(R.changeLines(rec, d.set), ['Country: West Malaysia to United States', 'State: blank to WI', 'CQ zone: 28 to 4', 'ITU zone: 54, cleared']);
  R.apply(rec, d.set);
  assert.ok(!('ITUZ' in rec) && rec.STATE === 'WI');
  assert.strictEqual(R.decide(rec, ctx), null, 'nothing left to do');
});

test('W1AW\'s own Connecticut and Newington go; a town the operator typed stays', () => {
  assert.deepStrictEqual(R.decide({ CALL: 'W1AW/0NE', ...US, STATE: 'CT', QTH: 'NEWINGTON', GRIDSQUARE: 'FN31pr' }, ctx).set,
    { STATE: 'NE', CQZ: '4', ITUZ: '7', QTH: null, GRIDSQUARE: null });
  assert.deepStrictEqual(R.decide({ CALL: 'W1AW/0NE', ...US, STATE: 'CT', QTH: 'Omaha', GRIDSQUARE: 'EN21' }, ctx).set, { STATE: 'NE', CQZ: '4', ITUZ: '7' });
});

test('W1AW/4 names no state: one outside the area is cleared, one inside it stays', () => {
  assert.strictEqual(R.decide({ CALL: 'W1AW/4', STATE: 'CT' }, ctx).set.STATE, null);
  assert.strictEqual(R.decide({ CALL: 'W1AW/4', STATE: 'GA' }, ctx), null);
  assert.strictEqual(R.decide({ CALL: 'W1AW/1', STATE: 'CT' }, ctx), null);
  assert.strictEqual(R.decide({ CALL: 'W1AW/4' }, ctx), null, 'never guessed');
});

test('a contact at a park is never changed, and is listed when park and call disagree', () => {
  const p = R.decide({ CALL: 'W1AW/4AL', ...US, STATE: 'MI', SIG: 'POTA', SIG_INFO: 'US-0346' }, ctx);
  assert.strictEqual(p.set, null);
  assert.strictEqual(p.left, 'logged at a park in MI, but the call says AL');
  assert.strictEqual(R.decide({ CALL: 'W1AW/7', STATE: 'DE', POTA_REF: 'US-4367' }, ctx).left, 'logged at a park in DE, but DE is not in call area 7');
  assert.strictEqual(R.decide({ CALL: 'W1AW/4AL', STATE: 'AL', SIG_INFO: 'US-1000' }, ctx), null);
  assert.ok(R.decide({ CALL: 'W1AW/0', STATE: 'CT', SIG_INFO: '\u2014' }, ctx).set, 'a lone dash is no park');
});

test('everyone else is left alone', () => {
  for (const r of [
    { CALL: 'W1AW', STATE: 'CT' }, { CALL: 'K1ABC/4', STATE: 'MA' }, { CALL: 'K1ABC/P', STATE: 'MA' }, { CALL: 'VE3/K1ABC', COUNTRY: 'Canada' },
    { CALL: 'KH6/K1ABC', COUNTRY: 'Hawaii' }, { CALL: 'W1AW/1VT', ...US, STATE: 'VT' }, { CALL: 'W1AW/1VT', COUNTRY: 'USA', STATE: 'VT' }, { CALL: '' }, {},
  ]) assert.strictEqual(R.decide(r, ctx), null, JSON.stringify(r));
});

test('through a real log file: only what was ticked, only if it still reads the same, and the rest untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-slash-'));
  const f = path.join(dir, 'log.adi');
  const base = [
    { CALL: 'W1AW/1VT', ...at, MODE: 'CW', ...US, STATE: 'CT', APP_POTACAT_UUID: 'u1', X_OWN_FIELD: 'kept' },
    { CALL: 'W1AW/3PA', ...at, MODE: 'CW', COUNTRY: 'China', DXCC: '318', APP_POTACAT_UUID: 'u2' },
    { CALL: 'W1AW/4NC', ...at, MODE: 'CW', ...US, STATE: 'CT', APP_POTACAT_UUID: 'u3' },
    { CALL: 'K1ABC', ...at, MODE: 'CW', STATE: 'MA', APP_POTACAT_UUID: 'u4' },
  ];
  rewriteAdifFile(f, base);
  const before = parseAllRawQsos(f);
  const p = R.preview(before, ctx, QsoLog.fingerprint);
  assert.deepStrictEqual(p.rows.map((r) => r.call), ['W1AW/1VT', 'W1AW/3PA', 'W1AW/4NC']);
  assert.strictEqual(p.rows[0].when, '2026-12-25 15:23, 20m');
  // the operator edits u2 after the preview, and unticks u3
  QsoLog.mutateLog(f, (qsos) => { qsos[1].COMMENT = 'edited since'; }, {});
  let changed = 0;
  const seen = [];
  QsoLog.mutateLog(f, (qsos) => { changed = R.applyPicked(qsos, [p.rows[0].id, p.rows[1].id], ctx, QsoLog.fingerprint); return changed ? undefined : false; }, { sink: (c) => seen.push(c) });
  const after = parseAllRawQsos(f);
  assert.strictEqual(changed, 1);
  assert.strictEqual(after[0].STATE, 'VT');
  assert.strictEqual(after[0].X_OWN_FIELD, 'kept');
  assert.strictEqual(after[1].COUNTRY, 'China');
  assert.strictEqual(after[2].STATE, 'CT');
  assert.deepStrictEqual(after[3], before[3]);
  assert.strictEqual(seen.length, 1, 'the cloud copy is told once');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a park in any program is a park, and a wrong country there is listed, not changed', () => {
  for (const f of ['LLOTA_REF', 'WWBOTA_REF', 'WWFF_REF', 'SOTA_REF']) assert.strictEqual(R.decide({ CALL: 'W1AW/4AL', ...US, STATE: 'CT', [f]: 'X-1' }, ctx).set, null, f);
  const wm = { COUNTRY: 'West Malaysia', DXCC: '299', SIG_INFO: 'US-1000' };
  assert.strictEqual(R.decide({ CALL: 'W1AW/9WI', ...wm }, ctx).left, 'the country is West Malaysia, but the call is in United States');
  assert.strictEqual(R.decide({ CALL: 'W1AW/9WI', ...wm, STATE: 'WI' }, ctx).left, 'the country is West Malaysia, but the call is in United States');
  assert.strictEqual(R.preview([{ CALL: 'W1AW/4AL', ...US, STATE: 'MI', LLOTA_REF: 'US-L1' }], ctx, QsoLog.fingerprint).left[0].ref, 'US-L1');
});

test('one of two identical contacts can be unticked', () => {
  const twin = () => ({ CALL: 'W1AW/1VT', ...at, MODE: 'CW', ...US, STATE: 'CT' });
  const recs = [twin(), twin()];
  const p = R.preview(recs, ctx, QsoLog.fingerprint);
  assert.notStrictEqual(p.rows[0].id, p.rows[1].id);
  assert.strictEqual(R.applyPicked(recs, [p.rows[1].id], ctx, QsoLog.fingerprint), 1);
  assert.deepStrictEqual(recs.map((r) => r.STATE), ['CT', 'VT']);
});

test('wiring: backed up before the write, through lib/qso-log.js, nothing written by the preview', () => {
  const main = read('main.js');
  const pre = main.slice(main.indexOf("ipcMain.handle('slash-repair-preview'"), main.indexOf("ipcMain.handle('slash-repair-apply'"));
  assert.ok(pre && !/mutateLog|copyFile|writeFile/.test(pre));
  const ap = main.slice(main.indexOf("ipcMain.handle('slash-repair-apply'"), main.indexOf("ipcMain.handle('slash-repair-apply'") + 1800);
  const copy = ap.indexOf('fs.copyFileSync(logPath, backup'), write = ap.indexOf('QsoLog.mutateLog(logPath');
  assert.ok(copy > 0 && write > copy, 'copy first');
  assert.ok(/catch \(err\) \{ return \{ ok: false, error: 'Nothing was changed/.test(ap), 'no copy, no change');
  assert.ok(/slashRepairSeen\.key !== key/.test(pre), 'an unchanged log is not read again on every redraw');
  const html = read('renderer/index.html');
  assert.ok(html.includes('id="slash-repair-dialog"') && html.includes('<script src="slash-repair.js"></script>'));
  assert.ok(!/innerHTML/.test(read('renderer/slash-repair.js')), 'log text is set as text');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
