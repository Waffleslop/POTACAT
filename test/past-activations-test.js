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
test('ECHOCAT: the list goes to the device that asked, not to a guest or another device', () => {
  const got = [];
  const asker = { readyState: 1, _authenticated: true }, guest = { readyState: 1, _authenticated: true, _passSession: {} };
  const P = RemoteServer.prototype;
  const self = { _client: guest, _clients: new Set([asker, guest]), _requestWs: asker, _replyWs: P._replyWs, _openClients: P._openClients, _sendToAll: P._sendToAll, _sendTo: (ws, msg) => got.push([ws, msg]) };
  P.sendPastActivations.call(self, past.getPastActivations());
  assert.strictEqual(got.length, 1);
  assert.strictEqual(got[0][0], asker);
  assert.strictEqual(got[0][1].type, 'past-activations');
  assert.strictEqual(got[0][1].data.length, 3);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
