// test/profile-switch-guard-test.js — GitHub #344: switching operator wrote
// the old operator into the new profile. The switch moved the profile pointer
// and then waited a second or more for the radio before restarting; any
// settings save in that window wrote the old callsign, log path and Cloud
// sign-in into the new operator's settings file.
'use strict';
const { readSrc } = require('./_src');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const SF = require('../lib/settings-file');
const { createSettingsWriteGate, commitProfileSwitch, adoptSavedProfile, enteredKeys } = require('../lib/profile-switch-guard');

let pass = 0, fail = 0;
const pending = [];
function t(name, fn) {
  pending.push(async () => {
    try { SF._resetForTests(); await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
  });
}

// A settings store laid out exactly as main.js lays it out: a global
// settings.json holding the machine keys and the activeProfile pointer, and
// profiles/<CALL>/settings.json holding the operator keys. Writes go through
// the real lib/settings-file.js behind the gate, as main.js's _writeJsonAtomic.
const GLOBAL_KEYS = new Set(['activeProfile', 'rigs', 'activeRigId', 'windowState']);
function makeStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-switch-'));
  const SETTINGS_PATH = path.join(root, 'settings.json');
  const profilePath = (call) => path.join(root, 'profiles', call, 'settings.json');
  const logs = [];
  const gate = createSettingsWriteGate({ log: (l) => logs.push(l) });
  function writeJson(p, obj) {
    if (!gate.allowWrite(path.basename(p))) return;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    SF.writeSettingsFile(p, obj);
  }
  function read(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  function saveSettings(s, entered) {
    const g = {}, prof = {};
    for (const [k, v] of Object.entries(s)) (GLOBAL_KEYS.has(k) ? g : prof)[k] = v;
    writeJson(SETTINGS_PATH, g);
    writeJson(profilePath(g.activeProfile), prof);
  }
  function setActiveProfilePointer(call) {
    const g = read(SETTINGS_PATH);
    g.activeProfile = call;
    writeJson(SETTINGS_PATH, g);
  }
  function loadSettings() {
    const g = read(SETTINGS_PATH);
    return Object.assign({}, read(profilePath(g.activeProfile)), g);
  }
  return { root, SETTINGS_PATH, profilePath, gate, logs, writeJson, read, saveSettings, setActiveProfilePointer, loadSettings };
}

// Two operators on one PC, the first one active.
function twoOperators(store) {
  const rigs = [{ id: 'r1', name: 'FT-710', catTarget: { type: 'serial', path: 'COM4', baud: 38400 } }];
  store.writeJson(store.SETTINGS_PATH, { activeProfile: 'K1AAA', rigs, activeRigId: 'r1' });
  store.writeJson(store.profilePath('K1AAA'), {
    myCallsign: 'K1AAA', adifLogPath: '/logs/k1aaa.adi', cloudUser: { callsign: 'K1AAA' }, cloudAccessToken: 'tok-a',
  });
  store.writeJson(store.profilePath('K1BBB'), {
    myCallsign: 'K1BBB', adifLogPath: '/logs/k1bbb.adi',
  });
  return store.loadSettings();
}
const NEW = 'K1BBB';

console.log('profile switch guard (#344):');

t('a save in flight during the switch leaves the new operator untouched', async () => {
  const store = makeStore();
  const settings = twoOperators(store);
  const newBefore = fs.readFileSync(store.profilePath(NEW), 'utf8');

  // A debounced save scheduled just before the switch (a Settings edit, a
  // window move, a Cloud token refresh), firing while the radio is released.
  const inFlight = new Promise((resolve) => setTimeout(() => {
    settings.windowState = { x: 10, y: 20 };
    store.saveSettings(settings);
    resolve();
  }, 5));

  const r = commitProfileSwitch(NEW, {
    settings, saveSettings: store.saveSettings, setActiveProfilePointer: store.setActiveProfilePointer, gate: store.gate,
  });
  assert.strictEqual(r.previous, 'K1AAA');
  assert.strictEqual(settings.activeProfile, NEW);
  await inFlight;
  // Every other save path in the window: an immediate save and a quit handler.
  store.saveSettings(settings);
  store.saveSettings(Object.assign({}, settings, { cloudAccessToken: 'tok-a-refreshed' }));

  assert.strictEqual(fs.readFileSync(store.profilePath(NEW), 'utf8'), newBefore, 'new profile file unchanged');
  const after = store.loadSettings(); // what the restarted POTACAT reads
  assert.strictEqual(after.activeProfile, NEW);
  assert.strictEqual(after.myCallsign, 'K1BBB');
  assert.strictEqual(after.adifLogPath, '/logs/k1bbb.adi');
  assert.strictEqual(after.cloudUser, undefined, 'no Cloud sign-in carried over');
  assert.strictEqual(after.cloudAccessToken, undefined);
  assert.strictEqual(after.rigs.length, 1, 'the rig list survives');
  assert.strictEqual(after.windowState, undefined, 'the late save did not land anywhere');
  assert.ok(store.gate.refusedCount() >= 3, 'each late save was refused');
  assert.strictEqual(store.logs.filter((l) => /refused/.test(l)).length, 1, 'refusal said once in the log');
});

t('the old operator is saved before the pointer moves', () => {
  const store = makeStore();
  const settings = twoOperators(store);
  settings.grid = 'FN20jb'; // an unsaved edit on the old operator
  commitProfileSwitch(NEW, {
    settings, saveSettings: store.saveSettings, setActiveProfilePointer: store.setActiveProfilePointer, gate: store.gate,
  });
  assert.strictEqual(store.read(store.profilePath('K1AAA')).grid, 'FN20jb');
  assert.strictEqual(store.read(store.SETTINGS_PATH).activeProfile, NEW);
});

t('without the gate the same save corrupts the new profile (the bug as it was)', () => {
  const store = makeStore();
  const settings = twoOperators(store);
  store.saveSettings(settings);
  store.setActiveProfilePointer(NEW);
  settings.activeProfile = NEW;
  store.saveSettings(settings); // the save in the window, no gate closed
  const after = store.loadSettings();
  assert.strictEqual(after.myCallsign, 'K1AAA', 'reproduces #344: old callsign in the new profile');
  assert.strictEqual(after.adifLogPath, '/logs/k1aaa.adi');
});

t('a failed save before the switch leaves the gate open and the pointer where it was', () => {
  const store = makeStore();
  const settings = twoOperators(store);
  assert.throws(() => commitProfileSwitch(NEW, {
    settings, saveSettings: () => { throw new Error('disk full'); },
    setActiveProfilePointer: store.setActiveProfilePointer, gate: store.gate,
  }), /disk full/);
  assert.strictEqual(store.gate.isClosed(), false);
  assert.strictEqual(settings.activeProfile, 'K1AAA');
  assert.strictEqual(store.read(store.SETTINGS_PATH).activeProfile, 'K1AAA');
});

t('the gate is open until closed, and closing twice keeps the first switch', () => {
  const logs = [];
  const g = createSettingsWriteGate({ log: (l) => logs.push(l) });
  assert.strictEqual(g.allowWrite('x'), true);
  g.close('A', 'B');
  g.close('B', 'C');
  assert.strictEqual(g.isClosed(), true);
  assert.strictEqual(g.allowWrite('x'), false);
  assert.ok(/A -> B/.test(logs[0]));
  assert.strictEqual(logs.filter((l) => /switching/.test(l)).length, 1);
});

// GitHub #1413: settings.json lost, several operators, the callsign typed back
// in. Runs main.js's own saveSettings and _splitSettings on real files.
function mainSaver(store, win) {
  const src = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
  const pick = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return src.slice(i, j); };
  const readJson = (p, d) => { const r = SF.readSettingsFile(p, { keepCorrupt: false }); return r.data != null ? r.data : d; };
  return new Function('SETTINGS_PATH', 'profileSettingsPath', '_writeJsonAtomic', '_readJsonSafe', 'ProfileSwitchGuard', 'win', 'console', 'fs',
    pick('const GLOBAL_KEYS = new Set', 'const CLOUD_TUNNEL_CONFIG') + pick('function _splitSettings(', '// --- SSTV template identity')
    + pick('function saveSettings(s, entered) {', 'function setActiveProfilePointer(') + '; return saveSettings;')(
    store.SETTINGS_PATH, store.profilePath, store.writeJson, readJson, require('../lib/profile-switch-guard'), win, { log() {}, warn() {} }, fs);
}
const SAVED = { myCallsign: 'K1AAA', grid: 'FN42', adifLogPath: '/logs/k1aaa.adi', watchlist: 'W1AW', catTarget: { type: 'serial', path: 'COM4' }, remoteAudioInput: '' };

t('#1413: retyping a callsign with saved settings brings them back; file and backup both keep the station', () => {
  const store = makeStore();
  store.writeJson(store.profilePath('K1AAA'), SAVED);
  store.writeJson(store.profilePath('N2BBB'), { myCallsign: 'N2BBB', grid: 'FM19' });
  const said = [];
  const save = mainSaver(store, { isDestroyed: () => false, webContents: { send: (ch, d) => said.push([ch, d.message]) } });
  const s = { firstRun: true, myCallsign: 'k1aaa', grid: '', watchlist: '', adifLogPath: '', remoteAudioInput: 'usb-1', rigs: [] };
  save(s);
  assert.strictEqual(s.activeProfile, 'K1AAA');
  assert.strictEqual(s.grid, 'FN42', 'in memory too, or the next save blanks it');
  assert.strictEqual(s.remoteAudioInput, 'usb-1', 'a blank saved value does not wipe one that is set');
  SF._resetForTests(); // a restart: the next save refreshes the .bak
  save(s);
  for (const p of [store.profilePath('K1AAA'), store.profilePath('K1AAA') + '.bak']) {
    const f = store.read(p);
    assert.strictEqual(f.grid, 'FN42', p); assert.strictEqual(f.adifLogPath, '/logs/k1aaa.adi'); assert.strictEqual(f.watchlist, 'W1AW');
  }
  assert.strictEqual(store.read(store.profilePath('N2BBB')).grid, 'FM19');
  assert.strictEqual(said.length, 1);
  assert.ok(/K1AAA/.test(said[0][1]) && /Restart POTACAT/.test(said[0][1]));
});

t('#1413: a first setup, and settings from before operators, are saved as they are', () => {
  const store = makeStore();
  const said = [];
  const save = mainSaver(store, { isDestroyed: () => false, webContents: { send: (ch) => said.push(ch) } });
  const s = { myCallsign: 'W3NEW', grid: 'FN20', catTarget: { type: 'tcp' } };
  save(s);
  assert.deepStrictEqual(store.read(store.profilePath('W3NEW')), { myCallsign: 'W3NEW', grid: 'FN20', catTarget: { type: 'tcp' } });
  assert.strictEqual(said.length, 0);
});

t('#1413: what is entered in the same save wins: grid, statistics choice; so do a new sign-in and a new pairing', () => {
  const isG = (k) => GLOBAL_KEYS.has(k);
  const saved = { ...SAVED, enableTelemetry: true, cloudAccessToken: 'old', cloudRefreshToken: 'old-r', pairedDevices: [{ id: 'a' }, { id: 'b' }] };
  const before = { grid: '', enableTelemetry: true, watchlist: 'K3SBP', cloudAccessToken: 'new', cloudRefreshToken: 'new-r', pairedDevices: [{ id: 'b', name: 'now' }, { id: 'c' }] };
  const patch = { myCallsign: 'K1AAA', grid: 'EM10', enableTelemetry: false, watchlist: 'K3SBP', adifLogPath: '' };
  const s = { ...before, ...patch };
  assert.strictEqual(adoptSavedProfile(s, saved, isG, enteredKeys(before, patch)), true);
  assert.strictEqual(s.grid, 'EM10');
  assert.strictEqual(s.enableTelemetry, false, 'switched off on this screen: stays off');
  assert.strictEqual(s.watchlist, 'W1AW', 'a default nobody touched does not beat the saved one');
  assert.strictEqual(s.adifLogPath, '/logs/k1aaa.adi');
  assert.strictEqual(s.cloudAccessToken, 'new'); assert.strictEqual(s.cloudRefreshToken, 'new-r');
  assert.deepStrictEqual(s.pairedDevices.map((d) => d.id), ['b', 'c', 'a']);
  assert.strictEqual(s.pairedDevices[0].name, 'now');
  // An operator just added has a near-empty file: used, but nothing to announce.
  assert.strictEqual(adoptSavedProfile({ grid: '' }, { myCallsign: 'N2NEW', grid: '', watchlist: '', adifLogPath: '/p/log.adi' }, isG), false);
});

t('#1413: the whole Settings form saved with only the callsign typed: its defaults do not beat the saved station', () => {
  const saved = { ...SAVED, licenseClass: 'extra', enableQrz: true, scanDwell: 15, cwWpm: 28, cwMacros: ['MINE'], distUnit: 'km', respotPresets: ['x'], cloudLastSyncTimestamp: 5 };
  const before = { catTarget: null, enablePota: true, watchlist: 'K3SBP', enableTelemetry: true, firstRun: true };
  const form = { myCallsign: 'K1AAA', grid: '', enablePota: true, watchlist: 'K3SBP', enableTelemetry: true, licenseClass: 'none', enableQrz: false, scanDwell: 7, cwWpm: 20, cwMacros: ['CQ'], distUnit: 'mi', respotPresets: [] };
  const s = { ...before, ...form };
  adoptSavedProfile(s, saved, (k) => GLOBAL_KEYS.has(k), enteredKeys(before, form));
  for (const k of ['grid', 'watchlist', 'licenseClass', 'enableQrz', 'scanDwell', 'cwWpm', 'cwMacros', 'distUnit', 'respotPresets']) assert.deepStrictEqual(s[k], saved[k], k);
  assert.strictEqual(s.cloudLastSyncTimestamp, 5);
  const signedIn = { cloudAccessToken: 'new' };
  adoptSavedProfile(signedIn, saved, (k) => GLOBAL_KEYS.has(k));
  assert.ok(!('cloudLastSyncTimestamp' in signedIn), 'another account may have saved it');
});

t('#1413: a saved file another program holds is not replaced', () => {
  const store = makeStore();
  fs.mkdirSync(store.profilePath('K1AAA'), { recursive: true }); // reads as an error, like a lock
  const s = { myCallsign: 'K1AAA', grid: '' };
  mainSaver(store, null)(s);
  assert.strictEqual(s.activeProfile, undefined);
  assert.strictEqual(store.read(store.SETTINGS_PATH).myCallsign, 'K1AAA');
});

t('#1413: picking the operator from the list leaves no blank station in settings.json', () => {
  const src = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
  const pick = (a, b) => src.slice(src.indexOf(a), src.indexOf(b, src.indexOf(a)));
  const store = makeStore();
  store.writeJson(store.profilePath('K1AAA'), SAVED);
  store.writeJson(store.SETTINGS_PATH, { grid: '', watchlist: 'K3SBP', rigs: [{ id: 'r1' }] });
  const point = new Function('SETTINGS_PATH', 'profileSettingsPath', '_writeJsonAtomic', '_readJsonSafe', 'ProfileSwitchGuard', 'settings',
    pick('const GLOBAL_KEYS = new Set', 'const CLOUD_TUNNEL_CONFIG') + pick('function _splitSettings(', '// --- SSTV template identity')
    + pick('function setActiveProfilePointer(', '// Profile management') + '; return setActiveProfilePointer;')(
    store.SETTINGS_PATH, store.profilePath, store.writeJson, (p, d) => { const r = SF.readSettingsFile(p, { keepCorrupt: false }); return r.data || d; }, require('../lib/profile-switch-guard'), null);
  point('K1AAA');
  assert.deepStrictEqual(store.read(store.SETTINGS_PATH), { rigs: [{ id: 'r1' }], activeProfile: 'K1AAA' });
});

t('#1413: a radio set up again keeps its new port; an operator already active is never re-read', () => {
  const rig = { id: 'r1', catTarget: { type: 'serial', path: 'COM9' } };
  const s = { rigs: [rig], activeRigId: 'r1', catTarget: rig.catTarget, grid: '' };
  assert.strictEqual(adoptSavedProfile(s, SAVED, (k) => GLOBAL_KEYS.has(k)), true);
  assert.strictEqual(s.catTarget.path, 'COM9');
  assert.strictEqual(s.grid, 'FN42');
  assert.strictEqual(adoptSavedProfile({}, null, () => false), false);
  assert.strictEqual(adoptSavedProfile({}, { myCallsign: 'K1AAA' }, () => false), false);
  const store = makeStore();
  store.writeJson(store.profilePath('K1AAA'), SAVED);
  const save = mainSaver(store, null);
  save({ activeProfile: 'K1AAA', myCallsign: 'K1AAA', grid: '' });
  assert.strictEqual(store.read(store.profilePath('K1AAA')).grid, '', 'clearing a field on purpose still works');
});

// main.js glue: one writer for settings files, and it asks the gate; the
// switch goes through commitProfileSwitch.
t('main.js: every settings file write passes the gate, and the switch closes it', () => {
  const src = readSrc(path.join(__dirname, '..', 'main.js'));
  const fn = src.slice(src.indexOf('function _writeJsonAtomic('), src.indexOf('function settingsSaveStatusLine('));
  assert.ok(/^function _writeJsonAtomic\(p, obj\) \{\n\s+if \(!_settingsWriteGate\.allowWrite\(/.test(fn), '_writeJsonAtomic asks the gate first');
  assert.ok(!/SettingsFile\.writeSettingsFile\(/.test(src.replace(fn, '')), 'no settings write outside _writeJsonAtomic');
  const sw = src.slice(src.indexOf('function switchProfile('), src.indexOf('let _profileSwitchRelaunchPending'));
  assert.ok(/ProfileSwitchGuard\.commitProfileSwitch\(/.test(sw), 'switchProfile uses commitProfileSwitch');
  assert.ok(/gate: _settingsWriteGate/.test(sw));
  assert.ok(!/setActiveProfilePointer\(call\)/.test(sw), 'the pointer moves only inside commitProfileSwitch');
});

// The keys of paired shacks and devices (lib/settings-secrets.js, test/shack-keys-test.js).
t('main.js: windows get the settings and the shack list without keys, and cannot save them', () => {
  const src = readSrc(path.join(__dirname, '..', 'main.js'));
  assert.strictEqual(src.split("'connection-targets-updated'").length - 1, 1, 'one place sends the list');
  assert.ok(/ipcMain\.handle\('get-settings', \(\) => \(\{ \.\.\.settingsForWindow\(settings\), /.test(src));
  const h = src.slice(src.indexOf("  ipcMain.handle('save-settings', "));
  const body = h.slice(0, h.indexOf('\n  });\n'));
  const drop = body.indexOf('\n    dropMachineCredentials(newSettings);');
  assert.ok(drop > 0 && drop < body.indexOf('ProfileSwitchGuard.enteredKeys(') && drop < body.indexOf('settings = { ...settings, ...newSettings };'), 'dropped before the save');
  assert.ok(/\n {4}return settingsForWindow\(settings\);$/.test(body), 'the answer to a save');
  assert.ok(!/\breturn settings;/.test(body));
  assert.ok(/restoreSecrets\(imported, settings\);/.test(src));
});
t('main.js: a Guest Pass row gets its id from addPassRow, and no log line writes a shack id', () => {
  const src = readSrc(path.join(__dirname, '..', 'main.js'));
  assert.ok(/settings\.connectionTargets = addPassRow\(settings\.connectionTargets, row, /.test(src));
  assert.ok(!/'gp-' \+/.test(src));
  const fn = src.slice(src.indexOf('function ensureRemoteClient() {'));
  assert.ok(!/sendCatLog\([^\n]*\b(id|activeTargetId|passCode)\}/.test(fn.slice(0, fn.indexOf('\n}\n'))));
  assert.ok(!/emit\('log'[^\n]*_target\.id\b/.test(readSrc(path.join(__dirname, '..', 'lib', 'remote-client.js'))));
});
t('no window script looks for a key', () => {
  const root = path.join(__dirname, '..');
  const files = fs.readdirSync(root).filter((f) => /^preload.*\.js$/.test(f)).map((f) => path.join(root, f));
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(js|html)$/.test(e.name)) files.push(p); } };
  walk(path.join(root, 'renderer'));
  for (const f of files) assert.ok(!/\.(deviceToken|passSessionId|pairedDevices)\b/.test(readSrc(f)), path.basename(f));
});

(async () => {
  for (const run of pending) await run();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
