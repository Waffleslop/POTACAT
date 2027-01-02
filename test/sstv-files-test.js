#!/usr/bin/env node
'use strict';
// main/sstv-pictures.js, main/sstv-template-import.js and main/sstv-style-packs.js, started with fakes and a folder
// of the test's own. Electron itself is a stand-in: pictures are their raw bytes, dialogs answer what the test says.
const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { ownedValue, ownedValues } = require('../lib/owned-value');

const electron = {
  nativeImage: { createFromBitmap: (bgra, size) => ({ toPNG: () => Buffer.from(JSON.stringify({ bgra: [...bgra], size })) }) },
  dialog: { showOpenDialog: async (over) => { electron.over = over; return electron.pick ? { filePaths: [electron.pick] } : { canceled: true }; } },
};
const load = Module._load;
Module._load = function (id, ...rest) { return id === 'electron' ? electron : load.call(this, id, ...rest); };

let pass = 0, fail = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-sstv-files-'));

function world(settings) {
  const t = { handlers: {}, log: [], settings, settingsOwner: ownedValue(null) };
  t.settingsOwner.set(settings);
  t.given = {
    ipcMain: { handle: (ch, fn) => { assert.ok(!t.handlers[ch], ch + ' twice'); t.handlers[ch] = fn; } },
    settingsOwner: t.settingsOwner, saveSettings: (s) => t.log.push(['saved', s]), sendCatLog: (s) => t.log.push(['log', s]),
  };
  t.ask = (ch, ...a) => t.handlers[ch]({}, ...a);
  return t;
}
function pictures(dial = [14230000, 'USB'], folder = dir) {
  const t = world({});
  t.mod = require('../main/sstv-pictures')({
    ...t.given, dialView: { hz: () => dial[0], mode: () => dial[1] }, onAirCall: () => 'W1AW/P', ensureSstvGalleryDirAsync: async () => folder,
    sstvGalleryRecordFromFile: async (f) => ({ filename: path.basename(f), filePath: f }), onSaved: (json) => t.log.push(['kept', fs.existsSync(json) ? json : 'not written yet']),
  });
  t.mod.register();
  return t;
}
const PIXEL = { imageData: [1, 2, 3, 4], width: 1, height: 1, mode: 'Scottie 1' };
const beside = (saved) => JSON.parse(fs.readFileSync(saved.filePath.replace(/\.png$/, '.json'), 'utf8'));

test('a picture is saved with where, when and how it was heard; main.js is told of its record file', async () => {
  const t = pictures();
  const saved = await t.mod.saveSstvImage({ ...PIXEL, freqHz: 7171000, rigMode: 'LSB', weak: true });
  assert.match(saved.filename, /^sstv_Scottie-1_7171kHz_W1AW-P_\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d_partial\.png$/);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(saved.filePath, 'utf8')), { bgra: [3, 2, 1, 4], size: { width: 1, height: 1 } });
  const m = beside(saved);
  assert.deepStrictEqual([m.freqHz, m.freqKhz, m.rigMode, m.callsign, m.partial, m.postProcessed], [7171000, 7171, 'LSB', 'W1AW/P', true, true]);
  assert.deepStrictEqual(t.log, [['kept', saved.filePath.replace(/\.png$/, '.json')]]);
});
test('with no place of its own it takes the dial of that moment; settings are the ones that hold now', async () => {
  const dial = [14230000, 'USB'], t = pictures(dial);
  dial[0] = 21340000;
  t.settingsOwner.set({ sstvPostProcess: false });
  const m = beside(await t.mod.saveSstvImage({ ...PIXEL, mode: 'Martin 1' }));
  assert.deepStrictEqual([m.freqHz, m.rigMode, m.postProcessed, m.partial], [21340000, 'USB', false, false]);
});
test('no folder, no picture and nobody told', async () => {
  const t = pictures(undefined, null);
  assert.strictEqual(await t.mod.saveSstvImage(PIXEL), null);
  assert.deepStrictEqual(t.log, []);
});
test('Keep saves a weak decode as a normal picture, and refuses one that is not whole', async () => {
  const t = pictures();
  const saved = await t.ask('sstv-keep-image', { ...PIXEL, mode: 'Robot 36', freqHz: 14230000 });
  assert.ok(!/partial/.test(saved.filename) && beside(saved).partial === false);
  assert.strictEqual(t.log[1][0], 'log');
  for (const bad of [null, {}, { ...PIXEL, width: 2 }, { ...PIXEL, imageData: 'abcd' }]) assert.strictEqual(await t.ask('sstv-keep-image', bad), null);
});

test('import: added after my own, none twice, 24 at most, stamped and saved; another file is refused', async () => {
  const mine = Array.from({ length: 22 }, (_, i) => ({ id: 'm' + i, texts: [] }));
  const t = world({ sstvTemplates: mine, sstvPacksClaimed: ['a'] }), windows = ownedValues(['main']);
  let popout = null;
  windows.set('main', { name: 'main' });
  require('../main/sstv-template-import')({
    ...t.given, windows, getSstvPopoutWin: () => popout,
    stampSstvTemplatesPatch: (p) => { t.log.push(['stamped']); p.stamp = 1; }, afterSstvSettingsSaved: (p) => t.log.push(['after', p.stamp]),
  }).register();
  t.settingsOwner.set(t.settings = { ...t.settings }); // replaced since the start: the ones that hold now
  const ask = () => t.ask('sstv-templates-import');
  electron.pick = null;
  assert.deepStrictEqual(await ask(), { ok: false, canceled: true });
  assert.deepStrictEqual(electron.over, { name: 'main' });
  popout = { name: 'sstv' };
  const file = (x) => { electron.pick = path.join(dir, 'in.json'); fs.writeFileSync(electron.pick, typeof x === 'string' ? x : JSON.stringify(x)); };
  for (const bad of ['{ half', {}, { potacatSstvTemplates: 1 }]) { file(bad); assert.strictEqual((await ask()).ok, false); }
  assert.deepStrictEqual([electron.over, t.log], [popout, []]);
  file({ potacatSstvTemplates: 1, templates: [{ id: 'm1', texts: [] }, { id: 'n1', texts: [] }, { id: 'n2', texts: [] }, { id: 'n3', texts: [] }, { id: 'n4' }], claimedPacks: ['a', 'b', 5], lookShuffle: 7 });
  assert.deepStrictEqual(await ask(), { ok: true, added: 2, skipped: 1 });
  assert.deepStrictEqual(t.settings.sstvTemplates.slice(21).map((x) => x.id), ['m21', 'n1', 'n2']);
  assert.deepStrictEqual([t.settings.sstvPacksClaimed, t.settings.sstvLookShuffle, t.settings.stamp], [['a', 'b'], 7, 1]);
  assert.deepStrictEqual(t.log.map((x) => x[0]), ['stamped', 'saved', 'after', 'log']);
});

test('style packs: list, claim and choose reach the window and the device; a device\'s claims are merged and answered', async () => {
  const t = world({ sstvPacksClaimed: [] }), sent = [], shown = [];
  const server = Object.assign(new EventEmitter(), { running: true, sendSstvPackClaims: (c) => sent.push(c) });
  const fetchWas = global.fetch;
  global.fetch = async () => { throw new Error('no network in a test'); };
  const timers = ['setTimeout', 'setInterval'].map((k) => [k, global[k]]);
  const armed = [];
  for (const [k] of timers) global[k] = () => { armed.push(k); return { unref() {} }; };
  try {
    require('../main/sstv-style-packs')({
      ...t.given, appRoot: path.join(__dirname, '..'), app: { getPath: () => dir, getVersion: () => '9.9.9' }, onRemoteServer: (fn) => fn(server),
      currentRemoteServer: () => server, getSstvPopoutWin: () => ({ isDestroyed: () => false, webContents: { send: (ch, v) => shown.push([ch, v]) } }),
    }).register();
  } finally { for (const [k, v] of timers) global[k] = v; }
  t.settingsOwner.set(t.settings = { ...t.settings }); // replaced since the start: the ones that hold now
  assert.deepStrictEqual(armed, ['setTimeout', 'setInterval'], 'started: the first look for packs, then every few hours');
  const list = await t.ask('sstv-packs-list');
  const packs = Array.isArray(list) ? list : list.packs;
  assert.ok(packs.length > 0, 'the packs that ship with the app');
  const id = packs[0].id;
  assert.ok(await t.ask('sstv-pack-get', id));
  await t.ask('sstv-pack-claim', id);
  assert.ok(t.settings.sstvPacksClaimed.includes(id));
  assert.ok(shown.some((x) => x[0] === 'sstv-packs-changed') && sent.length > 0);
  await t.ask('sstv-pack-set-active', id);
  assert.strictEqual(t.settings.sstvActivePack, id);
  sent.length = 0;
  server.emit('client-connected');
  assert.strictEqual(sent.length, 1);
  sent.length = 0;
  server.emit('sstv-pack-claims', { claimed: [], active: '', lookShuffle: 9 });
  for (let i = 0; i < 50 && !(t.settings.sstvLookShuffle === 9 && !t.settings.sstvActivePack && sent.length); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(t.settings.sstvLookShuffle === 9 && !t.settings.sstvActivePack && sent.length > 0, JSON.stringify(t.settings));
  await t.ask('sstv-pack-unclaim', id);
  assert.ok(!t.settings.sstvPacksClaimed.includes(id));
  // A device that holds the claim: merged here. One with nothing new: answered all the same, and nothing else tells it.
  const claims = async (claimed, done) => { sent.length = 0; server.emit('sstv-pack-claims', { claimed }); for (let i = 0; i < 50 && !done(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(done()); };
  await claims([id], () => t.settings.sstvPacksClaimed.includes(id) && sent.length === 2); // the change, then the answer
  await claims([id], () => sent.length === 1);
  global.fetch = fetchWas;
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message).slice(0, 700)); }
  }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
