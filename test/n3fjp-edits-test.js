#!/usr/bin/env node
'use strict';
// #1370: a contact edited in N3FJP updates the one here instead of arriving
// twice; a contact corrected here is not brought in again under N3FJP's old
// call; the event board recounts after an edit or delete and names the calls
// it cannot count.
// Run: node test/n3fjp-edits-test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { readSrc } = require('./_src');
const QsoLog = require('../lib/qso-log');
const E = require('../lib/n3fjp-edits');
const EP = require('../lib/event-progress');
const { planImport } = require('../lib/qso-match');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}
const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
function fnSrc(head) {
  const i = main.indexOf(head);
  assert.ok(i >= 0, head);
  return main.slice(i, main.indexOf('\n}\n', i) + 3);
}
const q = (call, extra) => ({ CALL: call, QSO_DATE: '20261228', TIME_ON: '143215', BAND: '20m', FREQ: '14.074', MODE: 'FT8', ...extra });

// main.js's own pull functions over a real log file.
function shack(records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'n3edit-'));
  const log = path.join(dir, 'log.adi');
  fs.writeFileSync(log, '');
  if (records.length) QsoLog.appendRecords(log, records);
  const c = {
    require: (m) => require(m.startsWith('./') ? path.join(__dirname, '..', m) : m),
    path, fs, QsoLog, LogKeep: require('../lib/log-keep'), planRestore: require('../lib/log-restore').planRestore, wasDeleted: () => false, N3fjpEdits: E, planImport, app: { getPath: () => dir }, settings: { activeProfile: 'K3SBP' },
    qsoLogPath: () => log, qsoLogSink: () => {}, sendCatLog: (t) => c.said.push(t), said: [], rescans: 0,
    scheduleEventBoardRescan: () => { c.rescans++; },
  };
  vm.createContext(c);
  vm.runInContext(['function mutateQsoLog(', 'function importQsoRecords(', 'function n3fjpSeenPath(', 'function n3fjpSeenAll(', 'function n3fjpSaveSeen(', 'function n3fjpApplyEdits('].map(fnSrc).join('\n')
    + `\nfunction pull(records, whole) {
      const all = n3fjpSeenAll(), seen = all.K3SBP;
      const { edits, next } = N3fjpEdits.compare(seen, records, whole);
      const edited = n3fjpApplyEdits(edits);
      const r = importQsoRecords(records, { mergeConfirmations: false, keep: (fresh, existing) => N3fjpEdits.withoutCorrectedHere(fresh, existing, seen, records) });
      n3fjpSaveSeen(all, 'K3SBP', next);
      return { edited, imported: r.imported };
    }`, c);
  return { c, log, pull: (r, whole) => vm.runInContext('pull', c)(r.map((x) => ({ ...x })), !!whole), calls: () => QsoLog.readLog(log).map((r) => r.CALL).sort() };
}

test('the report: a call shortened in N3FJP changes the contact here, and back again', () => {
  const s = shack([q('W1AW/7OR', { STATE: 'OR', COMMENT: 'mine' })]);
  assert.strictEqual(s.pull([q('W1AW/7OR')]).edited, 0);
  assert.deepStrictEqual({ ...s.pull([q('W1AW/7')]) }, { edited: 1, imported: 0 });
  assert.deepStrictEqual(s.calls(), ['W1AW/7']);
  assert.deepStrictEqual({ ...s.pull([q('W1AW/7OR')]) }, { edited: 1, imported: 0 });
  const [rec] = QsoLog.readLog(s.log);
  assert.strictEqual(rec.CALL, 'W1AW/7OR');
  assert.strictEqual(rec.COMMENT, 'mine');
  assert.strictEqual(rec.APP_POTACAT_VERSION, '3', 'an update the cloud copy follows, not a new contact');
});

test('a call corrected in POTACAT is neither changed back nor brought in a second time', () => {
  const s = shack([q('W1AW/7')]);
  s.pull([q('W1AW/7')]);
  QsoLog.mutateLog(s.log, (l) => { l[0].CALL = 'W1AW/7OR'; });
  for (let i = 0; i < 3; i++) assert.deepStrictEqual({ ...s.pull([q('W1AW/7')], i === 1) }, { edited: 0, imported: 0 });
  assert.deepStrictEqual(s.calls(), ['W1AW/7OR']);
});

test('band and mode edits update; two changes at once, or a doubtful pair, are imported as before', () => {
  const s = shack([q('K1ABC')]);
  s.pull([q('K1ABC')]);
  assert.strictEqual(s.pull([q('K1ABC', { BAND: '40m', FREQ: '7.074' })]).edited, 1);
  assert.strictEqual(s.pull([q('K1ABC', { BAND: '40m', FREQ: '7.074', MODE: 'FT4' })]).edited, 1);
  const [r] = QsoLog.readLog(s.log);
  assert.deepStrictEqual([r.BAND, r.FREQ, r.MODE], ['40m', '7.074', 'FT4']);
  assert.deepStrictEqual({ ...s.pull([q('K1XYZ')]) }, { edited: 0, imported: 1 });
  // Two contacts in the same second (several FT8 streams): never guessed at.
  const old = [q('K1AAA'), q('K1BBB')];
  assert.strictEqual(E.compare(old, [q('K1AAC'), q('K1BBB')], true).edits.length, 1);
  assert.strictEqual(E.compare(old, [q('K1AAC'), q('K1BBD')], true).edits.length, 0);
});

test('another station does not keep the first one\'s name, grid and state', () => {
  const log = [q('K1ABC', { NAME: 'Ann', GRIDSQUARE: 'FN42', STATE: 'MA', COMMENT: 'keep' })];
  E.applyEdits(log, [{ from: q('K1ABC'), to: q('G1ABC', { COUNTRY: 'England' }) }]);
  assert.deepStrictEqual([log[0].CALL, log[0].NAME, log[0].GRIDSQUARE, log[0].STATE, log[0].COUNTRY, log[0].COMMENT],
    ['G1ABC', undefined, undefined, undefined, 'England', 'keep']);
});

test('the first pull changes nothing; a short read keeps older contacts in mind; a damaged file is a first pull', () => {
  const s = shack([q('W1AW/7OR')]);
  assert.deepStrictEqual({ ...s.pull([q('W1AW/7')]) }, { edited: 0, imported: 1 }, 'which side was edited is not known yet');
  const old = q('K1OLD', { QSO_DATE: '20260101' });
  assert.ok(E.compare([old], [q('K1NEW')], false).next.some((r) => r.CALL === 'K1OLD'));
  assert.ok(!E.compare([old], [q('K1NEW')], true).next.some((r) => r.CALL === 'K1OLD'));
  fs.writeFileSync(path.join(path.dirname(s.log), 'n3fjp-seen.json'), '{"K3S');
  assert.strictEqual(s.pull([q('W1AW/7')]).edited, 0);
  const many = Array.from({ length: E.MAX_SEEN + 9 }, (_, i) => q('K' + i));
  assert.strictEqual(E.compare(null, many, true).next.length, E.MAX_SEEN);
});

test('a contact with two parks is two records here: both follow the edit', () => {
  const s = shack([q('K1ABC', { SIG: 'POTA', SIG_INFO: 'US-1111' }), q('K1ABC', { SIG: 'POTA', SIG_INFO: 'US-2222' }), q('K1ABC', { TIME_ON: '143000', COMMENT: 'other' })]);
  s.pull([q('K1ABC'), q('K1ABC', { TIME_ON: '143000' })]);
  assert.strictEqual(s.pull([q('K1ABD'), q('K1ABC', { TIME_ON: '143000' })], true).edited, 1);
  assert.deepStrictEqual(s.calls(), ['K1ABC', 'K1ABD', 'K1ABD']);
});

test('a deleted contact and a new one in the same minute are not an edit', () => {
  const n = (from, to) => E.compare([from], [to], true).edits.length;
  assert.strictEqual(n(q('K1AAA'), q('W5BBB')), 0, 'another call altogether');
  assert.strictEqual(n(q('K1AAA', { COMMENT: '1A CT' }), q('K1AAB', { COMMENT: '3A ME' })), 0, 'another exchange');
  assert.strictEqual(n(q('K1AAA', { RST_SENT: '-10' }), q('K1AAB', { RST_SENT: '-02' })), 0);
  assert.strictEqual(n(q('KH6/K1ABC'), q('K1ABC')), 1);
});

test('a reply cut short changes nothing and is not remembered as the log', () => {
  const cutRec = q('K1ABC'); delete cutRec.MODE;
  assert.strictEqual(E.compare([q('K1ABC')], [cutRec], true).edits.length, 0, 'no mode is not a mode edit');
  const old = Array.from({ length: 30 }, (_, i) => q('K1AAA', { TIME_ON: '1200' + String(i).padStart(2, '0') }));
  const c = E.compare(old, old.slice(0, 5), true);
  assert.ok(c.cut && c.next.length === 30 && !c.edits.length);
  const d = E.compare(old, old.slice(0, 5), true, true);
  assert.ok(!d.cut && d.next.length === 5, 'the same list twice is the log');
});

test('another station drops the first one\'s confirmations; the same station with a new ending keeps its own', () => {
  const own = { LOTW_QSL_RCVD: 'Y', QRZCOM_QSO_UPLOAD_STATUS: 'Y', APP_POTACAT_EVENT_ITEM: 'OR', NAME: 'Ann', APP_POTACAT_UUID: 'u' };
  const log = [q('K1AB', own), q('W1AW/7OR', own)];
  E.applyEdits(log, [{ from: q('K1AB'), to: q('K1ABC', { NAME: 'Bob' }) }, { from: q('W1AW/7OR'), to: q('W1AW/7') }]);
  assert.deepStrictEqual([log[0].CALL, log[0].NAME, log[0].LOTW_QSL_RCVD, log[0].QRZCOM_QSO_UPLOAD_STATUS, log[0].APP_POTACAT_EVENT_ITEM, log[0].APP_POTACAT_UUID], ['K1ABC', 'Bob', undefined, undefined, undefined, 'u']);
  assert.deepStrictEqual([log[1].CALL, log[1].LOTW_QSL_RCVD, log[1].NAME], ['W1AW/7', 'Y', 'Ann']);
});

test('a real contact is not held out by a neighbour in the same minute that N3FJP also has', () => {
  const seen = [q('K1AAA'), q('K1AAB')];
  assert.strictEqual(E.withoutCorrectedHere([q('K1AAB')], [q('K1AAA')], seen, seen).length, 1);
  assert.strictEqual(E.withoutCorrectedHere([q('K1AAB', { TIME_ON: '143200' })], [q('K1AAC')], [q('K1AAB', { TIME_ON: '143200' })], [q('K1AAB', { TIME_ON: '143200' })]).length, 0, 'seconds only here');
});

const week = { start: '2026-12-23T00:00:00Z', end: '2026-12-31T23:59:59Z' };
const EV = { id: 'america250', name: 'America 250', board: 'regions', callsignPatterns: ['W1AW/*'], schedule: [
  { region: 'OR', regionName: 'Oregon', patterns: ['W1AW/7OR'], ...week },
  { region: 'WA', regionName: 'Washington', patterns: ['W1AW/7WA'], ...week },
  { region: 'CA', regionName: 'California', patterns: ['W1AW/6'], ...week }] };

test('the board: a shortened call is named with what it could be, until those states are worked', () => {
  let qsos = [q('W1AW/7'), q('W1AW/6'), q('K1ABC/7')];
  const c = {
    activeEvents: [EV], settings: { events: { america250: { optedIn: true, progress: {} } } }, path, Date, console,
    fs: { existsSync: () => true }, app: { getPath: () => '' }, parseAllRawQsos: () => qsos, adifAppMode: (m) => m,
    qsoDayInScheduleEntry: EP.qsoDayInScheduleEntry, matchingRegionEntry: EP.matchingRegionEntry, unplacedCall: EP.unplacedCall,
    _eventUnplaced: new Map(), saveSettings: () => {}, pushEventsToRenderer: () => {}, sendCatLog: () => {},
  };
  vm.createContext(c);
  vm.runInContext(fnSrc('function scanLogForEvents('), c);
  c.scanLogForEvents();
  assert.deepStrictEqual(Object.keys(c.settings.events.america250.progress), ['CA']);
  const list = c._eventUnplaced.get('america250');
  assert.strictEqual(JSON.stringify(list.map((u) => [u.call, u.could.map((x) => x.call).join()])), '[["W1AW/7","W1AW/7OR,W1AW/7WA"]]');
  qsos = qsos.concat(q('W1AW/7OR'), q('W1AW/7WA'));
  c.scanLogForEvents();
  assert.strictEqual(c._eventUnplaced.get('america250').length, 0);
});

test('the board recounts after an edit or delete that can change it, and only then', () => {
  const st = { america250: { optedIn: true, progress: { OR: { call: 'W1AW/7OR' } } } };
  const t = (action, fields, states) => EP.boardTouched([EV], states || st, [{ action, fields }]);
  assert.strictEqual(t('delete', q('W1AW/7OR')), true);
  assert.strictEqual(t('update', q('W1AW/7')), true);
  assert.strictEqual(t('update', q('W1AW/7OR', { QSO_DATE: '20250101' })), true, 'its date moved out of the event');
  assert.strictEqual(t('create', q('W1AW/7')), true);
  assert.strictEqual(t('create', q('K1ABC')), false);
  assert.strictEqual(t('delete', q('K1ABC')), false);
  assert.strictEqual(t('update', q('K1ABC', { QSO_DATE: '20250101' })), false);
  assert.strictEqual(t('delete', q('W1AW/7OR'), {}), false, 'not tracked');
  assert.ok(/scheduleEventBoardRescan\(changes\)/.test(fnSrc('function qsoLogSink(')));
  const s = shack([q('W1AW/7OR')]);
  fs.writeFileSync(s.log, fs.readFileSync(s.log, 'utf-8').replace(/<APP_POTACAT_(UUID|VERSION):\d+>\S+/g, ''));
  s.c.mutateQsoLog(() => []);
  assert.strictEqual(s.c.rescans, 1, 'a contact with no uuid is deleted without a change record');
});

test('main: the pull applies edits before it imports, and remembers the list only after', () => {
  const p = main.slice(main.indexOf('async function n3fjpPull('), main.indexOf("setTimeout(() => { n3fjpPull('launch')"));
  const at = ['N3fjpEdits.compare(seen, records, full || daily)', 'listCommand({ recent: 0 })', 'N3fjpEdits.compare(seen, again, true', 'n3fjpApplyEdits(edits)', 'importQsoRecords(wanted', 'n3fjpSaveSeen('].map((x) => p.indexOf(x));
  assert.ok(at.every((x, i) => x > 0 && (!i || x > at[i - 1])), at.join());
  assert.ok(/confirmed > 0 \|\| edited > 0/.test(p));
  const css = readSrc(path.join(__dirname, '..', 'renderer', 'styles.css'));
  assert.ok(/\.event-unplaced-note \{[^}]*var\(--warn-subtle\)[^}]*var\(--text-primary\)/.test(css));
});

// The real n3fjpPull, with N3FJP's replies handed to it in turn.
async function realPull(records, replies) {
  const s = shack(records);
  Object.assign(s.c, {
    N3fjpPull: { listCommand: (o) => o, requestList: async () => 'x', parseListReply: () => ({ records: replies.shift().map((r) => ({ ...r })), dropped: 0 }) },
    N3fjpDeleted: require('../lib/n3fjp-deleted'), n3fjpQueue: (f) => f(), n3fjpCip: { reachable() {} }, app: { isReady: () => true, getPath: s.c.app.getPath },
    saveSettings() {}, loadWorkedQsos() {}, loadWorkedParks() {}, refreshAfterImport() {}, n3fjpUpdateConfirmations: () => 0,
    n3fjpPullWanted: () => true, _n3fjpPullRunning: false, _n3fjpPullUnreadable: false, _n3fjpPullSampleLogged: true, _n3fjpPullUnreachableLogged: false,
    N3FJP_PULL_RECENT: 200, N3FJP_PROOF_TRIES: 3, _n3fjpProofTries: 0,
  });
  Object.assign(s.c.settings, { n3fjpPullFullDone: true, n3fjpPullConfirmAt: Date.now() });
  vm.runInContext(fnSrc('async function n3fjpPull('), s.c);
  while (replies.length) assert.ok(await s.c.n3fjpPull('test'), s.c.said.join('\n'));
  return s;
}
async function atest(name, fn) {
  try { await fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}

test('a contact split into parks in the Logbook follows the edit; a finer frequency here is the same place', () => {
  const log = [q('K1ABC', { SIG_INFO: 'US-1111' }), q('K1ABC', { SIG_INFO: 'US-2222', TIME_ON: '143216' }), q('K1ABC', { SIG_INFO: 'US-1111', TIME_ON: '143245' })];
  E.applyEdits(log, [{ from: q('K1ABC'), to: q('K1ABD') }]);
  assert.deepStrictEqual(log.map((r) => r.CALL), ['K1ABD', 'K1ABD', 'K1ABC']);
  const theirs = [q('W1AW/7')];
  assert.strictEqual(E.withoutCorrectedHere(theirs, [q('W1AW/7OR', { FREQ: '14.07412' })], theirs, theirs).length, 0);
  const noFreq = [q('W1AW/7')]; delete noFreq[0].FREQ;
  assert.strictEqual(E.withoutCorrectedHere(noFreq, [q('W1AW/7OR')], noFreq, noFreq).length, 0);
  const newestFirst = Array.from({ length: E.MAX_SEEN + 5 }, (_, i) => q('K1AAA', { QSO_DATE: String(20260000 - i) }));
  const old = Array.from({ length: 20 }, (_, i) => q('K9' + i, { QSO_DATE: '20270101' }));
  assert.ok(E.compare(old, newestFirst, true, true).next.some((r) => r.QSO_DATE === '20260000'), 'the newest are kept');
});

(async () => {
  const others = Array.from({ length: 40 }, (_, i) => q('K2AA', { TIME_ON: '10' + String(i).padStart(2, '0') + '00' }));
  const before = [...others, q('W1AW/7OR')], after = [...others, q('W1AW/7')];
  const only = (s) => s.calls().filter((x) => x.startsWith('W1AW'));
  await atest('the real pull: a short read finds the edit, the whole log proves it', async () => {
    assert.deepStrictEqual(only(await realPull(before, [before, after, after])), ['W1AW/7']);
  });
  await atest('a stalled proof holds the edit for the next pull instead of adding a second contact', async () => {
    const s = await realPull(before, [before, after, others.slice(0, 5), after, after]);
    assert.deepStrictEqual(only(s), ['W1AW/7']);
    assert.ok(s.c.said.some((t) => /tries again at the next read/.test(t)));
    const held = await realPull(before, [before, after, others.slice(0, 5)]);
    assert.deepStrictEqual(only(held), ['W1AW/7OR'], 'nothing added meanwhile');
  });
  await atest('an N3FJP log that always stalls is not read whole for ever: the contact comes in, as before', async () => {
    const stall = [after, others.slice(0, 5)];
    const s = await realPull(before, [before, ...stall, ...stall, ...stall, ...stall, after]);
    assert.deepStrictEqual(only(s), ['W1AW/7', 'W1AW/7OR']);
  });

console.log(`\nN3FJP edits and the event board: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})();
