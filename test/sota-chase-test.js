'use strict';
const { readSrc } = require('./_src');
// GitHub #191: a hunter contact with an activator spotted on BOTH POTA and
// SOTA never reached SOTAdata. The Log QSO window picks POTA as the primary
// program (sig=POTA, sigInfo=park) and the summit rides along in `sotaRef`;
// the upload gate in main.js only fired on sig === 'SOTA', silently.
// #1388 took the upload itself out: the same summits decide who is told.
// lib/sota.js sotaChaseSummits(q) is now the one definition of which summits
// a saved record chases. Run: node test/sota-chase-test.js
const assert = require('assert');
const path = require('path');
const { sotaChaseSummits, chaseNotUploadedNotice } = require('../lib/sota');
const Sota = require('../lib/sota');
const vm = require('vm');
const { expandContact } = require('../lib/qso-expand');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}

const ROOT = path.join(__dirname, '..');

test('a POTA-primary record carrying sotaRef chases that summit (#191)', () => {
  assert.deepStrictEqual(
    sotaChaseSummits({ sig: 'POTA', sigInfo: 'US-1234', sotaRef: 'W2/GC-001' }),
    ['W2/GC-001']);
});

test('sotaRef is split, trimmed, upper-cased and de-duplicated', () => {
  assert.deepStrictEqual(
    sotaChaseSummits({ sig: 'POTA', sigInfo: 'US-1234', sotaRef: ' w2/gc-001, W2/GC-002 ,w2/gc-001' }),
    ['W2/GC-001', 'W2/GC-002']);
});

test('the second record of a two-park contact (skipLogbookForward) chases nothing: one QSO, one chase', () => {
  assert.deepStrictEqual(
    sotaChaseSummits({ sig: 'POTA', sigInfo: 'US-5678', sotaRef: 'W2/GC-001', skipLogbookForward: true }),
    []);
});

test('a sig=SOTA record chases its sigInfo, skipLogbookForward or not (unchanged behaviour)', () => {
  assert.deepStrictEqual(sotaChaseSummits({ sig: 'SOTA', sigInfo: 'W2/GC-001' }), ['W2/GC-001']);
  assert.deepStrictEqual(
    sotaChaseSummits({ sig: 'SOTA', sigInfo: 'w2/gc-001', skipLogbookForward: true }),
    ['W2/GC-001']);
});

test('a plain POTA record, or no record, chases nothing', () => {
  assert.deepStrictEqual(sotaChaseSummits({ sig: 'POTA', sigInfo: 'US-1234' }), []);
  assert.deepStrictEqual(sotaChaseSummits({ sig: 'POTA', sigInfo: 'US-1234', sotaRef: '' }), []);
  assert.deepStrictEqual(sotaChaseSummits({ sig: 'SOTA', sigInfo: '' }), []);
  assert.deepStrictEqual(sotaChaseSummits({}), []);
  assert.deepStrictEqual(sotaChaseSummits(null), []);
});

test('end to end: a hunter logs an activator at two parks and a summit -> exactly one chase', () => {
  // The Log QSO window's shape for a POTA+SOTA spot: POTA primary, both
  // parks in sigInfo, the summit in sotaRef (renderer/app.js Save).
  const entry = {
    callsign: 'N2ETH', frequency: '14285', mode: 'SSB', band: '20m',
    sig: 'POTA', sigInfo: 'US-1234,US-5678', potaRef: 'US-1234', sotaRef: 'W2/GC-001',
  };
  const records = expandContact(entry, { now: Date.UTC(2026, 10, 7, 15, 0) });
  assert.strictEqual(records.length, 2, 'one record per park');
  assert.ok(records.every((r) => r.sotaRef === 'W2/GC-001'), 'the summit rides on every POTA record (ADIF SOTA_REF)');
  const chased = records.flatMap((r) => sotaChaseSummits(r));
  assert.deepStrictEqual(chased, ['W2/GC-001'], 'uploaded once, from the forwarded record only');
});

// #1388: SOTA's sign-in answers "Client not allowed for direct access grants",
// so every upload failed and only the verbose log said so.
const ROOT_FILE = (f) => readSrc(path.join(ROOT, f));

test('#1388: the refused sign-in is gone: no username or password leaves POTACAT', () => {
  assert.strictEqual(Sota.SotaUploader, undefined, 'the uploader that posted the login is removed');
  const lib = ROOT_FILE('lib/sota.js');
  for (const s of ['sso.sota.org.uk', 'grant_type', 'sotawatch', '/uploads', "'POST'"]) assert.ok(!lib.includes(s), 'lib/sota.js still has ' + s);
  const main = ROOT_FILE('main.js');
  assert.ok(!/sotaUploader|settings\.sotaPassword/.test(main), 'main.js neither configures nor calls an uploader');
});

test('#1388: a saved SOTA contact says it was not uploaded, is safe, and where to enter it', () => {
  const n = chaseNotUploadedNotice(['N2ETH'], ['W2/GC-001']);
  for (const want of ['N2ETH', 'W2/GC-001', 'safe in your POTACAT log', 'sotadata.org.uk', 'by hand']) assert.ok(n.message.includes(want), 'message names ' + want);
  assert.ok(/^\[SOTA\] Chase not uploaded: N2ETH @ W2\/GC-001\./.test(n.log));
  // Two operators' copies of one contact, or two parks, name the summit once.
  assert.strictEqual(chaseNotUploadedNotice('N2ETH', ['W2/GC-001', 'W2/GC-001']).message.split('W2/GC-001').length, 2);
});

test('#1388: a contact without a summit says nothing', () => {
  assert.strictEqual(chaseNotUploadedNotice('N2ETH', []), null);
  assert.strictEqual(chaseNotUploadedNotice('N2ETH', sotaChaseSummits({ sig: 'POTA', sigInfo: 'US-1234' })), null);
});

test('#1388 main.js: the log line comes before any respot can end the save; one notice per contact, never on the host that forwarded it', () => {
  const src = ROOT_FILE('main.js');
  const save = src.slice(src.indexOf('async function saveQsoRecord('));
  const line = save.indexOf('sendCatLog(sotaNote.log)');
  assert.ok(line > 0 && line < save.indexOf('return { success: true, respotError:'), 'a failed respot must not hide it');
  const log = src.slice(src.indexOf('async function logContact('), src.indexOf('async function saveQsoRecord('));
  assert.ok(/if \(!r\.forwarded\) chased\.push\(\.\.\.sotaChaseSummits\(q\)\)/.test(log), 'a guest\'s contact is not in this log');
  assert.ok(/settings\.sotaUpload \? chaseNotUploadedNotice\(calls, chased\) : null/.test(log), 'only with the upload box ticked');
  assert.ok(log.includes('if (sotaNote) showSotaNotice(sotaNote);'));
});

test('#1388 main.js: a contact forwarded from another POTACAT shows the notice on the desktop that saves it, a local one not twice', () => {
  const src = ROOT_FILE('main.js');
  const save = src.slice(src.indexOf('async function saveQsoRecord('));
  const at = save.indexOf('  const sotaNote = ');
  const step = save.slice(at, save.indexOf('\n\n', at));
  const fnAt = src.indexOf('function showSotaNotice(note) {');
  assert.ok(fnAt > 0);
  const fn = src.slice(fnAt, src.indexOf('\n}\n', fnAt) + 3);
  const run = (origin, sotaUpload) => {
    const sent = [], log = [];
    vm.runInNewContext(fn + step, {
      origin, settings: { sotaUpload }, qsoData: { callsign: 'N2ETH', sig: 'SOTA', sigInfo: 'W2/GC-001' }, sotaChaseSummits, chaseNotUploadedNotice,
      sendCatLog: (m) => log.push(m), win: { isDestroyed: () => false, webContents: { send: (ch, d) => sent.push([ch, d]) } },
    });
    return { sent, log };
  };
  const fwd = run('forwarded-from-host', true);
  assert.strictEqual(fwd.log.length, 1);
  assert.strictEqual(fwd.sent.length, 1);
  assert.strictEqual(fwd.sent[0][0], 'app-notice');
  assert.ok(fwd.sent[0][1].wait && fwd.sent[0][1].message.includes('W2/GC-001'));
  const own = run('local-manual', true);
  assert.deepStrictEqual([own.log.length, own.sent.length], [1, 0], 'logContact shows that one');
  assert.strictEqual(run('forwarded-from-host', false).sent.length, 0, 'only with the upload box ticked');
});

test('#1388 app.js: a notice marked wait comes up after the "Logged" message, not under it', () => {
  const app = ROOT_FILE('renderer/app.js');
  const at = app.indexOf('if (window.api.onAppNotice) {');
  const code = app.slice(at, app.indexOf('\n}\n', at) + 3);
  let handler = null, toast = true;
  const timers = [], shown = [];
  vm.runInNewContext(code, {
    window: { api: { onAppNotice: (cb) => { handler = cb; } } },
    document: { querySelector: () => (toast ? {} : null) },
    setTimeout: (fn) => { timers.push(fn); },
    showLogToast: (m) => { shown.push(m); }, AppMessage: require('../lib/app-message'),
  });
  handler({ message: 'plain' });
  assert.deepStrictEqual(shown, ['plain'], 'other notices still show at once');
  handler({ message: 'sota', wait: true });
  timers.shift()();
  assert.deepStrictEqual(shown, ['plain'], 'the Logged message is still up');
  toast = false;
  timers.shift()();
  assert.deepStrictEqual(shown, ['plain', 'sota']);
});

test('#1388 Settings says uploads do not work now, and no longer promises them', () => {
  const html = ROOT_FILE('renderer/index.html');
  assert.ok(!html.includes('automatically submit it to your SOTAdata chaser log'));
  assert.ok(/id="set-sota-upload"[\s\S]{0,300}Not working right now\./.test(html));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
