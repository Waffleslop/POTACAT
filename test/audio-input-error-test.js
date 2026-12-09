#!/usr/bin/env node
'use strict';
// The radio audio input open-failure message (lib/audio-input-error.js), used
// by the ECHOCAT audio bridge (renderer/remote-audio.html). #1225: a device
// that was found but would not start (NotReadableError) was told "not found".
// Run: node test/audio-input-error-test.js

const assert = require('assert');
const { radioInputOpenError } = require('../lib/audio-input-error');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
const err = (name, message) => ({ name, message });
const FIX_PATH = 'Settings > Radio, Edit the rig, Audio Devices, RX audio in';

test('NotReadableError says found but could not be started, never "not found" (#1225)', () => {
  const t = radioInputOpenError({ error: err('NotReadableError', 'Could not start audio source'), deviceId: 'abc' });
  assert.ok(/found but could not be started/.test(t), t);
  assert.ok(!/not found/i.test(t), 'still says not found: ' + t);
  assert.ok(/Another program may be using it/.test(t), t);
  assert.ok(/Reason: NotReadableError: Could not start audio source$/.test(t), 'keeps the raw reason: ' + t);
  assert.ok(!/Audio MIDI Setup/.test(t), 'no Mac step off a Mac');
});
test('NotReadableError on a Mac adds the Audio MIDI Setup 44,100 Hz step', () => {
  const t = radioInputOpenError({ error: err('NotReadableError', 'Could not start audio source'), deviceId: 'abc', platform: 'darwin' });
  assert.ok(/Audio MIDI Setup/.test(t) && /44,100 Hz/.test(t), t);
});
test('a missing or stale device keeps the not-found text and the fix path', () => {
  for (const e of [err('OverconstrainedError', ''), err('NotFoundError', 'Requested device not found')]) {
    const t = radioInputOpenError({ error: e, deviceId: 'abc' });
    assert.ok(/^Radio audio input not found/.test(t), t);
    assert.ok(t.includes(FIX_PATH), t);
    assert.ok(t.includes('Reason: ' + e.name), 'names the error: ' + t);
  }
});
test('a raw ALSA id names the PulseAudio/PipeWire fix, whatever the error', () => {
  const t = radioInputOpenError({ error: err('NotReadableError', ''), deviceId: 'alsa:plughw:1,0' });
  assert.ok(/raw ALSA device \("alsa:plughw:1,0"\)/.test(t), t);
  assert.ok(/ALSA hardware \(raw\)/.test(t), t);
});
test('every message says the microphone was NOT used', () => {
  for (const o of [
    { error: err('NotReadableError', 'x'), deviceId: 'a' },
    { error: err('NotReadableError', 'x'), deviceId: 'a', platform: 'darwin' },
    { error: err('OverconstrainedError', ''), deviceId: 'a' },
    { error: err('NotFoundError', ''), deviceId: 'alsa:hw:0' },
    { error: 'plain string', deviceId: 'a' },
  ]) assert.ok(/microphone was NOT used/.test(radioInputOpenError(o)), JSON.stringify(o));
});
test('an error with no name or message still gives a reason', () => {
  const t = radioInputOpenError({ error: 'boom', deviceId: 'a' });
  assert.ok(/Reason: boom$/.test(t), t);
});

console.log(`\nAudio input error: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
