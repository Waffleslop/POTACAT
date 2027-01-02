#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// "Log as" another operator (KD9WI 2026-10-16: two hams sharing one shack PC,
// taking turns on the radio, each QSO into its own operator's logbook and
// QRZ without switching operators). Policy is lib/log-as.js; main.js writes
// into the other operator's profile logbook with their settings and journals
// the change under their cloud account. Run: node test/log-as-test.js
require('./ws-stub-if-missing');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const LogAs = require('../lib/log-as');
const { ownerIdFor } = require('../lib/cloud-ipc');
const P = require('../lib/echocat-protocol');

const R = (f) => readSrc(path.join(__dirname, '..', f)).replace(/\r\n/g, '\n');
let passed = 0, failed = 0;
const pending = [];
function test(name, fn) {
  const ok = () => { passed++; console.log('  ok  ' + name); };
  const bad = (e) => { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); };
  try { const r = fn(); if (r && r.then) pending.push(r.then(ok, bad)); else ok(); } catch (e) { bad(e); }
}
console.log('Log as another operator');

const ctx = { activeCall: 'KD9WI', profiles: ['KD9WI', 'W9XYZ', 'LZ3AW/P'] };

test('after a save: when the phone\'s list is updated', () => {
  const main = R('main.js');
  const from = main.indexOf('  try {\n', main.indexOf('BUG-N3VD-20260701.\n', main.indexOf('async function saveQsoRecord(')));
  const block = main.slice(from, main.indexOf('\n  }\n', main.indexOf('Broadcast to mobile clients failed', from)) + 4);
  const run = (logAs, hasLogClient = true) => {
    const read = [], sent = [];
    new Function('logAs', 'remoteServer', 'ops', 'path', 'app', 'parseAllRawQsos', 'CallZones', 'callZonesOf', 'console', block)(
      logAs, { running: true, hasClient: () => true, hasLogClient: () => hasLogClient, sendQsoAdded: (q) => { sent.push(q.CALL); return true; }, sendAllQsos: () => sent.push('all') },
      { adifLogPath: 'some.adi' }, path, null, (p) => { read.push(p); return [{ CALL: 'N8PFK' }]; }, { withQsoZones: (x) => x }, null, { warn(...a) { throw new Error(a.join(' ')); } });
    return { read, sent };
  };
  assert.deepStrictEqual(run(null), { read: ['some.adi'], sent: ['N8PFK'] });
  assert.deepStrictEqual(run({ call: 'W9XYZ' }), { read: [], sent: [] });
  assert.deepStrictEqual(run(null, false), { read: [], sent: [] }, 'only a guest is connected: the log is not even read');
});
test('after a save: whose log each copy went into, and the session list on the phone', async () => {
  const main = R('main.js');
  const fn = (name) => { const i = main.indexOf(`function ${name}(`); return main.slice(i, main.indexOf('\n}\n', i) + 2); };
  const loop = main.slice(main.indexOf("  const activeCall = String(settings.myCallsign || '').toUpperCase();\n  for (const rec of records)"), main.indexOf('  const sotaNote = settings.sotaUpload'));
  const say = main.match(/announceActivationContact\(written, .*\);(?= \} catch)/)[0];
  const Announce = require('../lib/activation-announce');
  const run = async (logAs, activeProfile = 'KD9WI') => {
    const phone = [], shown = [];
    const src = `${fn('resolveLogAsForSave')}\n${fn('bookOfCopy')}\n${fn('announceActivationContact')}
      const operatorSettingsFor = () => ({}), written = [], chased = [], afters = []; let first, failure;
      const saveQsoRecord = async (q) => { const w = resolveLogAsForSave(q); q.to = w ? w.call : 'active'; return { success: true }; };
      return (async () => { ${loop}\n ${say} return written.map((q) => [q.to, q.bookOf]); })();`;
    const rec = { callsign: 'N8PFK', band: '20M', frequency: '14250', timeOn: '1200', mySig: 'POTA', mySigInfo: 'US-0001', logAs };
    const names = { settings: { myCallsign: 'KD9WI', activeProfile }, LogAs, records: [rec], opts: {}, ActivationAnnounce: Announce,
      listProfiles: () => ctx.profiles, liveActivationMyRefs: () => [{ sig: 'POTA', ref: 'US-0001' }], sotaChaseSummits: () => [],
      win: { isDestroyed: () => false, webContents: { send: (_c, m) => shown.push(m.qsoDataList.length) } },
      ContactParks: require('../lib/contact-parks'),
      remoteServer: { running: true, getSessionContacts: () => [], addSessionContact: (c) => phone.push(c.callsign), sendSessionContacts() {} } };
    const books = await new Function(...Object.keys(names), src)(...Object.values(names));
    return { books, phone, shown };
  };
  const me = ['active', 'KD9WI'], other = ['W9XYZ', 'W9XYZ'];
  assert.deepStrictEqual(await run(''), { books: [me], phone: ['N8PFK'], shown: [1] });
  assert.deepStrictEqual(await run('KD9WI'), { books: [me], phone: ['N8PFK'], shown: [1] });
  assert.deepStrictEqual(await run('W9XYZ'), { books: [other], phone: [], shown: [1] });
  assert.deepStrictEqual(await run('W9XYZ,KD9WI'), { books: [other, me], phone: ['N8PFK'], shown: [2] });
  assert.deepStrictEqual(await run('KD9WI,W9XYZ'), { books: [me, other], phone: ['N8PFK'], shown: [2] });
});
test('no request = the active operator', () => {
  assert.strictEqual(LogAs.resolveLogAs('', ctx), null);
  assert.strictEqual(LogAs.resolveLogAs(undefined, ctx), null);
  assert.strictEqual(LogAs.resolveLogAs(null, ctx), null);
});
test('naming the active operator = the active operator (nothing special to do)', () => {
  assert.strictEqual(LogAs.resolveLogAs('kd9wi', ctx), null);
  assert.strictEqual(LogAs.resolveLogAs(' KD9WI ', ctx), null);
});
test('another operator on this machine resolves, case-insensitively', () => {
  assert.deepStrictEqual(LogAs.resolveLogAs('w9xyz', ctx), { call: 'W9XYZ' });
  assert.deepStrictEqual(LogAs.resolveLogAs('lz3aw/p', ctx), { call: 'LZ3AW/P' });
});
test('an operator not set up here is refused with a sentence that says where to add them', () => {
  const r = LogAs.resolveLogAs('N0CALL', ctx);
  assert.ok(r && r.error, 'refused');
  assert.ok(/N0CALL/.test(r.error) && /Add operator/.test(r.error), r.error);
});
test('no profiles at all (pre-migration install): any other call is refused, never written somewhere', () => {
  const r = LogAs.resolveLogAs('W9XYZ', { activeCall: 'KD9WI', profiles: [] });
  assert.ok(r && r.error);
});

test('operatorSettings: profile under global, global wins, callsign and log path defaulted', () => {
  const s = LogAs.operatorSettings(
    { myCallsign: 'w9xyz', qrzApiKey: 'their-key', rigs: 'profile-copy', grid: 'EN51' },
    { rigs: 'machine-list', activeProfile: 'KD9WI' },
    { call: 'W9XYZ', profileLogPath: '/p/W9XYZ/potacat_qso_log.adi' }
  );
  assert.strictEqual(s.rigs, 'machine-list', 'global key wins, as loadSettings does for the active operator');
  assert.strictEqual(s.qrzApiKey, 'their-key');
  assert.strictEqual(s.grid, 'EN51');
  assert.strictEqual(s.adifLogPath, '/p/W9XYZ/potacat_qso_log.adi', 'never the active operator\'s file');
  assert.strictEqual(s.myCallsign, 'w9xyz', 'a set callsign is left as stored');
  const blank = LogAs.operatorSettings({}, {}, { call: 'W9XYZ', profileLogPath: '/p/W9XYZ/potacat_qso_log.adi' });
  assert.strictEqual(blank.myCallsign, 'W9XYZ', 'a hand-edited profile with no call logs under the profile call');
  assert.strictEqual(blank.adifLogPath, '/p/W9XYZ/potacat_qso_log.adi');
});
test('logAsSuffix', () => {
  assert.strictEqual(LogAs.logAsSuffix(''), '');
  assert.strictEqual(LogAs.logAsSuffix('w9xyz'), ' for W9XYZ');
});

test('ownerIdFor: the other operator\'s cloud account from THEIR settings; signed out = null', () => {
  assert.strictEqual(ownerIdFor({}), null);
  assert.strictEqual(ownerIdFor({ cloudUser: { id: 'u1' } }), null, 'no token = signed out, even with a cached user');
  assert.strictEqual(ownerIdFor({ cloudAccessToken: 'x.y.z', cloudUser: { id: 'u1', email: 'A@B.C' } }), 'u1');
  const payload = Buffer.from(JSON.stringify({ sub: 'sub-42' })).toString('base64url');
  assert.strictEqual(ownerIdFor({ cloudAccessToken: 'h.' + payload + '.s' }), 'sub-42');
  assert.strictEqual(ownerIdFor({ cloudAccessToken: 'not-a-jwt', cloudUser: { email: 'A@B.C' } }), 'a@b.c');
});

// --- Wire ---
test('protocol: S2C operators {active, profiles}; log-qso has no fixed field list so logAs rides through', () => {
  const m = P.MESSAGES ? P.MESSAGES['operators'] : (P.messages && P.messages['operators']);
  assert.ok(m, 'operators registered');
  assert.ok(m.fields && m.fields.active && m.fields.profiles);
  const src = R('lib/echocat-protocol.js');
  assert.ok(/'operators': \{ dir: Dir\.S2C, feature: 'logging'/.test(src));
  assert.ok(/'log-qso': \{ dir: Dir\.C2S, feature: 'logging' \}/.test(src), 'log-qso stays open-shaped');
});
test('server: advertises log-as, hydrates operators at connect, never to a Guest Pass', () => {
  const src = R('lib/remote-server.js');
  assert.ok(/'log-as',/.test(src), 'capability');
  assert.ok(/this\._echoSpotHides\(ws\);\n\s*this\._echoOperators\(ws\);/.test(src), 'hydrated beside spot-hides');
  assert.ok(/_echoOperators\(ws\) \{\n\s*if \(!this\._operators \|\| ws\._passSession\) return;/.test(src), 'guest never gets the list');
});

// --- main.js (source guards: the write path cannot be driven without Electron) ---
const main = R('main.js');
const save = main.slice(main.indexOf('async function saveQsoRecord(qsoData, opts) {'));
const saveBody = save.slice(0, save.indexOf('\n}\n'));
const fwdLib = R('lib/logger-forward.js'); // the external-logger fan-out saveQsoRecord calls (#267)
test('saveQsoRecord resolves logAs first and reads identity, logbook and uploads from `ops`', () => {
  assert.ok(/const logAs = resolveLogAsForSave\(qsoData\);/.test(saveBody));
  assert.ok(/const ops = logAs \? logAs\.settings : settings;/.test(saveBody));
  for (const k of ['myCallsign', 'adifLogPath', 'qrzApiKey', 'qrzLogbook', 'sendToLogbook', 'logbookType', 'defaultPower', 'grid', 'extraUdpEnabled']) {
    assert.ok(!new RegExp('\\bsettings\\.' + k + '\\b').test(saveBody), 'settings.' + k + ' must be ops.' + k + ' inside saveQsoRecord');
  }
  // #267: the fan-out moved to lib/logger-forward.js (the Cloud pull shares
  // it); saveQsoRecord hands it `ops`, and it hands `ops` to each sender.
  assert.ok(/LoggerForward\.forwardToLoggers\(qsoData, ops, loggerForwardDeps\(\)\)/.test(saveBody), 'the fan-out gets ops');
  assert.ok(/d\.forwardToLogbook\(qsoData, ops\)/.test(fwdLib) && /d\.sendToQrzLogbook\(qrzQso, ops\)/.test(fwdLib)); // QRZ gets its own copy (#805), still with ops
  for (const k of ['sendToLogbook', 'logbookType', 'qrzApiKey', 'qrzLogbook', 'extraUdpEnabled']) {
    assert.ok(!new RegExp('\\bsettings\\.' + k + '\\b').test(fwdLib), 'settings.' + k + ' must be ops.' + k + ' in the fan-out');
  }
  assert.ok(/stationLocationFillFor\(qsoData, ops\)/.test(saveBody), 'station fill (activation + own county) reads the operator being logged for');
});
test('the record is the other operator\'s: OPERATOR and STATION_CALLSIGN forced, journaled under their account', () => {
  assert.ok(/if \(logAs\) \{\n\s*qsoData\.operator = logAs\.call;\n\s*qsoData\.stationCallsign = logAs\.call;/.test(saveBody));
  // #245: the sink also names their profile (the journal is per profile).
  assert.ok(/const sink = logAs \? logAsLogSink\(ops(, logAs\.call)?\) : qsoLogSink;/.test(saveBody));
  assert.ok(/function logAsLogSink\(ops(, call)?\) \{\n\s*return \(changes\) => \{ if \(cloudIpc\) cloudIpc\.recordLogChangesFor\(cloudIpc\.ownerIdFor\(ops\), changes(, call)?\); \};/.test(main));
});
test('the active operator\'s caches are untouched by a QSO logged for someone else', () => {
  assert.ok(/if \(!logAs && qsoData\.callsign\) \{\n\s*const call = qsoData\.callsign\.toUpperCase\(\);/.test(saveBody), 'worked QSOs');
  assert.ok(/if \(!logAs && loggedParkRef && !currentWorkedParks\(\)\.has\(loggedParkRef\)\)/.test(saveBody), 'worked parks');
  assert.ok(/if \(!logAs\) checkEventQso\(qsoData\);/.test(saveBody), 'event progress');
  assert.ok(/if \(!logAs\) scheduleContestHistoryRebuild\(\);/.test(saveBody), 'contest history');
  assert.ok(/if \(!logAs && !qsoData\.eventId && qsoData\.callsign\)/.test(saveBody), 'event stamping');
});
test('resolveLogAsForSave strips logAs from the record and checks the profile exists', () => {
  assert.ok(/function resolveLogAsForSave\(qsoData\) \{[\s\S]*?delete qsoData\.logAs;[\s\S]*?profiles: listProfiles\(\),/.test(main));
  assert.ok(/function operatorSettingsFor\(call\) \{[\s\S]*?_readJsonSafe\(profileSettingsPath\(c\), \{\}\)[\s\S]*?_splitSettings\(settings\)\.global/.test(main));
});
test('ECHOCAT log-qso passes logAs through, except for a Guest Pass', () => {
  assert.ok(/if \(data\.logAs && !\(ctxLogAs && ctxLogAs\.passSession\)\) entry\.logAs = Array\.isArray\(data\.logAs\) \? data\.logAs\.map\(String\) : String\(data\.logAs\);/.test(main));
  assert.ok(/remoteServer\.sendOperators\(operatorsPayload\(\)\);/.test(main), 'hydrate copy beside spot-hides');
  assert.ok(/'profiles-add', \(_e, callsign\) => \{ const r = addProfile\(callsign\); pushOperatorsToClients\(\);/.test(main));
  assert.ok(/'profiles-archive', \(_e, callsign\) => \{ const r = archiveProfile\(callsign\); pushOperatorsToClients\(\);/.test(main));
  assert.ok(/function archiveProfile\([\s\S]{0,800}?\n  const unpair = echocatPairing\.unpairOnArchive\(call, remoteServer\);[\s\S]{0,500}?fs\.renameSync\(src, dest\);\n    unpair\(\);/.test(main), 'the phones are unpaired once the folder has moved, not before');
});
test('forwardToLogbook and sendToQrzLogbook take the operator\'s settings', () => {
  assert.ok(/function forwardToLogbook\(qsoData, s = settings\) \{/.test(main));
  assert.ok(/async function sendToQrzLogbook\(qsoData, s = settings\) \{\n\s*const apiKey = s\.qrzApiKey;/.test(main));
});

// #142: the online loggers read the operator being logged for, and Club Log
// never blocks the save.
test('Club Log: the gate reads `ops`, and the QSO is queued in the outbox, not awaited', () => {
  // #267: the gate lives in lib/logger-forward.js queueClublog, called with ops.
  assert.ok(/LoggerForward\.queueClublog\(qsoData, ops, loggerForwardDeps\(\)\)/.test(saveBody), 'saveQsoRecord queues with ops');
  assert.ok(/if \(ops\.clublogEnable && ops\.clublogRealtime !== false && !qsoData\.skipLogbookForward\n\s*&& ops\.clublogEmail && ops\.clublogPassword\)/.test(fwdLib), 'gate reads ops');
  assert.ok(!/settings\.clublog/.test(saveBody) && !/settings\.clublog/.test(fwdLib), 'no settings.clublog* inside saveQsoRecord or the fan-out');
  assert.ok(/addClublog: \(entry\) => \{ initClublogOutbox\(\); clublogOutbox\.add\(entry\); \}/.test(main), 'queued');
  assert.ok(!/await sendQsoToClublog\(/.test(saveBody) && !/await d\.addClublog\(/.test(fwdLib), 'not awaited');
  assert.ok(/callsign: ops\.clublogCallsign \|\| ops\.myCallsign/.test(fwdLib));
});
test('Wavelog and WRL take the operator\'s settings from forwardToLogbook', () => {
  assert.ok(/return sendWavelogHttp\(qsoData, s\);/.test(main));
  assert.ok(/return sendWrlUdp\(qsoData, host, port \|\| 12060, s\);/.test(main));
  const wl = main.slice(main.indexOf('function sendWavelogHttp('), main.indexOf('async function sendToQrzLogbook('));
  assert.ok(/^function sendWavelogHttp\(qsoData, s = settings\) \{/.test(wl));
  assert.ok(/\Ws\.wavelogUrl\b/.test(wl) && /\Ws\.wavelogApiKey\b/.test(wl) && /\Ws\.wavelogStationId\b/.test(wl), 's.wavelog*');
  assert.ok(!/settings\.wavelog/.test(wl), 'no settings.wavelog* in sendWavelogHttp');
  const wrl = main.slice(main.indexOf('function sendWrlUdp('), main.indexOf('function sendWrlUdp(') + 1500);
  assert.ok(/^function sendWrlUdp\(qsoData, host, port, s = settings\) \{/.test(wrl));
  assert.ok(/myCallsign: s\.myCallsign,\n\s*myGrid: s\.grid,/.test(wrl));
});

// --- Surfaces ---
test('desktop Log QSO dialog: chooser, re-read on open, sent as logAs, named on the button and toast', () => {
  const app = R('renderer/app.js');
  const html = R('renderer/index.html');
  assert.ok(/id="log-as-select"/.test(html));
  // #240: the remembered width is applied between the two (sizeLogDialog).
  assert.ok(/refreshLogAsOperators\(\); \/\/ Log as: back to the active operator on every open\n(\s*sizeLogDialog\(\);\n)?\s*logDialog\.showModal\(\);/.test(app));
  assert.ok(/logAs: logAsChosen\(\),/.test(app));
  assert.ok(/: `Save for \$\{t\.join\(' \+ '\)\}`;/.test(app), 'the button names every operator ticked');
  assert.ok(/showLogToast\(`Logged \$\{displayCalls\}\$\{logAsTail\(\)\}`\)/.test(app));
});
test('Log QSO pop-out: chooser from its own preload, sent as logAs', () => {
  assert.ok(/profilesList: \(\) => ipcRenderer\.invoke\('profiles-list'\)/.test(R('preload-log-popout.js')));
  const js = R('renderer/log-popout.js');
  assert.ok(/logAs: logAsChosen\(\),/.test(js));
  assert.ok(/id="lp-log-as"/.test(R('renderer/log-popout.html')));
});
test('ECHOCAT Web: one choice for the Log tab, the log sheet and the quick log', () => {
  const js = R('renderer/remote.js');
  const html = R('renderer/remote.html');
  for (const id of ['lt-log-as', 'log-log-as', 'ql-log-as']) assert.ok(new RegExp('id="' + id + '"').test(html), id);
  assert.ok(/case 'operators':/.test(js));
  assert.strictEqual((js.match(/if \(logAsCall\) baseData\.logAs = logAsValue\(\);/g) || []).length, 2, 'Log tab + sheet');
  assert.ok(/if \(logAsCall\) data\.logAs = logAsValue\(\);/.test(js), 'quick log');
  assert.ok(/'Logged ' \+ \(msg\.callsign \|\| ''\) \+ logAsTail\(\)/.test(js));
});

// "Log as: both" (KD9WI 2026-10-17): tick both operators, one record each.
test('logAsTargets: array, comma list or one call; unique, order kept', () => {
  assert.deepStrictEqual(LogAs.logAsTargets(['kd9wi', 'W9XYZ', 'KD9WI']), ['KD9WI', 'W9XYZ']);
  assert.deepStrictEqual(LogAs.logAsTargets('KD9WI, w9xyz'), ['KD9WI', 'W9XYZ']);
  assert.deepStrictEqual(LogAs.logAsTargets('W9XYZ'), ['W9XYZ']);
  assert.deepStrictEqual(LogAs.logAsTargets(''), []);
  assert.deepStrictEqual(LogAs.logAsTargets(undefined), []);
});
test('splitForOperators: one copy each; only the first re-spots or keeps the record id', () => {
  const q = { callsign: 'N0OTS', respot: true, wwffRespot: true, dxcRespot: true, gmaRespot: true, llotaRespot: true, wwbotaRespot: true, uuid: 'u-1', sigInfo: 'US-1234', logAs: ['KD9WI', 'W9XYZ'] };
  const [a, b] = LogAs.splitForOperators(q, ['KD9WI', 'W9XYZ']);
  assert.strictEqual(a.logAs, 'KD9WI'); assert.strictEqual(b.logAs, 'W9XYZ');
  assert.strictEqual(a.respot, true); assert.strictEqual(a.uuid, 'u-1');
  for (const k of LogAs.RESPOT_KEYS) assert.ok(!(k in b), 'second copy never re-spots: ' + k);
  assert.ok(!('uuid' in b), 'second copy gets its own record id');
  assert.strictEqual(b.sigInfo, 'US-1234', 'the contact itself is identical');
  assert.strictEqual(q.logAs.length, 2, 'the request is not mutated');
});
test('saveQsoRecord fans out per operator and the duplicate guard is per operator', () => {
  assert.ok(/const targets = qsoData \? LogAs\.logAsTargets\(qsoData\.logAs\) : \[\];\n\s*if \(targets\.length > 1\) \{/.test(main));
  assert.ok(/for \(const q of LogAs\.splitForOperators\(qsoData, targets\)\)/.test(main));
  assert.ok(/const dedupKey = _qsoDedupKey\(qsoData\) \+ '\|' \+ \(logAs \? logAs\.call : ''\);/.test(main),
    "the second operator's copy is not suppressed as a double-fire");
  assert.ok(/'log-as-multi'/.test(R('lib/remote-server.js')), 'capability for clients that send an array');
});
test('desktop dialog and pop-out: a checkbox per operator, active ticked, none = no save', () => {
  for (const js of [R('renderer/app.js'), R('renderer/log-popout.js')]) {
    assert.ok(/type="checkbox" value="/.test(js), 'checkboxes');
    assert.ok(/if \(logAsChosen\(\) === null\) return; \/\/ Log for: nobody ticked/.test(js), 'nobody ticked never saves');
  }
});
test('the folder cannot be moved: archiveProfile says so and everything stays paired', () => {
  const os = require('os');
  const fn = main.match(/\nfunction archiveProfile\([\s\S]*?\n}\n/)[0];
  for (const fails of [true, false]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-archive-'));
    const PROFILES_DIR = path.join(root, 'profiles'), dir = (c) => path.join(PROFILES_DIR, c), file = (c) => path.join(dir(c), 'settings.json');
    const read = (p, f) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return f; } };
    const write = (p, o) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o)); };
    write(file('K1AAA'), {});
    write(file('K2BBB'), { pairedDevices: [{ id: 'b', token: 't', expiresAt: null }] });
    const before = fs.readFileSync(file('K2BBB'), 'utf8');
    const settings = { activeProfile: 'K1AAA', pairedDevices: [{ id: 'kept', token: 'k', profileCallsign: 'K2BBB' }] };
    write(file('K1AAA'), settings);
    const revoked = [], saved = [];
    const remoteServer = { exportPairedDevices: () => settings.pairedDevices, listPairedDevices: () => [], emit() {}, revokeDevice: (id) => revoked.push(id) };
    const echocatPairing = require('../main/echocat-pairing')({ onRemoteServer() {}, getSettings: () => settings, saveSettings: (s) => saved.push(s), getWin: () => null,
      profileDir: dir, profileSettingsPath: file, _readJsonSafe: read, _writeJsonAtomic: write });
    const fakeFs = { ...fs, renameSync: (x, y) => { if (fails) throw new Error('EPERM'); fs.renameSync(x, y); } };
    // eslint-disable-next-line no-new-func
    const r = new Function('fs', 'path', 'profileDir', 'profileDirName', 'settings', 'echocatPairing', 'remoteServer', 'PROFILES_ARCHIVE_DIR', fn + 'return archiveProfile("K2BBB");')(
      fakeFs, path, dir, (c) => c, settings, echocatPairing, remoteServer, path.join(PROFILES_DIR, '_archived'));
    assert.strictEqual(r.ok, !fails);
    assert.deepStrictEqual(revoked.sort(), fails ? [] : ['b', 'kept']);
    assert.strictEqual(fs.existsSync(path.join(PROFILES_DIR, '_revoked-pairings.json')), !fails);
    if (fails) { assert.strictEqual(fs.readFileSync(file('K2BBB'), 'utf8'), before); assert.deepStrictEqual(saved, []); }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
// The Archive button's handler, run with fakes: what the question says, and that Cancel sends nothing.
async function archiveClick({ list, yes }) {
  const app = R('renderer/app.js');
  const from = app.indexOf("    const btn = e.target.closest('[data-act=\"op-archive\"]');");
  const body = app.slice(from, app.indexOf('\n  });', from));
  const ask = app.match(/\nasync function confirmArchive\([\s\S]*?\n}\n/)[0];
  const asked = [], sent = [];
  // eslint-disable-next-line no-new-func
  await new Function('e', 'window', 'confirm', 'alert', '_summaryOpRenderManageList', 'refreshSummaryCard', `return (async () => {${ask}${body}\n})();`)(
    { target: { closest: () => ({ dataset: { call: 'K2BBB' } }) } },
    { api: { profilesList: list, profilesArchive: async (c) => { sent.push(c); return { ok: true }; } } },
    (t) => { asked.push(t); return yes; }, () => {}, async () => {}, () => {});
  return { text: asked.join('|'), sent };
}
async function archiveTests() {
  const { archiveNote } = require('../lib/paired-device-store');
  const list = async () => ({ archiveNotes: { K2BBB: archiveNote(2), K1AAA: archiveNote(1) } });
  const no = await archiveClick({ list, yes: false }), yes = await archiveClick({ list, yes: true });
  const none = await archiveClick({ list: async () => ({ archiveNotes: {} }), yes: false });
  const unknown = await archiveClick({ list: async () => { throw new Error('no answer'); }, yes: false });
  test('Archive says the phones are unpaired before it asks, only when there are any; Cancel archives nothing', () => {
    assert.ok(no.text.includes(archiveNote(2)) && !no.text.includes(archiveNote(1)), no.text);
    assert.deepStrictEqual(no.sent, []);
    assert.deepStrictEqual(yes.sent, ['K2BBB']);
    assert.ok(!/paired/.test(none.text), none.text);
    assert.ok(/Any phone paired with this operator is unpaired now\./.test(unknown.text), unknown.text);
  });
}
test('ECHOCAT Web: a Both / All choice sends every operator', () => {
  const js = R('renderer/remote.js');
  assert.ok(/function logAsValue\(\) \{ return logAsCall === LOG_AS_ALL \? logAsAllCalls\(\) : logAsCall; \}/.test(js));
  assert.ok(/'Both \(' \+ active \+ ' \+ ' \+ others\[0\] \+ '\)'/.test(js));
});

Promise.all([archiveTests().catch((err) => { failed++; console.log('  FAIL ' + err.stack); }), ...pending]).then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
});
