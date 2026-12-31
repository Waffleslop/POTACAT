// The keys of the shacks this computer can dial stay in the main process: no
// window receives them, and nothing a window saves, nor a settings import, can
// change them (lib/settings-secrets.js, main/shack-list.js).
// Run: node test/shack-keys-test.js
'use strict';

const assert = require('assert');
const { shackRowsForWindow, settingsForWindow, dropMachineCredentials, stripSecrets, restoreSecrets } = require('../lib/settings-secrets');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
}
const copy = (x) => JSON.parse(JSON.stringify(x));
const KEY = /key-home|key-club|pass-code|pass-session|phone-key/;

const stored = () => ({
  myCallsign: 'N0CALL',
  grid: 'FN20',
  activeTargetId: 'home',
  connectionTargets: [
    { id: 'home', name: 'Home', deviceToken: 'key-home', lanHost: 'wss://127.0.0.1:1', fingerprint: 'AA', trust: 'guest' },
    { id: 'club', name: 'Club', deviceToken: 'key-club', cloudHost: 'club.example', trust: 'account', accountLinked: true },
    { id: 'gp-1', kind: 'pass', name: 'Guest', deviceToken: null, passCode: 'pass-code', passSessionId: 'pass-session' },
  ],
  pairedDevices: [{ id: 'phone', name: 'Phone', token: 'phone-key' }],
});
/** What save-settings does with a window's object (main.js; the wiring is checked in test/profile-switch-guard-test.js). */
const save = (settings, fromWindow) => ({ ...settings, ...dropMachineCredentials(fromWindow) });
/** What import-settings does with a file. */
const load = (settings, file) => ({ ...settings, ...restoreSecrets(file, settings) });
const ids = (s) => s.connectionTargets.map((t) => t.id);

console.log('What a window gets');
test('the settings and the list hold no key, and still say what a window shows', () => {
  const s = stored();
  const w = settingsForWindow(s);
  assert.ok(!KEY.test(JSON.stringify(w)), 'get-settings');
  assert.ok(!KEY.test(JSON.stringify(shackRowsForWindow(s.connectionTargets))), 'the list');
  assert.ok(!('pairedDevices' in w));
  assert.deepStrictEqual(w.connectionTargets.map((t) => [t.id, t.name, t.kind]), [['home', 'Home', 'paired'], ['club', 'Club', 'paired'], ['gp-1', 'Guest', 'pass']]);
  assert.strictEqual(w.connectionTargets[1].cloudHost, 'club.example');
  assert.strictEqual(w.connectionTargets[1].accountLinked, true);
  assert.strictEqual(w.grid, 'FN20');
  assert.strictEqual(w.activeTargetId, 'home');
  assert.deepStrictEqual(s, stored(), 'the stored settings are not changed');
});
test('a field added to a row later does not reach a window by itself', () => {
  assert.ok(!('newSecret' in shackRowsForWindow([{ id: 'a', newSecret: 'x' }])[0]));
});
test('no list, an empty list and a broken row are safe', () => {
  assert.ok(!('connectionTargets' in settingsForWindow({ grid: 'FN20' })));
  assert.deepStrictEqual(settingsForWindow({ connectionTargets: [] }).connectionTargets, []);
  assert.deepStrictEqual(shackRowsForWindow(undefined), []);
  assert.strictEqual(shackRowsForWindow([null, { id: 'a' }]).length, 1);
  assert.deepStrictEqual(settingsForWindow(null), {});
});

console.log('What a window saves');
test('a window that saves back all it was given changes no key', () => {
  const s = stored();
  const w = copy(settingsForWindow(s)); w.grid = 'EM10';
  const after = save(s, w);
  assert.strictEqual(after.grid, 'EM10');
  assert.deepStrictEqual(after.connectionTargets, stored().connectionTargets);
  assert.deepStrictEqual(after.pairedDevices, stored().pairedDevices);
});
test('a copy a window loaded before this change, keys and all, changes nothing either', () => {
  const s = stored();
  const old = copy(s); old.connectionTargets[0].deviceToken = 'an older one'; old.pairedDevices = [];
  assert.deepStrictEqual(save(s, old), stored());
});
test('an empty or missing list in a save empties nothing', () => {
  for (const v of [[], null, undefined]) assert.deepStrictEqual(save(stored(), { connectionTargets: v, pairedDevices: v }), stored());
});
test('a shack removed since the window loaded its copy stays removed', () => {
  const s = stored();
  const w = copy(settingsForWindow(s)), old = copy(s);
  s.connectionTargets = s.connectionTargets.filter((t) => t.id !== 'club');
  for (const c of [w, old]) assert.deepStrictEqual(ids(save(s, c)), ['home', 'gp-1']);
  s.connectionTargets = [];
  assert.deepStrictEqual(ids(save(s, copy(old))), []);
});
test('a shack renamed or paired since then keeps its new name and its key', () => {
  const s = stored();
  const w = copy(settingsForWindow(s));
  s.connectionTargets[0].name = 'Cabin';
  s.connectionTargets.push({ id: 'new', name: 'New', deviceToken: 'key-new' });
  const after = save(s, w);
  assert.strictEqual(after.connectionTargets[0].name, 'Cabin');
  assert.strictEqual(after.connectionTargets[0].deviceToken, 'key-home');
  assert.strictEqual(after.connectionTargets[3].deviceToken, 'key-new');
});

console.log('A settings import');
test('an exported file holds no key, and importing it keeps every shack', () => {
  const s = stored();
  const file = copy(stripSecrets(s));
  assert.ok(!KEY.test(JSON.stringify(file)));
  assert.deepStrictEqual(load(s, file).connectionTargets, stored().connectionTargets);
});
test('a file with its own list does not replace, empty or add to the list here', () => {
  const noKeys = { connectionTargets: copy(shackRowsForWindow(stored().connectionTargets)) };
  const other = { connectionTargets: [{ id: 'home', deviceToken: 'an older one' }, { id: 'far', deviceToken: 'k' }] };
  for (const file of [noKeys, other, { connectionTargets: [] }]) assert.deepStrictEqual(load(stored(), file).connectionTargets, stored().connectionTargets);
});
test('a file does not bring back a removed shack, not even the last one', () => {
  const s = stored(); const file = copy(s);
  s.connectionTargets = s.connectionTargets.filter((t) => t.id !== 'club');
  assert.deepStrictEqual(ids(load(s, copy(file))), ['home', 'gp-1']);
  s.connectionTargets = [];
  assert.deepStrictEqual(ids(load(s, copy(file))), []);
});
test('a computer that never had a list takes the shacks of a full settings file, not rows without a key', () => {
  const file = copy(stored()); file.connectionTargets.push({ id: 'nokey', name: 'No key' });
  assert.deepStrictEqual(ids(load({ grid: 'FN20' }, file)), ['home', 'club', 'gp-1']);
});

console.log('The list itself');
function startShackList(settings) {
  const handlers = {}, sent = [];
  const win = { isDestroyed: () => false, webContents: { send: (ch, d) => sent.push([ch, copy(d)]) } };
  const list = require('../main/shack-list')({
    ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, windows: { watch: (_n, fn) => fn(win) },
    getSettings: () => settings, saveSettings: () => {}, sendCatLog: () => {}, getRemoteServer: () => null,
  });
  list.registerList();
  return { list, handlers, sent };
}
test('the list a window asks for and the one it is sent are the same rows', () => {
  const s = stored();
  const { list, handlers, sent } = startShackList(s);
  list.sendList();
  assert.deepStrictEqual(sent, [['connection-targets-updated', copy(handlers['connection-targets-list']())]]);
  assert.ok(!KEY.test(JSON.stringify(sent)));
});
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
