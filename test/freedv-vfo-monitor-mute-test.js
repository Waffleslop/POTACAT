'use strict';
const { readSrc } = require('./_src');
// #1274: while FreeDV runs, the VFO window's radio monitor gets none of main's
// raw radio audio (the FreeDV signal is a hiss over the decoded voice); it gets
// it back when FreeDV stops. Every source that feeds the monitor follows it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const main = readSrc(path.join(__dirname, '..', 'main.js'));

test('the rule follows the FreeDV mute that ECHOCAT already uses', () => {
  assert.ok(/function vfoMonitorTakesRadioAudio\(\) \{\s*return !_freedvAudioMuted;\s*\}/.test(main));
  // FreeDV start sets the mute, stop clears it (the restore).
  const start = main.slice(main.indexOf('[FreeDV] Started'));
  assert.ok(/_freedvAudioMuted = true;/.test(start.slice(0, 400)));
  const stop = main.slice(main.indexOf('function stopFreedvEngine('));
  assert.ok(/_freedvAudioMuted = false;/.test(stop.slice(0, 800)));
});

test('every radio audio frame sent to the VFO window passes the rule', () => {
  const lines = main.split('\n').map((l, i) => ({ l, n: i + 1 }));
  const sends = lines.filter(({ l }) => /audioSafeSend\(vfoPopoutWin\.webContents, 'smartsdr-audio-frame'/.test(l));
  assert.strictEqual(sends.length, 4, 'SCU-LAN10, Flex Direct, Icom network, TCI');
  for (const { n } of sends) {
    // The rule is on the send's line or the if above it.
    const near = lines.slice(Math.max(0, n - 3), n).map((x) => x.l).join('\n');
    assert.ok(near.includes('vfoMonitorTakesRadioAudio()'), 'main.js:' + n + ' sends radio audio to the VFO window while FreeDV runs');
  }
});

test('ECHOCAT and the decoders still get the frames while FreeDV runs', () => {
  const lan = main.slice(main.indexOf('function handleYaesuLanAudioFrame('));
  const body = lan.slice(0, lan.indexOf('\n}\n'));
  assert.ok(/if \(remoteAudioWin\) audioSafeSend\(remoteAudioWin\.webContents, 'smartsdr-audio-frame'/.test(body));
  assert.ok(/if \(freedvEngine\) \{/.test(body), 'FreeDV still hears SCU-LAN10');
});
