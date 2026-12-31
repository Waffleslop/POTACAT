#!/usr/bin/env node
'use strict';
// A contact made from the operator's other POTACAT counts as worked at the
// shack (#1364): D/G/C tags, Hunt, Run and the worked-before warning.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { readSrc } = require('./_src');
const { RemoteWorked, MAX_ENTRIES } = require('../lib/remote-worked');
const WorkedBefore = require('../lib/worked-before');
const { normalizeMode, parseWorkedQsos } = require('../lib/adif');
const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
const queue = [];
const test = (name, fn) => queue.push([name, fn]);
function fnSrc(head) {
  const a = main.indexOf(head);
  assert.ok(a >= 0, head);
  return main.slice(a, main.indexOf('\n}\n', a) + 3);
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-worked-'));
let n = 0;
const file = () => path.join(dir, `w${++n}.jsonl`);
const QSO = { callsign: 'k1abc', band: '20m', mode: 'FT8', qsoDate: '20261229', gridsquare: 'FN42aa' };

test('kept across a restart, per station callsign, once per contact', () => {
  const f = file();
  const w = new RemoteWorked(f);
  w.add(QSO, 'K3SBP', 'FT8'); w.add(QSO, 'K3SBP', 'FT8');
  const again = new RemoteWorked(f);
  assert.deepStrictEqual(again.entriesFor('K1ABC', 'k3sbp'), [{ station: 'K3SBP', call: 'K1ABC', band: '20M', mode: 'FT8', date: '20261229', ref: '', grid: 'FN42' }]);
  assert.strictEqual(again.entriesFor('K1ABC', 'W1AW').length, 0, 'another operator profile');
  assert.strictEqual(again.add({}, 'K3SBP', 'FT8'), null);
  assert.strictEqual(again.add(QSO, '', 'FT8'), null);
});

test('a line cut short by a crash loses only itself; the file stays bounded', () => {
  const f = file();
  new RemoteWorked(f).add(QSO, 'K3SBP', 'FT8');
  fs.appendFileSync(f, '{"station":"K3SBP","call":"W9');
  new RemoteWorked(f).add({ ...QSO, callsign: 'N0XYZ' }, 'K3SBP', 'FT8');
  assert.deepStrictEqual(new RemoteWorked(f).all('K3SBP').map((e) => e.call), ['K1ABC', 'N0XYZ']);
  const big = file();
  fs.writeFileSync(big, Array.from({ length: MAX_ENTRIES + 5 }, (_, i) => JSON.stringify({ station: 'K3SBP', call: 'K' + i, band: '20M', mode: 'FT8', date: '20261229' })).join('\n'));
  const l = new RemoteWorked(big).all('K3SBP');
  assert.strictEqual(l.length, MAX_ENTRIES);
  assert.strictEqual(l[0].call, 'K5', 'the oldest go');
  assert.strictEqual(fs.readFileSync(big, 'utf8').trim().split('\n').length, MAX_ENTRIES);
});

test('a file that cannot be written still counts until a restart', () => {
  const lines = [];
  const w = new RemoteWorked(path.join(dir, 'no-such-folder', 'x.jsonl'), { log: (m) => lines.push(m) });
  w.add(QSO, 'K3SBP', 'FT8');
  assert.strictEqual(w.entriesFor('K1ABC', 'K3SBP').length, 1);
  assert.strictEqual(lines.length, 1);
});

// main.js's own functions around it.
function shack(o) {
  const c = {
    RemoteWorked, WorkedBefore, normalizeLogMode: normalizeMode, parseWorkedQsos, fs, path, console: { log() {}, error() {} },
    app: { getPath: () => dir }, settings: { myCallsign: 'K3SBP' }, workedQsos: new Map(), ctyDb: {},
    rosterWorkedDxcc: new Set(), rosterWorkedCalls: new Set(), rosterWorkedGrids: new Set(),
    resolveCallsign: () => ({ name: 'United States' }), sendCatLog: (m) => c.lines.push(m), lines: [], updates: [], sent: [], errors: [],
    jtcatWorkedUpdate: (w) => c.updates.push(w), jtcatReworkDaysSetting: () => 0, jtcatSpottedActivator: () => null,
    isSqliteFile: () => false, parseAllQsos: () => [], onAirCall: () => 'K3SBP', passQsoOutbox: null, LogAs: { logAsTargets: () => [] },
    resolveLogAsForSave: () => null, ctx: { platform: 'desktop-win32', capabilities: ['qso-attributed'], passSession: null },
    ...o,
  };
  c.remoteServer = { activeClientContext: () => c.ctx, sendToActor: (m) => { if (c.broken) throw new Error('gone'); c.sent.push(m); }, sendLogError: (q, e) => c.errors.push(e.reason) };
  c.remoteWorked = new RemoteWorked(c.file || file());
  vm.createContext(c);
  const save = fnSrc('async function saveQsoRecord(');
  const cut = save.indexOf('  // Duplicate-save guard');
  assert.ok(cut > 0);
  vm.runInContext([fnSrc('function rosterAddWorked('), fnSrc('function remoteWorkedStation('), fnSrc('function remoteWorkedAdd('), fnSrc('function jtcatWorkedInfo('), fnSrc('function buildRosterSets('),
    fnSrc('function shouldForwardClientDriven('), save.slice(0, cut) + "  return { success: true, local: true };\n}\n"].join('\n')
    + '\nthis.save = saveQsoRecord; this.info = jtcatWorkedInfo; this.roster = buildRosterSets;', c);
  return c;
}

test('a contact run from the other POTACAT: forwarded, not logged here, and worked from then on', async () => {
  const f = file();
  const c = shack({ file: f });
  const r = await c.save({ ...QSO }, { origin: 'jtcat-engine' });
  assert.ok(r.success && r.forwarded && !r.local);
  assert.strictEqual(c.sent.length, 1);
  assert.strictEqual(c.info('K1ABC', '20M', 'FT8').blocking, true);
  assert.strictEqual(c.info('K1ABC', '40M', 'FT8').blocking, false, 'still workable on another band');
  assert.ok(c.rosterWorkedCalls.has('K1ABC') && c.rosterWorkedGrids.has('FN42') && c.rosterWorkedDxcc.has('United States|20m'));
  assert.strictEqual(JSON.stringify(c.updates), '[{"call":"K1ABC","grid":"FN42","entity":"United States","band":"20m"}]', 'tags already drawn clear');
  assert.strictEqual(c.workedQsos.size, 0, 'the worked list and its counts are the log\'s own');
  const again = shack({ file: f });
  again.roster();
  assert.ok(again.rosterWorkedCalls.has('K1ABC'), 'after a restart, with no log file at all');
  assert.strictEqual(again.info('K1ABC', '20M', 'FT8').blocking, true);
});

test('FT4 is kept as FT4, however the record spells it', async () => {
  const c = shack();
  await c.save({ ...QSO, mode: 'MFSK', submode: 'FT4' }, { origin: 'jtcat-engine' });
  assert.strictEqual(c.info('K1ABC', '20M', 'FT4').blocking, true);
  assert.strictEqual(c.info('K1ABC', '20M', 'FT8').blocking, false);
});

test('a Guest Pass guest\'s contact never counts as the owner\'s', async () => {
  const c = shack();
  c.ctx.passSession = { code: 'X' }; // even when the guest logbook is not available
  await c.save({ ...QSO }, { origin: 'jtcat-engine' });
  assert.strictEqual(c.info('K1ABC', '20M', 'FT8').worked, false);
  assert.strictEqual(c.rosterWorkedCalls.size, 0);
});

test('a contact that could not be handed over is not marked worked', async () => {
  const c = shack({ broken: true });
  const r = await c.save({ ...QSO }, { origin: 'jtcat-engine' });
  assert.ok(!r.success);
  assert.strictEqual(c.info('K1ABC', '20M', 'FT8').worked, false);
});

test('the warning names the latest contact, whichever list holds it', async () => {
  const c = shack();
  c.workedQsos.set('K1ABC', [{ date: '20260101', band: '20M', mode: 'FT8' }, { date: '20261230', band: '40M', mode: 'FT8' }]);
  await c.save({ ...QSO }, { origin: 'jtcat-engine' });
  assert.strictEqual(c.info('K1ABC', '20M', 'FT8').last.date, '20261230');
  assert.strictEqual(c.workedQsos.get('K1ABC').length, 2, 'the log\'s own list is not touched');
});

test('one list per operator profile; a contact logged for another operator is not this one\'s', async () => {
  const c = shack();
  c.settings.activeProfile = 'K3SBP';
  await c.save({ ...QSO }, { origin: 'jtcat-engine' });
  c.settings.myCallsign = 'K3SBP/P';
  assert.strictEqual(c.info('K1ABC', '20M', 'FT8').worked, true, 'a changed callsign keeps it');
  c.settings.activeProfile = 'W1AW';
  assert.strictEqual(c.info('K1ABC', '20M', 'FT8').worked, false);
  const d = shack({ resolveLogAsForSave: () => ({ call: 'W1AW', settings: {} }) });
  await d.save({ ...QSO }, { origin: 'jtcat-engine' });
  assert.strictEqual(d.info('K1ABC', '20M', 'FT8').worked, false);
});

test('a phone, and the shack\'s own window, log here as before', async () => {
  for (const [platform, origin] of [['ios', 'jtcat-engine'], ['desktop-win32', 'local-manual']]) {
    const c = shack();
    c.ctx.platform = platform;
    assert.ok((await c.save({ ...QSO }, { origin })).local);
    assert.strictEqual(c.info('K1ABC', '20M', 'FT8').worked, false);
  }
});

test('the default log is read at start when no log path was ever saved', () => {
  const log = path.join(dir, 'potacat_qso_log.adi');
  fs.writeFileSync(log, 'x <EOH>\n<CALL:5>N0XYZ<BAND:3>20M<MODE:3>FT8<QSO_DATE:8>20261201<EOR>\n');
  const c = {
    settings: {}, workedQsos: new Map(), fs, path, app: { getPath: () => dir }, parseWorkedQsos, console, setTimeout() {},
    repairs: [], repairQsoLogFieldNames() { c.repairs.push('names'); }, repairQsoLogMhzFreqs() { c.repairs.push('frequency'); },
    publishWorkedQsos() {}, remoteServer: null, checkRemoteQsoMilestone() {},
    buildQsoDetailsIndex() {}, buildRosterSets: () => { c.built = (c.built || 0) + 1; }, rebuildWorkedRoster() {},
  };
  vm.createContext(c);
  vm.runInContext(fnSrc('function qsoLogPath(') + fnSrc('function loadWorkedQsos(') + 'this.load = loadWorkedQsos;', c);
  c.load();
  assert.ok(c.workedQsos.has('N0XYZ'));
  assert.deepStrictEqual(c.repairs, ['names', 'frequency']);
  c.workedQsos.clear();
  c.load(false);
  assert.ok(c.workedQsos.has('N0XYZ'), 'recovery reloads worked contacts');
  assert.deepStrictEqual(c.repairs, ['names', 'frequency'], 'recovery must not rewrite the verified log');
  assert.ok(/const logPath = qsoLogPath\(\);[^\n]*\n\s*if \(!fs\.existsSync\(logPath\)\) return;/.test(fnSrc('function buildQsoDetailsIndex(')), 'and the past contacts');
  fs.unlinkSync(log);
  c.workedQsos = new Map();
  c.load();
  assert.strictEqual(c.workedQsos.size, 0);
  assert.strictEqual(c.built, 3, 'no log yet: the remote list still feeds the tags');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
  }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\nRemote worked: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
