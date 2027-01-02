#!/usr/bin/env node
'use strict';
// #155: the Logbook's Send menu. What it offers (greyed with a reason when a
// service is not set up), which log records a request names, the per-QSO
// send, and the wiring in main.js, the preload and the Logbook window.
// Run: node test/logbook-send-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const S = require('../lib/logbook-send');

const root = path.join(__dirname, '..');
const src = (p) => readSrc(path.join(root, p));
let pass = 0, fail = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

test('the menu: six items in order, labels as the issue names them', () => {
  const items = S.menuItems({});
  assert.deepStrictEqual(items.map((i) => i.id), ['resend', 'lotw-upload', 'lotw-download', 'clublog', 'qrz', 'wavelog']);
  assert.deepStrictEqual(items.map((i) => i.label), [
    'Resend to your logger', 'Upload to LoTW (unsent only)', 'Download LoTW confirmations',
    'Upload to Club Log', 'Upload to QRZ Logbook', 'Upload to Wavelog',
  ]);
});

test('nothing set up: every item is shown, greyed, with where to set it up', () => {
  for (const it of S.menuItems({})) {
    assert.strictEqual(it.enabled, false, it.id);
    assert.match(it.reason, /Settings > (Logging|Station)/, it.id);
  }
  const by = Object.fromEntries(S.menuItems({}).map((i) => [i.id, i.reason]));
  assert.strictEqual(by['lotw-upload'], 'Set up LoTW in Settings > Logging.');
  assert.strictEqual(by.qrz, 'Add your QRZ Logbook API key in Settings > Station.');
});

test('everything set up: every item is enabled with no reason', () => {
  const s = {
    logbookType: 'macloggerdx',
    lotwEnable: true, lotwStationLocation: 'Home', lotwLogin: 'k3sbp', lotwPassword: 'x',
    clublogEmail: 'a@b.c', clublogPassword: 'p', myCallsign: 'K3SBP',
    qrzApiKey: 'KEY', wavelogUrl: 'https://log.example.com', wavelogApiKey: 'wl',
  };
  for (const it of S.menuItems(s, { tqslFound: true })) {
    assert.strictEqual(it.enabled, true, it.id);
    assert.strictEqual(it.reason, '', it.id);
  }
});

test('LoTW upload says what is missing: TQSL, then the Station Location', () => {
  assert.match(S.notReadyReason('lotw-upload', { lotwEnable: true, lotwStationLocation: 'Home' }, { tqslFound: false }), /TQSL was not found/);
  assert.match(S.notReadyReason('lotw-upload', { lotwEnable: true }, { tqslFound: true }), /Station Location/);
  assert.strictEqual(S.notReadyReason('lotw-download', { lotwLogin: 'a', lotwPassword: '' }), 'Add your LoTW username and password in Settings > Logging.');
  assert.match(S.notReadyReason('clublog', { clublogEmail: 'a', clublogPassword: 'b' }), /callsign/);
  assert.strictEqual(S.notReadyReason('clublog', { clublogEmail: 'a', clublogPassword: 'b', clublogCallsign: 'K3SBP' }), '');
  assert.match(S.notReadyReason('nope', {}), /Unknown/);
});

const LOG = [
  { CALL: 'K1A', QSO_DATE: '20261219', TIME_ON: '1200', BAND: '20m', MODE: 'SSB' },
  { CALL: 'K1A', QSO_DATE: '20261219', TIME_ON: '1300', BAND: '40m', MODE: 'CW' },
  { CALL: 'W2B', QSO_DATE: '20261218', TIME_ON: '235900', BAND: '20m', MODE: 'FT8', APP_POTACAT_UUID: '11111111-2222-3333-4444-555555555555' },
  { CALL: 'N3C', QSO_DATE: '20261219', TIME_ON: '0100', BAND: '10m', MODE: 'SSB', LOTW_QSL_SENT: 'Y' },
];

test('pickRecords: the records the identities name, in log order, each once', () => {
  const ids = [
    { CALL: 'n3c', QSO_DATE: '20261219', TIME_ON: '010000', BAND: '10M', MODE: 'SSB' },
    { CALL: 'K1A', QSO_DATE: '20261219', TIME_ON: '130000', BAND: '40m', MODE: 'CW' },
    { CALL: 'K1A', QSO_DATE: '20261219', TIME_ON: '1300', BAND: '40m', MODE: 'CW' },
  ];
  assert.deepStrictEqual(S.pickRecords(LOG, ids), [LOG[1], LOG[3]]);
});

test('pickRecords: a uuid decides when both have one; a stale identity names nothing', () => {
  assert.deepStrictEqual(S.pickRecords(LOG, [{ APP_POTACAT_UUID: '11111111-2222-3333-4444-555555555555', CALL: 'W2B', QSO_DATE: '20261218' }]), [LOG[2]]);
  assert.deepStrictEqual(S.pickRecords(LOG, [{ CALL: 'K1A', QSO_DATE: '20261219', TIME_ON: '1400' }]), []);
  assert.deepStrictEqual(S.pickRecords(LOG, [{}, null, 'x']), []);
  assert.deepStrictEqual(S.pickRecords(LOG, undefined), []);
});

test('Upload to LoTW (unsent only): the chosen rows minus the ones marked sent', () => {
  const { unsentOnly } = require('../lib/lotw-auto-upload');
  const ids = LOG.map((q) => require('../lib/qso-identity').of(q));
  assert.deepStrictEqual(unsentOnly(S.pickRecords(LOG, ids)).map((q) => q.CALL), ['K1A', 'K1A', 'W2B']);
});

test('sendEach: counts sent, duplicates and failures, never stops on one failure', async () => {
  const seen = []; const slept = [];
  const res = await S.sendEach(LOG, async (q) => {
    seen.push(q.CALL);
    if (q.CALL === 'W2B') throw new Error('wrong key');
    if (q.CALL === 'N3C') return { duplicate: true };
    return { ok: true };
  }, { sleep: async (ms) => { slept.push(ms); } });
  assert.deepStrictEqual(seen, ['K1A', 'K1A', 'W2B', 'N3C']);
  assert.deepStrictEqual(res, { total: 4, sent: 2, duplicates: 1, failed: [{ call: 'W2B', error: 'wrong key' }] });
  assert.deepStrictEqual(slept, [150, 150, 150], 'a short pause between sends, none after the last');
  assert.strictEqual(S.sendEachMessage('QRZ Logbook', res), 'Sent 2 QSOs to QRZ Logbook; 1 was already there. 1 failed (W2B: wrong key).');
  assert.strictEqual(S.sendEachMessage('Wavelog', { total: 1, sent: 1, duplicates: 0, failed: [] }), 'Sent 1 QSO to Wavelog.');
});

// --- Wiring -----------------------------------------------------------------
const main = src('main.js');
const between = (s, a, b) => { const i = s.indexOf(a); assert.ok(i >= 0, 'missing: ' + a); const j = s.indexOf(b, i + a.length); assert.ok(j > i, 'missing end: ' + b); return s.slice(i, j); };

test('main: the menu and the send are computed in main, with the existing senders', () => {
  assert.ok(/ipcMain\.handle\('logbook-send-menu', \(\) => \{[\s\S]*?LogbookSend\.menuItems\(settings, \{ tqslFound \}\)/.test(main));
  // started and registered with the real things, each in its own place
  assert.ok(/\n  adifExports\.register\(\);/.test(main) && /\n  logbookSend\.register\(\{ lotwUpload, lotwDownloadConfirmations, clublogUpload \}\);/.test(main));
  assert.ok(/windows, settingsOwner, saveSettings, fillActivationExport,\n\}\);/.test(main) && /sendCatLog, qsoLogPath, rawQsoToQsoData, forwardToLogbook, sendToQrzLogbook,\n\}\);/.test(main));
  const h = between(main, "ipcMain.handle('logbook-send', async", '\n  });\n');
  assert.ok(/LogbookSend\.notReadyReason\(service, settings\)/.test(h), 'refused when not set up');
  assert.ok(/lotwDownloadConfirmations\(\{\}\)/.test(h));
  assert.ok(/lotwUpload\(\{[\s\S]*pick: \(all\) => LotwAuto\.unsentOnly\(LogbookSend\.pickRecords\(all, identities\)\)/.test(h), 'LoTW: chosen and unsent only');
  assert.ok(/clublogUpload\(\{ records \}\)/.test(h));
  assert.ok(/resendQsosToLogbook\(records\)/.test(h));
  assert.ok(/sendToQrzLogbook\(rawQsoToQsoData\(q\)\)/.test(h));
  assert.ok(/forwardToLogbook\(rawQsoToQsoData\(q\), \{ \.\.\.settings, logbookType: 'wavelog' \}\)/.test(h));
  assert.ok(!/https\.request|https\.get|net\.connect/.test(h), 'no new network client');
});

test('main: one TQSL upload at a time; the Settings button still sends the whole log', () => {
  assert.ok(/ipcMain\.handle\('lotw-upload', \(_e, opts\) => lotwUpload\(\{\n\s*location: opts && opts\.location, password: opts && opts\.password, tqslPath: opts && opts\.tqslPath,\n\s*\}\)\);/.test(main), 'no pick from the Settings button');
  assert.ok(/if \(_lotwUploading\) return \{ ok: false, busy: true,/.test(main));
  assert.ok(/if \(typeof opts\.pick === 'function'\) \{\n\s*allQsos = opts\.pick\(allQsos\);/.test(main));
});

test('main: the automatic upload is noted on every saved QSO and uses the one rule', () => {
  const save = between(main, 'async function saveQsoRecord(', '\n}\n');
  assert.ok(/if \(lotwAutoTimer && LotwAuto\.autoUploadOn\(settings\)\) lotwAutoTimer\.note\(\);/.test(save));
  const auto = between(main, 'lotwAutoTimer = LotwAuto.createQuietTimer({', '\n  });\n');
  assert.ok(/LotwAuto\.readyForAutoUpload\(q, \{ activeRefs \}\)/.test(auto));
  assert.ok(/const activeRefs = activationParkRefList\(\);/.test(auto));
  assert.ok(/if \(r && r\.busy\) return 'retry';/.test(auto));
});

test('Settings > Logging: the opt-in box sits with the LoTW controls and is saved', () => {
  const html = src('renderer/index.html');
  const lotw = between(html, '<div id="lotw-config"', 'id="set-lotw-login"');
  assert.ok(/<input type="checkbox" id="set-lotw-auto-upload"> Upload to LoTW automatically after logging<\/label>/.test(lotw));
  const app = src('renderer/app.js');
  assert.ok(/setLotwAutoUpload\.checked = s\.lotwAutoUpload === true;/.test(app), 'off unless saved on');
  assert.ok(/lotwAutoUpload: setLotwAutoUpload\.checked,/.test(app));
});

test('Logbook window: a Send button and a row right-click open the same menu', () => {
  const html = src('renderer/qso-popout.html');
  assert.ok(/<button class="qso-export-btn" id="qso-send"[^>]*>Send<\/button>/.test(html));
  assert.ok(!/id="qso-resend"/.test(html), 'the old Resend to Logbook button is gone');
  assert.ok(/<div id="qso-send-menu" class="qso-send-menu hidden" role="menu"><\/div>/.test(html));
  const js = src('renderer/qso-popout.js');
  assert.ok(/document\.getElementById\('qso-send'\)\.addEventListener\('click'[\s\S]*?openSendMenu\(/.test(js));
  assert.ok(/tbody\.addEventListener\('contextmenu'[\s\S]*?openSendMenu\(e\.clientX, e\.clientY\)/.test(js));
  assert.ok(/selectedIdxs\.size > 0 \? filtered\.filter\(\(q\) => selectedIdxs\.has\(q\.idx\)\) : filtered/.test(js), 'selected rows, else the rows shown');
  assert.ok(/rows\.map\(\(q\) => QsoIdentity\.of\(q\)\)/.test(js), 'identities, not whole records');
  assert.ok(/why\.textContent = it\.reason;/.test(js), 'the reason is shown, not hidden in a tooltip');
  const pre = src('preload-qso-popout.js');
  assert.ok(/logbookSendMenu: \(\) => ipcRenderer\.invoke\('logbook-send-menu'\)/.test(pre));
  assert.ok(/logbookSend: \(req\) => ipcRenderer\.invoke\('logbook-send', req\)/.test(pre));
  // Theme colours only (existing CSS variables).
  const css = between(html, '.qso-send-menu {', '.qso-table td input {');
  assert.ok(!/#[0-9a-f]{3,6}\b/i.test(css), 'no new colours');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
