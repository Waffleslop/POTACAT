#!/usr/bin/env node
'use strict';
// #1296: QRZ's own confirmation (APP_QRZLOG_STATUS=C) counts. The QRZ logbook
// download merges it into QSOs the log holds, POTACAT's confirmed rule (map,
// WAS, DXCC, confirmed-only exports) reads it, and the map legend's QRZ button
// downloads the logbook before it fills states, like the LoTW button.
// Run: node test/qrz-confirmations-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const { confirmationPatch, planImportWithConfirmations, applyUpdates } = require('../lib/import-confirmations');
const Adif = require('../lib/adif');
const WorkedEntry = require('../lib/worked-entry');
const { downloadText } = require('../lib/qrz-logbook-text');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}

// A record as QRZ's logbook download sends a confirmed QSO (the shape in the
// reporter's "Save Raw Response (debug)" file; call made up): the received
// fields all N, the confirmation only in QRZ's own status and date.
const QRZ_CONFIRMED = `<CALL:5>W1QRZ<QSO_DATE:8>20240301<TIME_ON:4>1830<BAND:3>20m<MODE:3>FT8<STATE:2>VT
<QSL_RCVD:1>N<LOTW_QSL_RCVD:1>N<EQSL_QSL_RCVD:1>N
<APP_QRZLOG_STATUS:1>C<APP_QRZLOG_QSLDATE:8>20240310<APP_QRZLOG_LOGID:9>123456789<eor>
`;
const qrzRec = () => Adif.parseAdifStream(QRZ_CONFIRMED)[0];
const logRec = () => ({ CALL: 'W1QRZ', QSO_DATE: '20240301', TIME_ON: '1830', BAND: '20M', MODE: 'FT8', STATE: 'VT', APP_POTACAT_UUID: 'u1' });

test('the sample parses as QRZ sends it', () => {
  const r = qrzRec();
  assert.strictEqual(r.APP_QRZLOG_STATUS, 'C');
  assert.strictEqual(r.QSL_RCVD, 'N');
});

test('the confirmed rule counts APP_QRZLOG_STATUS=C, and only C', () => {
  assert.strictEqual(Adif.isConfirmedRecord(qrzRec()), true);
  assert.strictEqual(WorkedEntry.isConfirmedRecord({ APP_QRZLOG_STATUS: 'c ' }), true);
  for (const v of ['N', '', 'Y', undefined, 'CONFIRMED']) {
    assert.strictEqual(Adif.isConfirmedRecord({ APP_QRZLOG_STATUS: v }), false, String(v));
  }
  assert.strictEqual(Adif.isConfirmedRecord({ LOTW_QSL_RCVD: 'Y' }), true, 'the others still count');
});

test('a worked entry built from a QRZ-confirmed record is confirmed (the map tint and WAS)', () => {
  const f = qrzRec();
  const e = { confirmed: false };
  if (WorkedEntry.isConfirmedRecord(f)) e.confirmed = true;
  assert.strictEqual(e.confirmed, true);
});

test('the QRZ download merges QRZ\'s confirmation into the QSO the log holds, in QRZ\'s own fields', () => {
  const patch = confirmationPatch(logRec(), qrzRec());
  assert.deepStrictEqual(patch, { APP_QRZLOG_STATUS: 'C', APP_QRZLOG_QSLDATE: '20240310' });
  assert.ok(!('QSL_RCVD' in patch), 'never turned into a paper card');
});

test('nothing is downgraded, nothing merged twice, and an unconfirmed QRZ status merges nothing', () => {
  assert.strictEqual(confirmationPatch({ ...logRec(), APP_QRZLOG_STATUS: 'C', APP_QRZLOG_QSLDATE: '20240310' }, qrzRec()), null);
  assert.strictEqual(confirmationPatch({ ...logRec(), APP_QRZLOG_STATUS: 'C' }, { ...qrzRec(), APP_QRZLOG_STATUS: 'N' }), null);
  assert.strictEqual(confirmationPatch(logRec(), { ...qrzRec(), APP_QRZLOG_STATUS: 'N' }), null);
  // A date the log lacks is filled when the status is already C.
  assert.deepStrictEqual(confirmationPatch({ ...logRec(), APP_QRZLOG_STATUS: 'C' }, qrzRec()), { APP_QRZLOG_QSLDATE: '20240310' });
});

test('planImportWithConfirmations + applyUpdates: the logged QSO becomes confirmed, no duplicate is added', () => {
  const existing = [logRec()];
  const plan = planImportWithConfirmations(existing, [qrzRec()]);
  assert.strictEqual(plan.fresh.length, 0);
  assert.strictEqual(plan.updates.length, 1);
  assert.strictEqual(applyUpdates(plan.updates), 1);
  assert.strictEqual(Adif.isConfirmedRecord(existing[0]), true);
  assert.strictEqual(existing[0].QSL_RCVD, undefined, 'the received fields are untouched');
});

test('the legend button\'s sentence', () => {
  assert.strictEqual(downloadText({ ok: true, imported: 2, updated: 5 }), 'QRZ logbook: 2 new QSOs, 5 QSOs newly confirmed.');
  assert.strictEqual(downloadText({ ok: true, imported: 1, updated: 0 }), 'QRZ logbook: 1 new QSO.');
  assert.strictEqual(downloadText({ ok: true, imported: 0, updated: 1 }), 'QRZ logbook: 1 QSO newly confirmed.');
  assert.strictEqual(downloadText({ ok: true, imported: 0, updated: 0 }), 'QRZ logbook: nothing new.');
  assert.strictEqual(downloadText({ ok: false, error: 'QRZ API key not configured' }), 'QRZ logbook not downloaded: QRZ API key not configured.');
  assert.strictEqual(downloadText(null), '');
});

const main = readSrc(path.join(__dirname, '..', 'main.js'));
test('main.js: the legend QRZ button downloads the logbook first, then fills states', () => {
  const i = main.indexOf("ipcMain.handle('worked-sync'");
  const h = main.slice(i, main.indexOf('\n  });\n', i));
  const q = h.slice(h.indexOf("if (kind === 'qrz')"));
  const dl = q.indexOf('await qrzDownloadLogbook()');
  const fill = q.indexOf('await wasBackfillStates()');
  assert.ok(dl > 0 && fill > dl, 'download, then fill');
  assert.ok(/if \(settings\.qrzApiKey\)/.test(q), 'no key: the logbook is skipped, states still filled');
  assert.ok(/QrzLogbookText\.downloadText\(dl\)/.test(q));
});

test('main.js: Settings\' Download QRZ Logbook and the legend use one function, through the confirmation merge', () => {
  assert.ok(main.includes("ipcMain.handle('qrz-download-logbook', () => qrzDownloadLogbook());"));
  const i = main.indexOf('async function qrzDownloadLogbook()');
  const fn = main.slice(i, main.indexOf('\n  }\n', i));
  assert.ok(/importQsoRecords\(records\)/.test(fn), 'merges confirmations (mergeConfirmations defaults on)');
});

test('the legend tooltip says the QRZ button downloads the logbook', () => {
  const ov = readSrc(path.join(__dirname, '..', 'lib', 'worked-overlay.js'));
  assert.ok(ov.includes('title="Download your QRZ logbook: new QSOs, and the QSOs QRZ shows as confirmed.'));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
