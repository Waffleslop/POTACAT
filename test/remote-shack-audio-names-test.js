#!/usr/bin/env node
'use strict';
// #1264: the remote-shack Speaker and Microphone (settings.remoteShackAudio,
// on a PC driving a remote shack) showed "Saved device (not found)" after a
// relaunch once Windows devices were added or removed: they matched by device
// ID only. They now learn the device's name and follow a unique exact name,
// the rig devices' rule (lib/audio-device-heal.js).
// Run: node test/remote-shack-audio-names-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const H = require('../lib/audio-device-heal');
const read = (...p) => readSrc(path.join(__dirname, '..', ...p));

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
const dev = (kind, deviceId, label) => ({ kind, deviceId, label });
const HEADSET_OUT = 'Headphones (USB Headset)';
const HEADSET_IN = 'Microphone (USB Headset)';

console.log('Remote-shack speaker and microphone follow their name (#1264)');
test('the ID found: used as-is, and its name is learned', () => {
  const prefs = { outputId: 'o1', inputId: 'i1', volume: 0.5 };
  const r = H.healRemoteShackAudio(prefs, [dev('audiooutput', 'o1', HEADSET_OUT), dev('audioinput', 'i1', HEADSET_IN)]);
  assert.strictEqual(r.prefs.outputId, 'o1');
  assert.strictEqual(r.prefs.inputId, 'i1');
  assert.deepStrictEqual(r.patch, { outputLabel: HEADSET_OUT, inputLabel: HEADSET_IN }, 'only the names are saved');
  assert.strictEqual(r.prefs.volume, 0.5);
  assert.deepStrictEqual(r.notes, []);
  const again = H.healRemoteShackAudio(r.prefs, [dev('audiooutput', 'o1', HEADSET_OUT), dev('audioinput', 'i1', HEADSET_IN)]);
  assert.strictEqual(again.changed, false, 'nothing to save once the name is known');
});
test('the ID gone, one exact name match: followed and re-saved', () => {
  const prefs = { outputId: 'o-old', outputLabel: HEADSET_OUT, inputId: 'i-old', inputLabel: HEADSET_IN };
  const r = H.healRemoteShackAudio(prefs, [
    dev('audiooutput', 'default', 'Default - ' + HEADSET_OUT),
    dev('audiooutput', 'o-new', HEADSET_OUT), dev('audiooutput', 'x', 'Speakers (Realtek)'),
    dev('audioinput', 'i-new', HEADSET_IN),
  ]);
  assert.strictEqual(r.changed, true);
  assert.deepStrictEqual(r.patch, { outputId: 'o-new', outputLabel: HEADSET_OUT, inputId: 'i-new', inputLabel: HEADSET_IN });
  assert.strictEqual(prefs.outputId, 'o-old', 'input not mutated');
  assert.ok(/speaker "Headphones \(USB Headset\)" came back under a new device ID/.test(r.notes[0]), r.notes[0]);
});
test('the ID gone, two devices with that name: not found', () => {
  const r = H.healRemoteShackAudio({ outputId: 'gone', outputLabel: HEADSET_OUT },
    [dev('audiooutput', 'a', HEADSET_OUT), dev('audiooutput', 'b', HEADSET_OUT)]);
  assert.strictEqual(r.changed, false);
  assert.strictEqual(r.prefs.outputId, 'gone');
  assert.deepStrictEqual(r.patch, {});
  assert.ok(/2 devices share that name/.test(r.notes[0]));
});
test('the ID gone, no name saved (an old save): not found, as today', () => {
  const r = H.healRemoteShackAudio({ outputId: 'gone', inputId: 'gone2' },
    [dev('audiooutput', 'a', HEADSET_OUT), dev('audioinput', 'b', HEADSET_IN)]);
  assert.strictEqual(r.changed, false);
  assert.strictEqual(r.prefs.outputId, 'gone');
  assert.strictEqual(r.prefs.inputId, 'gone2');
});
test('never a different device; an input name never matches an output; System default untouched', () => {
  assert.strictEqual(H.healRemoteShackAudio({ outputId: 'gone', outputLabel: HEADSET_OUT }, [dev('audiooutput', 'x', 'Speakers (Realtek)')]).changed, false);
  assert.strictEqual(H.healRemoteShackAudio({ inputId: 'gone', inputLabel: 'USB Headset' }, [dev('audiooutput', 'o', 'USB Headset')]).changed, false);
  assert.strictEqual(H.healRemoteShackAudio({ outputId: '', inputId: '' }, [dev('audiooutput', 'o', HEADSET_OUT)]).changed, false);
  assert.strictEqual(H.healRemoteShackAudio({ outputId: 'o', outputLabel: 'x' }, [dev('audiooutput', 'o', '')]).changed, false, 'blank labels (no permission) learn nothing');
});
test('the rig devices and the remote-shack devices share one matcher', () => {
  const src = read('lib', 'audio-device-heal.js');
  assert.strictEqual((src.match(/function followSavedDevice\(/g) || []).length, 1);
  assert.ok((src.match(/followSavedDevice\(/g) || []).length >= 3, 'used by both heal functions');
});
test('main saves the names and keeps old saves working', () => {
  const main = read('main.js');
  assert.ok(/outputLabel: typeof a\.outputLabel === 'string' \? a\.outputLabel : ''/.test(main));
  assert.ok(/inputLabel: typeof a\.inputLabel === 'string' \? a\.inputLabel : ''/.test(main));
  assert.ok(/else if \(next\.outputId !== before\.outputId\) next\.outputLabel = ''/.test(main), 'a new ID without a name drops the old name');
  assert.ok(/else if \(next\.inputId !== before\.inputId\) next\.inputLabel = ''/.test(main));
});
test('the Settings pickers save the name on pick and follow it on load', () => {
  const app = read('renderer', 'app.js');
  assert.ok(/AudioDeviceHeal\.healRemoteShackAudio\(/.test(app));
  assert.ok(/set\(\{ outputId: outSel\.value, outputLabel: /.test(app));
  assert.ok(/set\(\{ inputId: inSel\.value, inputLabel: /.test(app));
  assert.ok(!/Device lists by LABEL/.test(app), 'the misleading comment is gone');
});
test('the remote audio client page applies the same rule', () => {
  const html = read('renderer', 'remote-audio-client.html');
  assert.ok(/<script src="\.\.\/lib\/audio-device-heal\.js"><\/script>/.test(html));
  assert.ok(/healRemoteShackAudio\(cfg,/.test(html));
  assert.ok(/onStart\(async \(\) => \{ await followDevicesByName\(\);/.test(html));
});
test('run-tests registers this file', () => {
  assert.ok(read('scripts', 'run-tests.js').includes("'test/remote-shack-audio-names-test.js'"));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
