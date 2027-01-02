#!/usr/bin/env node
'use strict';
// main/voice-macro-files.js and main/echocat-vfo-profiles.js, started with fakes and a folder of the test's own.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { ownedValue, ownedValues } = require('../lib/owned-value');

let pass = 0, fail = 0;
const was = console.log;
function test(name, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-voice-macros-'));
  console.log = () => {};
  try { fn(dir); pass++; was('  ok  ' + name); }
  catch (e) { fail++; was('  FAIL ' + name + '\n       ' + (e.stack || e.message).slice(0, 700)); }
  console.log = was;
  fs.rmSync(dir, { recursive: true, force: true });
}
function start(dir, settings = {}) {
  const t = { asks: {}, log: [], hooks: [], server: null, shack: null, settings, windows: ownedValues(['main', 'vfo']), settingsOwner: ownedValue(null) };
  t.settingsOwner.set(settings);
  const given = { windows: t.windows, settingsOwner: t.settingsOwner, saveSettings: (s) => t.log.push(['saved', s]), onRemoteServer: (fn) => t.hooks.push(fn) };
  t.mod = require('../main/voice-macro-files')({
    ...given, app: { getPath: () => dir }, currentRemoteServer: () => t.server, shackVoiceMacros: () => t.shack,
    ipcMain: { handle: (ch, fn) => { assert.ok(!t.asks[ch], ch + ' twice'); t.asks[ch] = fn; } },
  });
  t.mod.register();
  require('../main/echocat-vfo-profiles')(given);
  t.ask = (ch, ...a) => { t.log.length = 0; return t.asks['voice-macro-' + ch]({}, ...a); };
  t.window = (name) => t.windows.set(name, { isDestroyed: () => false, webContents: { send: (ch, v) => t.log.push([name, ch, ...(v === undefined ? [] : [v])]) } });
  t.connect = () => {
    t.server = Object.assign(new EventEmitter(), { client: true, hasClient() { return this.client; }, sendToClient: (m) => t.log.push(['device', m]),
      setVoiceMacros: (s) => { t.store = s; t.log.push(['store']); }, sendVfoProfiles: (p) => t.log.push(['profiles', p]) });
    for (const fn of t.hooks) fn(t.server);
  };
  t.hear = (ev, d) => { t.log.length = 0; t.server.emit(ev, d); return t.log.slice(); };
  return t;
}
const b64 = (s) => Buffer.from(s).toString('base64');

test('no device and no window: saved, listed, loaded and deleted all the same', (dir) => {
  const t = start(dir);
  assert.strictEqual(t.mod.VOICE_MACRO_MAX, 25);
  assert.deepStrictEqual([t.ask('list'), t.ask('load', 3)], [[], null]);
  assert.strictEqual(t.ask('save', 3, b64('hello')), true);
  t.ask('save', 24, b64('last'));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'voice-macros', 'macro-3.webm'), 'utf8'), 'hello');
  assert.deepStrictEqual([t.ask('list'), t.ask('load', 3)], [[3, 24], b64('hello')]);
  t.ask('delete', 3); t.ask('delete', 3);
  assert.deepStrictEqual(t.ask('list'), [24]);
});
test('a change here reaches the device, the store and the VFO window', (dir) => {
  const t = start(dir, { voiceMacroLabels: ['CQ'] });
  t.connect(); t.window('vfo');
  t.ask('save', 0, b64('a'));
  const hash = t.store.manifest[0].hash;
  assert.match(hash, /^[0-9a-f]{16}$/);
  assert.deepStrictEqual(t.log, [['device', { type: 'voice-macro-sync', idx: 0, label: 'CQ', audio: b64('a'), hash }], ['store'], ['vfo', 'voice-macros-changed']]);
  assert.deepStrictEqual(t.store.manifest, [{ idx: 0, label: 'CQ', hash, bytes: 1 }]);
  assert.deepStrictEqual([t.store.labels, t.store.audioOf(0), t.store.audioOf(1)], [['CQ'], b64('a'), null]);
  t.ask('save', 0, b64('longer'));
  assert.notStrictEqual(t.store.manifest[0].hash, hash, 'a new recording, a new hash');
  t.ask('labels-save', ['73']);
  assert.deepStrictEqual(t.log, [['saved', t.settings], ['device', { type: 'voice-macro-labels', labels: ['73'] }], ['vfo', 'voice-macros-changed']]);
  t.ask('delete', 0);
  assert.deepStrictEqual(t.log, [['device', { type: 'voice-macro-delete', idx: 0 }], ['store'], ['vfo', 'voice-macros-changed']]);
  t.server.client = false;
  t.ask('delete', 0);
  assert.deepStrictEqual(t.log.map((x) => x[0]), ['store', 'vfo'], 'nobody connected: nothing sent');
});
test('a device\'s recording is kept, confirmed to it and shown here; its label goes with the settings that hold now', (dir) => {
  const t = start(dir);
  t.connect(); t.window('vfo'); t.window('main');
  const now = {};
  t.settingsOwner.set(now);
  const got = t.hear('voice-macro-sync', { idx: 2, label: 'QTH', audio: b64('x') });
  assert.deepStrictEqual(got.map((x) => x.slice(0, 2)), [['saved', now], ['main', 'voice-macros-updated'], ['vfo', 'voice-macros-changed'], ['store'], got[4].slice(0, 2)]);
  assert.deepStrictEqual(got[4], ['device', { type: 'voice-macro-sync', idx: 2, label: 'QTH', audio: b64('x'), hash: t.store.manifest[0].hash }]);
  assert.ok(now.voiceMacroLabels.length === 25 && now.voiceMacroLabels[2] === 'QTH' && !t.settings.voiceMacroLabels);
  assert.deepStrictEqual(t.hear('voice-macro-sync', { idx: 5, label: 'no sound' }).map((x) => x[0]), ['saved', 'main', 'vfo', 'store'], 'nothing recorded there: nothing to confirm');
  assert.deepStrictEqual(t.hear('voice-macro-delete', { idx: 2 }).map((x) => x[0]), ['main', 'vfo', 'store', 'device']);
  assert.deepStrictEqual(t.ask('list'), []);
});
test('a server that starts gets the store at once; a closed window and an absent device get nothing', (dir) => {
  fs.mkdirSync(path.join(dir, 'voice-macros'));
  fs.writeFileSync(path.join(dir, 'voice-macros', 'macro-1.webm'), 'old');
  const t = start(dir, { voiceMacroLabels: ['', 'QRZ'] });
  t.connect();
  assert.deepStrictEqual(t.store.manifest.map((m) => [m.idx, m.label]), [[1, 'QRZ']]);
  const first = t.store.manifest[0].hash;
  fs.writeFileSync(path.join(dir, 'voice-macros', 'macro-1.webm'), 'new');
  fs.utimesSync(path.join(dir, 'voice-macros', 'macro-1.webm'), 1, 1);
  t.mod.voiceMacroStoreSync();
  assert.notStrictEqual(t.store.manifest[0].hash, first, 'other audio of the same length');
  for (const name of ['main', 'vfo']) t.windows.set(name, { isDestroyed: () => true, webContents: { send: () => assert.fail('gone') } });
  t.server.client = false;
  const kinds = (log) => log.map((x) => x[0]);
  t.ask('save', 2, b64('s')); assert.deepStrictEqual(kinds(t.log), ['store']);
  t.ask('labels-save', ['a']); assert.deepStrictEqual(kinds(t.log), ['saved']);
  assert.deepStrictEqual(kinds(t.hear('voice-macro-sync', { idx: 3, audio: b64('p') })), ['store'], 'no label sent: none saved');
  assert.deepStrictEqual(kinds(t.hear('voice-macro-delete', { idx: 3 })), ['store']);
  assert.deepStrictEqual(kinds(t.hear('voice-macro-delete', { idx: 3 })), ['store'], 'an empty slot');
  assert.deepStrictEqual(kinds(t.hear('vfo-profiles-update', { profiles: [] })), ['saved', 'profiles']);
});
test('a device clears a label; the folder is made by whichever comes first', (dir) => {
  const t = start(dir, { voiceMacroLabels: ['CQ'] }), folder = path.join(dir, 'voice-macros');
  t.connect();
  t.hear('voice-macro-sync', { idx: 0, label: '' });
  assert.strictEqual(t.settings.voiceMacroLabels[0], '');
  for (const go of [() => t.ask('list'), () => t.ask('save', 0, b64('x')), () => t.hear('voice-macro-sync', { idx: 0, audio: b64('x') }), () => t.mod.voiceMacroStoreSync()]) {
    fs.rmSync(folder, { recursive: true, force: true });
    go();
    assert.ok(fs.existsSync(folder));
  }
});
test('driving another shack, the list is that shack\'s', (dir) => {
  const t = start(dir);
  t.shack = { labels: [], filled: [4, 1] };
  assert.deepStrictEqual([t.ask('list'), t.shack.filled], [[1, 4], [4, 1]]);
});
test('VFO profiles from a device: cleaned, saved, sent back and shown in both windows', (dir) => {
  const t = start(dir);
  t.connect(); t.window('vfo'); t.window('main');
  const now = {};
  t.settingsOwner.set(now);
  const got = t.hear('vfo-profiles-update', { profiles: [
    { name: 'n'.repeat(80), freqKhz: '14250', mode: null, filterWidth: 0, txPower: 5000, id: 7 }, { freqKhz: 7074, mode: 'DIGU', filterWidth: '3000', txPower: 50 },
    null, 'x', [1], { freqKhz: 0 }, { freqKhz: 'high' },
  ] });
  const clean = [{ name: 'n'.repeat(64), freqKhz: 14250, mode: '', id: 7 }, { name: '', freqKhz: 7074, mode: 'DIGU', filterWidth: 3000, txPower: 50 }];
  assert.deepStrictEqual(got, [['saved', now], ['profiles', clean], ['vfo', 'vfo-profiles-changed', clean], ['main', 'vfo-profiles-changed', clean]]);
  const odd = Object.assign([1], { freqKhz: 7000 });
  t.hear('vfo-profiles-update', { profiles: [odd, { freqKhz: -7000 }, { freqKhz: 7000, filterWidth: Infinity, txPower: -1 }, { freqKhz: 7001, txPower: 0 }] });
  assert.deepStrictEqual(now.vfoProfiles, [{ freqKhz: 7000, name: '', mode: '' }, { freqKhz: 7001, name: '', mode: '', txPower: 0 }]);
  t.hear('vfo-profiles-update', { profiles: Array.from({ length: 600 }, () => ({ freqKhz: 1 })) });
  assert.strictEqual(now.vfoProfiles.length, 500);
  t.hear('vfo-profiles-update', { profiles: 'no list' });
  assert.deepStrictEqual(now.vfoProfiles, []);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
