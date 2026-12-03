// A typed frequency no radio can tune (3581.5 read as MHz) was refused by
// tuneRadio with one CAT log line; the window that asked and the remote device
// saw the display snap back with no reason (GitHub #1202). The refusal now goes
// back as the existing tune-blocked notice. Which frequencies are accepted is
// unchanged (lib/tune-plausible.js).
// Run: node test/tune-plausible-test.js
'use strict';
const { readSrc } = require('./_src');

const assert = require('assert');
const path = require('path');
const T = require('../lib/tune-plausible');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
}
const root = path.join(__dirname, '..');
const main = readSrc(path.join(root, 'main.js'));
function fnBody(src, name) {
  const i = src.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name + ' exists');
  const j = src.indexOf('\nfunction ', i + 10);
  return src.slice(i, j < 0 ? i + 4000 : j);
}
function block(src, start) {
  const i = src.indexOf(start);
  assert.ok(i >= 0, start + ' exists');
  return src.slice(i, src.indexOf('\n  });', i));
}

console.log('implausible tune notice (#1202)');

test('the accepted range is unchanged: above 0, up to 2000 MHz', () => {
  assert.strictEqual(T.MAX_TUNE_MHZ, 2000);
  for (const hz of [1, 3515000, 3581500, 14074000, 432100000, 1296100000, 2000e6]) {
    assert.strictEqual(T.implausibleTune(hz), null, hz + ' Hz is tuned');
  }
  for (const hz of [0, -1, NaN, Infinity, 2000e6 + 1, 3581.5e6]) {
    assert.ok(T.implausibleTune(hz), hz + ' Hz is refused');
  }
});

test('3581.5 typed (read as MHz): says why and how to type 3581.5 kHz', () => {
  const r = T.implausibleTune(3581.5e6);
  assert.strictEqual(r.reason, 'Not tuned: 3581.5 MHz is beyond any radio. For 3581.5 kHz, type 3.5815 (a point means MHz).');
});

test('no kHz hint when that reading is impossible too; nonsense says so plainly', () => {
  assert.strictEqual(T.implausibleTune(5e12).reason, 'Not tuned: 5000000 MHz is beyond any radio.');
  assert.strictEqual(T.implausibleTune(NaN).reason, 'Not tuned: that is not a frequency a radio can tune.');
  assert.strictEqual(T.implausibleTune(0).reason, 'Not tuned: that is not a frequency a radio can tune.');
});

test('tuneRadio uses the rule, still logs the refusal, and returns the reason', () => {
  const t = fnBody(main, 'tuneRadio');
  const g = t.indexOf('TunePlausible.implausibleTune(freqHz)');
  assert.ok(g > 0, 'the guard is lib/tune-plausible.js');
  const rej = t.indexOf('REJECTED implausible frequency');
  assert.ok(rej > g, 'the log line stays');
  assert.ok(/return \{ refused: _implausible\.reason \};/.test(t.slice(rej, rej + 400)), 'the reason goes back to the caller');
});

test('the window that asked gets tune-blocked with the reason', () => {
  const b = block(main, "ipcMain.on('tune', (_e, {");
  assert.ok(/const _tuned = tuneRadio\(/.test(b), 'the IPC handler keeps tuneRadio\'s answer');
  assert.ok(/if \(_tuned && _tuned\.refused\) _e\.sender\.send\('tune-blocked', _tuned\.refused\);/.test(b));
});

test('the ECHOCAT / remote POTACAT device that asked gets tune-blocked with the reason', () => {
  const b = block(main, "remoteServer.on('tune', ({ freqKhz,");
  assert.ok(/const _tuned = tuneRadio\(/.test(b), 'the remote handler keeps tuneRadio\'s answer');
  assert.ok(/if \(_tuned && _tuned\.refused\) \{[^}]*remoteServer\.sendToAsker\(\{ type: 'tune-blocked', reason: _tuned\.refused \}\);/.test(b));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
