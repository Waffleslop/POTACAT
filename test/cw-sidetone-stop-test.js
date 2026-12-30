'use strict';
const { readSrc } = require('./_src');
// #1270: the desktop-made CW audio copy sent to the phone stops on every CW
// stop (the phone's CW Stop, the desktop's Stop and ESC, the phone's
// emergency stop). Audio only; keying is untouched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const V = require('../lib/cw-sidetone-voices');

const read = (f) => readSrc(path.join(__dirname, '..', f));

function fakeTone() {
  const calls = [];
  const gain = {
    value: 1,
    cancelScheduledValues(t) { calls.push('cancel:' + t); },
  };
  return {
    calls,
    env: { gain },
    osc: {
      stop(t) { calls.push('stop:' + t); },
      disconnect() { calls.push('disconnect'); },
    },
  };
}

test('stopAll silences every scheduled tone at once', () => {
  const list = V.create();
  const a = fakeTone(), b = fakeTone();
  list.add(a.osc, a.env, 10, 0);
  list.add(b.osc, b.env, 12, 0);
  assert.strictEqual(list.size(), 2);
  assert.strictEqual(list.stopAll(), 2);
  for (const t of [a, b]) {
    assert.deepStrictEqual(t.calls, ['cancel:0', 'stop:0', 'disconnect']);
    assert.strictEqual(t.env.gain.value, 0);
  }
  assert.strictEqual(list.size(), 0);
  assert.strictEqual(list.stopAll(), 0, 'a second stop finds nothing to do');
});

test('tones that already played are dropped as new ones are added', () => {
  const list = V.create();
  const old = fakeTone(), next = fakeTone();
  list.add(old.osc, old.env, 1.0, 0);
  list.add(next.osc, next.env, 3.0, 2.0); // now = 2.0: the first ended at 1.0
  assert.strictEqual(list.size(), 1);
  list.stopAll();
  assert.deepStrictEqual(old.calls, [], 'a tone that finished is left alone');
});

test('one tone that throws does not keep the rest playing', () => {
  const list = V.create();
  const bad = { stop() { throw new Error('InvalidStateError'); }, disconnect() { throw new Error('gone'); } };
  const good = fakeTone();
  list.add(bad, null, 5, 0);
  list.add(good.osc, good.env, 5, 0);
  assert.strictEqual(list.stopAll(), 2);
  assert.ok(good.calls.includes('stop:0'));
  assert.ok(good.calls.includes('disconnect'));
});

test('the remote-audio window keeps each tone and stops them on cw-sidetone-stop', () => {
  const html = read('renderer/remote-audio.html');
  assert.ok(html.includes('<script src="../lib/cw-sidetone-voices.js"></script>'));
  assert.ok(/_cwSidetoneVoices\.add\(osc, env,/.test(html), 'every oscillator is kept');
  assert.ok(/window\.api\.onCwSidetoneStop\(\(\) => \{[\s\S]{0,120}_cwSidetoneVoices\.stopAll\(\)/.test(html));
  const pre = read('preload-remote-audio.js');
  assert.ok(/onCwSidetoneStop: \(cb\) => ipcRenderer\.on\('cw-sidetone-stop'/.test(pre));
});

test('every CW stop path sends cw-sidetone-stop, and keying calls are unchanged', () => {
  const main = read('main.js');
  assert.ok(/function stopCwSidetoneCopy\(\) \{[\s\S]{0,200}webContents\.send\('cw-sidetone-stop'\)/.test(main));
  // The phone's CW Stop
  assert.ok(/remoteServer\.on\('cw-cancel-text', \(\) => \{\s*cancelAllCwSends\(\);\s*stopCwSidetoneCopy\(\);/.test(main));
  // The phone's emergency stop
  assert.ok(/remoteServer\.on\('estop', \(\) => \{\s*stopCwSidetoneCopy\(\);/.test(main));
  // The desktop's Stop and ESC
  assert.ok(/ipcMain\.on\('cw-stop', \(\) => \{\s*stopCwSidetoneCopy\(\);/.test(main));
  assert.ok(/ipcMain\.on\('cw-cancel', \(\) => \{\s*stopCwSidetoneCopy\(\);/.test(main));
  // The copy's stop is not part of the shared keying cancel.
  const cancel = main.slice(main.indexOf('function cancelAllCwSends() {'));
  const body = cancel.slice(0, cancel.indexOf('\n}\n'));
  assert.ok(!body.includes('stopCwSidetoneCopy'), 'cancelAllCwSends is unchanged');
  // The server tells an emergency stop apart from a plain PTT release.
  const rs = read('lib/remote-server.js');
  assert.ok(/case 'estop':[\s\S]{0,400}this\.emit\('estop'\);/.test(rs));
});
