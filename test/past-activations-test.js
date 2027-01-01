#!/usr/bin/env node
'use strict';
// ECHOCAT's list of past activations was always empty (#1442), and the parks
// this station has activated were not read again when an activation ended by
// itself (#1443): both called functions that lived inside main.js's start-up
// block, out of their reach. test/main-process-names-test.js holds that every
// name is within reach; this runs the two for real, on a log file.
// Run: node test/past-activations-test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { RemoteServer } = require('../lib/remote-server');
const start = require('../main/past-activations');
const PastActivationAdif = require('../lib/past-activation-adif');
const { buildAdifRecord } = require('../lib/adif-writer');
const { parseAllRawQsos } = require('../lib/adif');
const { readSrc } = require('./_src');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-past-'));
const field = (k, v) => `<${k}:${v.length}>${v}`;
const rec = (call, time, park, date = '20261201') => [['CALL', call], ['QSO_DATE', date], ['TIME_ON', time], ['BAND', '20m'], ['MODE', 'CW'],
  ...(park ? [['MY_SIG', 'POTA'], ['MY_SIG_INFO', park]] : [])].map(([k, v]) => field(k, v)).join('') + '<EOR>\n';
const writeLog = (...recs) => fs.writeFileSync(path.join(tmp, 'potacat_qso_log.adi'), 'test\n<EOH>\n' + recs.join(''));

const handlers = {}, sent = [];
let settings = null, win = null; // as in main.js: both are set after the file is started
const past = start({
  app: { getPath: () => tmp }, ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } },
  getSettings: () => settings, getWin: () => win, sendCatLog() {},
});
settings = {};
win = { isDestroyed: () => false, webContents: { send: (ch, data) => sent.push([ch, data]) } };

test('no log yet: an empty list, no error', () => {
  assert.deepStrictEqual(past.getPastActivations(), []);
});
test('the activations in the log are listed, newest first, without ordinary contacts', () => {
  writeLog(rec('W1AAA', '120000', 'US-0001'), rec('W1BBB', '120500', 'US-0001'), rec('W1CCC', '130000', null), rec('W1DDD', '140000', 'US-0002', '20261205'));
  const list = past.getPastActivations();
  assert.deepStrictEqual(list.map((a) => [a.parkRef, a.date, a.contacts.map((c) => c.callsign)]),
    [['US-0002', '20261205', ['W1DDD']], ['US-0001', '20261201', ['W1AAA', 'W1BBB']]]);
  assert.deepStrictEqual(handlers['get-past-activations'](), list, 'the main window gets the same list');
});
test('a reload sends the main window the parks activated since', () => {
  past.loadActivatedParks();
  assert.deepStrictEqual(handlers['get-activated-parks']().map(([ref]) => ref).sort(), ['US-0001', 'US-0002']);
  fs.appendFileSync(path.join(tmp, 'potacat_qso_log.adi'), rec('W1EEE', '150000', 'US-0003', '20261206'));
  past.loadActivatedParks();
  const [channel, entries] = sent[sent.length - 1];
  assert.strictEqual(channel, 'activated-parks');
  assert.ok(entries.some(([ref, p]) => ref === 'US-0003' && p.qsoCount === 1));
});
test('every park of a multi-park activation counts as activated, not only the first', () => {
  writeLog(rec('W1AAA', '120000', 'US-0001'), rec('W1AAA', '120000', 'US-0007'));
  assert.strictEqual(past.getPastActivations().length, 1, 'one activation');
  assert.deepStrictEqual([...past.loadActivatedParks().keys()].sort(), ['US-0001', 'US-0007']);
});
// What the desktop's own export writes for the entry (renderer/app.js), without
// what its main process adds from the park list, and the random id.
const appJs = readSrc(path.join(__dirname, '..', 'renderer', 'app.js')).replace(/\r\n/g, '\n');
const desktopQsos = new Function('LogFreqField', 'ContactParks', 'myCallsign', appJs.slice(appJs.indexOf('function activationRefList(act)'), appJs.indexOf("/** Export a past activation's QSOs as ADIF */")) + 'return buildActivationAdifQsos;')(require('../lib/log-freq-field'), require('../lib/contact-parks'), 'K1ABC');
const parse = (adif) => { const f = path.join(tmp, 'x.adi'); fs.writeFileSync(f, adif); return parseAllRawQsos(f).map((q) => { const o = { ...q }; delete o.APP_POTACAT_UUID; return o; }); };
test('the browser exports a past activation as the desktop does: each park, its own program', () => {
  const contact = { callsign: 'W1AAA', timeOn: '1200', freq: '14.0745', mode: 'JS8', adifMode: 'MFSK', submode: 'JS8', band: '20m', rstSent: '-05', rstRcvd: '-10', name: 'Al', sig: 'POTA', sigInfo: 'US-0100', myRig: 'Rig', myAntenna: 'EFHW', myGridsquare: 'FN31' };
  for (const parkRefs of [[{ ref: 'US-0001', sig: 'POTA' }, { ref: 'USFF-0001', sig: 'WWFF' }], [{ ref: 'W4C/CM-001', sig: 'SOTA' }], undefined]) {
    const myRefs = parkRefs || [{ ref: 'US-0001', sig: 'POTA' }]; // saved at every park
    const act = { parkRef: 'US-0001', sig: 'POTA', date: '20261201', parkRefs, contacts: [{ ...contact, myRefs }, { ...contact, myRefs, callsign: 'W1BBB', timeOn: '120500', mode: 'CW', adifMode: 'CW', submode: '', sig: '', sigInfo: '' }] };
    const web = parse(PastActivationAdif.toAdif(act, 'K1ABC'));
    assert.deepStrictEqual(web, parse('x\n<EOH>\n' + desktopQsos(act).map(buildAdifRecord).join('\n')));
    assert.deepStrictEqual(web.map((q) => [q.CALL, q.MY_SIG, q.MY_SIG_INFO]), ['W1AAA', 'W1BBB'].flatMap((c) => myRefs.map((r) => [c, r.sig, r.ref])));
  }
});
test('the browser card names every park, and the page gets the shared rule', () => {
  assert.strictEqual(PastActivationAdif.refText({ parkRefs: [{ ref: 'US-0001' }, { ref: 'US-0007' }] }), 'US-0001 + US-0007');
  const R = (f) => readSrc(path.join(__dirname, '..', f));
  const web = R('renderer/remote.js'), html = R('renderer/remote.html');
  assert.ok(web.includes('esc(PastActivationAdif.refText(act))') && web.includes('PastActivationAdif.toAdif(act, myCallsign)'));
  assert.ok(R('lib/remote-server.js').includes("['past-activation-adif-js', 'past-activation-adif.js']"));
  assert.ok(html.indexOf('<!-- adif-mode-js -->') < html.indexOf('<!-- past-activation-adif-js -->') && html.includes('<!-- adif-mode-js -->'));
});
test('ECHOCAT: the list and the map go to the device that asked, not to a guest or another device', () => {
  const got = [];
  const asker = { readyState: 1, _authenticated: true }, guest = { readyState: 1, _authenticated: true, _passSession: {} };
  const P = RemoteServer.prototype;
  const self = { _client: guest, _clients: new Set([asker, guest]), _requestWs: asker, _replyWs: P._replyWs, _openClients: P._openClients, _sendToAll: P._sendToAll, _sendTo: (ws, msg) => got.push([ws, msg]) };
  const map = { parkRef: 'US-0001', park: null, resolvedContacts: [] };
  P.sendPastActivations.call(self, past.getPastActivations());
  P.sendActivationMapData.call(self, map);
  assert.ok(got.length === 2 && got.every(([ws]) => ws === asker), 'the asker, once each');
  assert.strictEqual(got[0][1].type, 'past-activations');
  assert.strictEqual(got[0][1].data.length, 1);
  assert.deepStrictEqual(got[1][1], { type: 'activation-map-data', data: map }, "the shape the phone app's recap reads");
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
