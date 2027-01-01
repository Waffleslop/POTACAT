#!/usr/bin/env node
'use strict';
// A contact is listed only for the parks saved with it: in the desktop's Export
// ADIF and Upload to POTA.app, in ECHOCAT Web's two exports, and after Resume.
// Run: node test/contact-parks-test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ContactParks = require('../lib/contact-parks');
const PastActivationAdif = require('../lib/past-activation-adif');
const ActivationRows = require('../lib/activation-rows');
const { buildAdifRecord } = require('../lib/adif-writer');
const { parseAllRawQsos } = require('../lib/adif');
const { expandContact } = require('../lib/qso-expand');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-parks-'));
const read = (adif) => { const f = path.join(tmp, 'x.adi'); fs.writeFileSync(f, adif); return parseAllRawQsos(f); };
const listing = (qsos) => qsos.map((q) => `${q.CALL} ${q.MY_SIG || ''} ${q.MY_SIG_INFO || ''}`.trim()).sort();

const past = require('../main/past-activations')({ app: { getPath: () => tmp }, ipcMain: { handle() {} }, getSettings: () => ({}), getWin: () => null, sendCatLog() {} });
const field = (k, v) => `<${k}:${v.length}>${v}`;
const rec = (call, time, park, more = {}) => Object.entries({ CALL: call, QSO_DATE: '20261201', TIME_ON: time, BAND: '20m', MODE: 'CW', FREQ: '14.0305', ...(park ? { MY_SIG: 'POTA', MY_SIG_INFO: park } : {}), ...more }).map(([k, v]) => field(k, v)).join('') + '<EOR>\n';
const activations = (...recs) => { fs.writeFileSync(path.join(tmp, 'potacat_qso_log.adi'), 'test\n<EOH>\n' + recs.join('')); return past.getPastActivations(); };

const desktopFile = (act) => read('x\n<EOH>\n' + ActivationRows.exportQsos(act, 'K1ABC').map(buildAdifRecord).join('\n'));
const webFile = (act) => read(PastActivationAdif.toAdif(act, 'K1ABC'));
const liveFile = (contacts) => read('x\n<EOH>\n' + contacts.flatMap((c) => c.qsoDataList).map(buildAdifRecord).join('\n'));
const everyExport = (act) => [desktopFile(act), webFile(act), liveFile(ActivationRows.resumedContacts(act, 'K1ABC'))].map(listing);

// US-0002 was added after the first two contacts.
const LATE = [rec('W1AAA', '120000', 'US-0001'), rec('W1BBB', '120500', 'US-0001'), rec('W1CCC', '121000', 'US-0001'), rec('W1CCC', '121000', 'US-0002')];

test('a contact saved before a park was added is not listed for it', () => {
  const list = activations(...LATE);
  assert.strictEqual(list.length, 1, 'still one activation');
  assert.deepStrictEqual(list[0].parkRefs.map((r) => r.ref), ['US-0001', 'US-0002']);
  for (const got of everyExport(list[0])) assert.deepStrictEqual(got, ['W1AAA POTA US-0001', 'W1BBB POTA US-0001', 'W1CCC POTA US-0001', 'W1CCC POTA US-0002']);
});
test('the same when the added park comes first in the log', () => {
  const [act] = activations(LATE[3], LATE[2], LATE[0], LATE[1]);
  for (const got of everyExport(act)) assert.deepStrictEqual(got, ['W1AAA POTA US-0001', 'W1BBB POTA US-0001', 'W1CCC POTA US-0001', 'W1CCC POTA US-0002']);
});
test('all parks set from the start: every contact is listed for every park', () => {
  const parks = ['US-0001', 'US-0002', 'US-0003'], calls = ['W1AAA', 'W1BBB'];
  const [act] = activations(...calls.flatMap((c, i) => parks.map((p) => rec(c, '12000' + i, p))));
  assert.strictEqual(act.contacts.length, 2, 'one row per contact');
  for (const got of everyExport(act)) assert.deepStrictEqual(got, calls.flatMap((c) => parks.map((p) => `${c} POTA ${p}`)));
});
test('different programs, each under its own, only where saved', () => {
  const sota = { MY_SIG: 'SOTA', MY_SIG_INFO: 'W4C/CM-001' }, wwff = { MY_SIG: 'WWFF', MY_SIG_INFO: 'KFF-0001' };
  const [act] = activations(rec('W1AAA', '120000', 'US-0001'), rec('W1BBB', '120100', 'US-0001'), rec('W1BBB', '120100', null, wwff), rec('W1BBB', '120100', null, sota));
  for (const file of [desktopFile(act), webFile(act)]) {
    assert.deepStrictEqual(listing(file), ['W1AAA POTA US-0001', 'W1BBB POTA US-0001', 'W1BBB SOTA W4C/CM-001', 'W1BBB WWFF KFF-0001']);
    assert.deepStrictEqual(file.filter((q) => q.MY_SOTA_REF || q.MY_WWFF_REF).map((q) => [q.MY_POTA_REF, q.MY_SOTA_REF, q.MY_WWFF_REF]), [[undefined, undefined, 'KFF-0001'], [undefined, 'W4C/CM-001', undefined]]);
  }
});
test('the file holds the records of the log, each once: none added, none lost', () => {
  const recs = [...LATE,
    rec('W1CCC', '121000', 'US-0001', { SIG: 'POTA', SIG_INFO: 'US-0100' }), rec('W1CCC', '121000', 'US-0002', { SIG: 'POTA', SIG_INFO: 'US-0100' }), // park to park
    rec('W1DDD', '1215', 'US-0001'), rec('W1DDD', '1215', 'US-0001', { BAND: '40m' }), rec('W1DDD', '1215', 'US-0002', { BAND: '40m' }), // two bands in one minute
    rec('W1EEE', '122000', 'US-0002'), rec('W1EEE', '122000', 'US-0002'), rec('W1EEE', '122000', 'US-0001'), // saved twice at one park
    rec('W1FFF', '122500', 'US-0002'), rec('W1GGG', '123000', null)];
  const key = (q) => [q.CALL, q.TIME_ON, q.BAND, q.SIG_INFO || '', q.MY_SIG_INFO].join(' ');
  const list = activations(...recs);
  assert.strictEqual(list.length, 1);
  const log = read('x\n<EOH>\n' + recs.slice(0, -1).join('')).map((q) => ({ ...q, TIME_ON: q.TIME_ON.padEnd(6, '0') })).map(key).sort();
  for (const file of [desktopFile(list[0]), webFile(list[0])]) assert.deepStrictEqual(file.map((q) => ({ ...q, TIME_ON: q.TIME_ON.padEnd(6, '0') })).map(key).sort(), log);
});
test("each park's record keeps its own grid and reports", () => {
  const own = (grid, sent, rcvd) => ({ MY_GRIDSQUARE: grid, RST_SENT: sent, RST_RCVD: rcvd });
  const [act] = activations(rec('W1AAA', '120000', 'US-0001', own('FN31aa', '599', '589')), rec('W1AAA', '120000', 'US-0002', own('FN42bb', '559', '549')));
  assert.strictEqual(act.contacts.length, 1);
  for (const file of [desktopFile(act), webFile(act), liveFile(ActivationRows.resumedContacts(act, 'K1ABC'))]) {
    assert.deepStrictEqual(file.map((q) => [q.MY_SIG_INFO, q.MY_GRIDSQUARE, q.RST_SENT, q.RST_RCVD]), [['US-0001', 'FN31aa', '599', '589'], ['US-0002', 'FN42bb', '559', '549']]);
  }
});
test('a contact with no park saved is written once, with no park, never dropped', () => {
  assert.deepStrictEqual(ContactParks.listed({ callsign: 'W1AAA' }), [{ ref: '', sig: '' }]);
  assert.deepStrictEqual(ContactParks.listed({ myRefs: [] }), [{ ref: '', sig: '' }]);
  const act = { parkRef: 'US-0001', sig: 'POTA', date: '20261201', contacts: [{ callsign: 'W1AAA', timeOn: '120000', mode: 'CW', freq: '14.03' }] };
  for (const got of everyExport(act)) assert.deepStrictEqual(got, ['W1AAA']);
});
test('a list of parks on one record (from another program) is written back as it was saved', () => {
  const [act] = activations(rec('W1AAA', '120000', 'US-0001,US-0002'));
  for (const got of everyExport(act)) assert.deepStrictEqual(got, ['W1AAA POTA US-0001,US-0002']);
});
test('the live activation: what is logged before and after a park is added', () => {
  const entry = (callsign) => ({ callsign, frequency: '14030.5', mode: 'CW', band: '20m', qsoDate: '20261201', timeOn: '120000' });
  const a = { ref: 'US-0001', sig: 'POTA' }, b = { ref: 'US-0002', sig: 'POTA' };
  const live = [[entry('W1AAA'), [a]], [entry('W1BBB'), [a, b]]].map(([e, myRefs]) => ({ qsoDataList: expandContact(e, { myRefs }) }));
  assert.deepStrictEqual(listing(liveFile(live)), ['W1AAA POTA US-0001', 'W1BBB POTA US-0001', 'W1BBB POTA US-0002']);
});
test('the card counts what the file holds: each park when they differ, green only when all have 10', () => {
  assert.deepStrictEqual(ContactParks.summary(activations(...LATE)[0]), { total: 3, text: '3 QSOs (US-0001: 3, US-0002: 1)', valid: false });
  const many = (parks) => Array.from({ length: 10 }, (_, i) => parks(i).map((p) => rec('W1AA' + i, '12000' + i, p))).flat();
  assert.deepStrictEqual(ContactParks.summary(activations(...many(() => ['US-0001', 'US-0002']))[0]), { total: 10, text: '10 QSOs', valid: true });
  assert.deepStrictEqual(ContactParks.summary(activations(...many((i) => i ? ['US-0001', 'US-0002'] : ['US-0001']))[0]), { total: 10, text: '10 QSOs (US-0001: 10, US-0002: 9)', valid: false });
  assert.strictEqual(ContactParks.summary(activations(LATE[0])[0]).text, '1 QSO');
  activations(...LATE);
  assert.deepStrictEqual([...past.loadActivatedParks()].map(([ref, p]) => [ref, p.qsoCount]), [['US-0001', 3], ['US-0002', 1]], "the park picker's number");
});

test('ECHOCAT Web, running activation: the parks saved, not the park set now', () => {
  const a = { ref: 'US-0001', sig: 'POTA' }, none = [{ ref: '', sig: '' }];
  assert.deepStrictEqual(ContactParks.listedLive({ callsign: 'W1AAA', myRefs: [a] }, ''), [a]);
  assert.deepStrictEqual(ContactParks.listedLive({ callsign: 'W1AAA', mySig: 'POTA', mySigInfo: 'US-0001' }, ''), [a], 'a contact waiting for the desktop');
  assert.deepStrictEqual(ContactParks.listedLive({ callsign: 'W1AAA', myRefs: [] }, ''), none);
  assert.deepStrictEqual(ContactParks.listedLive({ callsign: 'W1AAA', myRefs: [] }, 'My garden'), [{ ref: 'My garden', sig: '' }], 'a named place is still noted');
});
test('the parks on the saved records, each once', () => {
  assert.deepStrictEqual(ContactParks.fromRecords([{ mySig: 'POTA', mySigInfo: 'US-0001' }, { mySig: 'POTA', mySigInfo: 'US-0001' }, { mySig: 'WWFF', mySigInfo: 'KFF-0001' }, {}]), [{ ref: 'US-0001', sig: 'POTA' }, { ref: 'KFF-0001', sig: 'WWFF' }]);
  assert.deepStrictEqual(ContactParks.fromRecords(undefined), []);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
