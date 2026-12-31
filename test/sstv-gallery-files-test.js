#!/usr/bin/env node
'use strict';
// main/sstv-gallery.js: the SSTV picture folder and its file handlers, started
// as the app starts them, with fakes for Electron and a folder made for the test.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ownedValues } = require('../lib/owned-value');

const tests = [], made = [];
const test = (name, fn) => tests.push([name, fn]);

function station() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sstv-gallery-files-'));
  made.push(dir);
  const handlers = new Map(), order = [], opened = [], logged = [];
  let settings = { sstvDecodedImagesPath: dir };
  const parts = {
    app: { getPath: (k) => path.join(dir, 'app-' + k) },
    ipcMain: { handle: (name, fn) => { assert.ok(!handlers.has(name), name + ' handled twice'); handlers.set(name, fn); order.push(name); } },
    nativeImage: {},
    windows: ownedValues(['main']),
    getSettings: () => settings,
    getSstvPopoutWin: () => null,
    sendCatLog: (m) => logged.push(m),
    openFolderLogged: async (d, label, tag) => { opened.push([d, label, tag]); return { ok: true, dir: d }; },
  };
  const gallery = require('../main/sstv-gallery')(parts);
  return { dir, handlers, order, opened, logged, gallery, setSettings: (s) => { settings = s; } };
}

test('each start call adds its own handlers, once, in the order the app calls them', () => {
  const s = station();
  assert.deepStrictEqual(s.order, [], 'starting the file handles nothing yet');
  s.gallery.registerSetCall(); s.gallery.registerExport(); s.gallery.registerGallery(); s.gallery.registerOpenFolder();
  assert.deepStrictEqual(s.order, ['sstv-gallery-set-call', 'sstv-templates-export', 'sstv-get-gallery', 'sstv-delete-image', 'sstv-load-file', 'sstv-open-gallery-folder']);
});

test('the folder is the one in the settings in force now, else Pictures/POTACAT/SSTV-RX', () => {
  const s = station();
  assert.strictEqual(s.gallery.getSstvGalleryDir(), s.dir);
  s.setSettings({});
  assert.strictEqual(s.gallery.getSstvGalleryDir(), path.join(s.dir, 'app-pictures', 'POTACAT', 'SSTV-RX'));
  assert.strictEqual(s.gallery.defaultSstvGalleryDir(), s.gallery.getSstvGalleryDir());
});

test('a call is kept beside its picture, cleaned, and never outside the folder', async () => {
  const s = station(); s.gallery.registerSetCall();
  const set = s.handlers.get('sstv-gallery-set-call');
  fs.writeFileSync(path.join(s.dir, 'a.json'), JSON.stringify({ mode: 'Scottie 1' }));
  assert.strictEqual(await set(null, { filename: 'a.png', call: 'k1abc/p <x>' }), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(s.dir, 'a.json'), 'utf8')), { mode: 'Scottie 1', theirCall: 'K1ABC/PX' });
  const outside = path.join(path.dirname(s.dir), 'sstv-gallery-files-outside.json');
  fs.rmSync(outside, { force: true }); // one left by a run that failed here
  try {
    assert.strictEqual(await set(null, { filename: '../sstv-gallery-files-outside.png', call: 'K1ABC' }), true);
    assert.ok(!fs.existsSync(outside), 'nothing is written above the folder');
    assert.ok(fs.existsSync(path.join(s.dir, 'sstv-gallery-files-outside.json')));
  } finally { fs.rmSync(outside, { force: true }); }
  assert.strictEqual(await set(null, {}), false);
});

test('deleting a picture takes the picture and its note, and only inside the folder', async () => {
  const s = station(); s.gallery.registerGallery();
  const del = s.handlers.get('sstv-delete-image');
  const outside = path.join(path.dirname(s.dir), 'sstv-gallery-files-keep.png');
  fs.writeFileSync(outside, 'x');
  for (const f of ['b.png', 'b.json', 'c.png']) fs.writeFileSync(path.join(s.dir, f), 'x');
  try {
    assert.strictEqual(await del(null, 'b.png'), true);
    assert.deepStrictEqual(fs.readdirSync(s.dir).sort(), ['c.png']);
    assert.strictEqual(await del(null, '../sstv-gallery-files-keep.png'), true);
    assert.ok(fs.existsSync(outside), 'a name with a path in it reaches no other folder');
  } finally { fs.unlinkSync(outside); }
});

test('the gallery makes its folder off the main thread and answers with a list', async () => {
  const s = station(); s.gallery.registerGallery();
  const sub = path.join(s.dir, 'made-here');
  s.setSettings({ sstvDecodedImagesPath: sub });
  assert.strictEqual(await s.gallery.ensureSstvGalleryDirAsync(), sub);
  assert.ok(fs.statSync(sub).isDirectory());
  assert.deepStrictEqual(await s.handlers.get('sstv-get-gallery')(), []);
});

test('Open folder is asked for the folder in force now', async () => {
  const s = station(); s.gallery.registerOpenFolder();
  const r = await s.handlers.get('sstv-open-gallery-folder')();
  assert.deepStrictEqual(s.opened, [[s.dir, 'SSTV pictures folder', 'SSTV']]);
  assert.strictEqual(r.ok, true);
});

(async () => {
  let pass = 0, fail = 0;
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
  }
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
