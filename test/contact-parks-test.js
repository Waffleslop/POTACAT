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
const AdifMode = require('../lib/adif-mode');
const PastActivationAdif = require('../lib/past-activation-adif');
const LogFreqField = require('../lib/log-freq-field');
const { buildAdifRecord } = require('../lib/adif-writer');
const { parseAllRawQsos } = require('../lib/adif');
const { expandContact } = require('../lib/qso-expand');
const { readSrc } = require('./_src');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
const R = (f) => readSrc(path.join(__dirname, '..', f)).replace(/\r\n/g, '\n');
const cut = (src, a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert.ok(i >= 0 && j > i, 'not found: ' + a); return src.slice(i, j); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-parks-'));
const read = (adif) => { const f = path.join(tmp, 'x.adi'); fs.writeFileSync(f, adif); return parseAllRawQsos(f); };
const listing = (qsos) => qsos.map((q) => `${q.CALL} ${q.MY_SIG || ''} ${q.MY_SIG_INFO || ''}`.trim()).sort();

const past = require('../main/past-activations')({ app: { getPath: () => tmp }, ipcMain: { handle() {} }, getSettings: () => ({}), getWin: () => null, sendCatLog() {} });
const field = (k, v) => `<${k}:${v.length}>${v}`;
const rec = (call, time, park, more = {}) => Object.entries({ CALL: call, QSO_DATE: '20261201', TIME_ON: time, BAND: '20m', MODE: 'CW', FREQ: '14.0305', ...(park ? { MY_SIG: 'POTA', MY_SIG_INFO: park } : {}), ...more }).map(([k, v]) => field(k, v)).join('') + '<EOR>\n';
const activations = (...recs) => { fs.writeFileSync(path.join(tmp, 'potacat_qso_log.adi'), 'test\n<EOH>\n' + recs.join('')); return past.getPastActivations(); };

// The code the windows run, taken from their files.
const app = R('renderer/app.js'), web = R('renderer/remote.js');
const desktopQsos = new Function('LogFreqField', 'ContactParks', 'myCallsign', cut(app, 'function activationRefList(act)', "/** Export a past activation's QSOs as ADIF */") + 'return buildActivationAdifQsos;')(LogFreqField, ContactParks, 'K1ABC');
const desktopFile = (act) => read('x\n<EOH>\n' + desktopQsos(act).map(buildAdifRecord).join('\n'));
const webFile = (act) => read(PastActivationAdif.toAdif(act, 'K1ABC'));
const resumed = new Function('ContactParks', 'LogFreqField', 'activation', "const myCallsign = 'K1ABC'; let activatorContacts;" + cut(app, '  activatorContacts = activation.contacts.map(', '  // Hide history panel') + 'return activatorContacts;');
const liveFile = (contacts) => read('x\n<EOH>\n' + contacts.flatMap((c) => c.qsoDataList).map(buildAdifRecord).join('\n'));
const everyExport = (act) => [desktopFile(act), webFile(act), liveFile(resumed(ContactParks, LogFreqField, act))].map(listing);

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
  assert.ok(app.includes('const qsos = activatorContacts.flatMap(c => c.qsoDataList || (c.qsoData ? [c.qsoData] : []));'), 'the live export writes the saved records');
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

// ECHOCAT Web's export of the running activation, run as the page runs it.
function webLive({ session = [], queue = [], ref = 'US-0002', sig = 'POTA' }) {
  let text = '';
  new Function('ContactParks', 'AdifMode', 'sessionContacts', 'offlineQueue', 'activationRef', 'activationSig', 'phoneGrid', 'Blob', 'URL', 'document', 'showLogToast',
    cut(web, '  /** One record for each park saved with the contact', '  // Refresh spot ages every 30s') + 'exportAdif();')(
    ContactParks, AdifMode, session, queue, ref, sig, 'FN31', class { constructor(parts) { text = parts.join(''); } }, { createObjectURL: () => '', revokeObjectURL() {} }, { createElement: () => ({ click() {} }) }, () => {});
  return listing(read(text));
}
test('ECHOCAT Web, running activation: the parks saved, not the park set now', () => {
  const c = (callsign, myRefs) => ({ callsign, freqKhz: '14030.5', mode: 'CW', band: '20m', timeUtc: '120000', ...(myRefs ? { myRefs } : {}) });
  const a = { ref: 'US-0001', sig: 'POTA' }, b = { ref: 'US-0002', sig: 'POTA' };
  assert.deepStrictEqual(webLive({ session: [c('W1AAA', [a]), c('W1BBB', [a, b]), c('W1CCC', [])] }), ['W1AAA POTA US-0001', 'W1BBB POTA US-0001', 'W1BBB POTA US-0002', 'W1CCC']);
  assert.deepStrictEqual(webLive({ queue: [{ callsign: 'W1AAA', freqKhz: '14030.5', mode: 'CW', _ts: '2026-12-01T12:00:00Z', mySig: 'POTA', mySigInfo: 'US-0001' }] }), ['W1AAA POTA US-0001'], 'a contact waiting for the desktop');
  assert.deepStrictEqual(webLive({ session: [c('W1AAA', [])], ref: 'My garden', sig: '' }), ['W1AAA  My garden'], 'a named place is still noted');
});
test('the desktop tells ECHOCAT which parks each contact was saved with', () => {
  const main = R('main.js');
  assert.strictEqual(main.split('remoteServer.addSessionContact({').length - 1, 2);
  for (const block of main.split('remoteServer.addSessionContact({').slice(1)) assert.match(block.slice(0, 400), /myRefs: ContactParks\.fromRecords\(/);
  assert.match(cut(web, 'function handleLogOkContact(msg)', '// --- Contact List ---'), /myRefs: ContactParks\.fromRecords\(msg\.records\)/);
  assert.deepStrictEqual(ContactParks.fromRecords([{ mySig: 'POTA', mySigInfo: 'US-0001' }, { mySig: 'POTA', mySigInfo: 'US-0001' }, { mySig: 'WWFF', mySigInfo: 'KFF-0001' }, {}]), [{ ref: 'US-0001', sig: 'POTA' }, { ref: 'KFF-0001', sig: 'WWFF' }]);
});
test('both pages load the rule before what uses it', () => {
  const html = R('renderer/remote.html');
  assert.ok(html.includes('<!-- contact-parks-js -->') && html.indexOf('<!-- contact-parks-js -->') < html.indexOf('<!-- past-activation-adif-js -->'));
  assert.ok(R('lib/remote-server.js').includes("['contact-parks-js', 'contact-parks.js']"));
  const index = R('renderer/index.html');
  assert.ok(index.includes('src="../lib/contact-parks.js"') && index.indexOf('src="../lib/contact-parks.js"') < index.indexOf('src="app.js"'));
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
