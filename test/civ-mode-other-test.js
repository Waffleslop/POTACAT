// The TX VFO's mode over CI-V (#1169, KJ4M IC-7300): Split up turned split on
// and set VFO B's frequency (25 01) but never its mode, so with B in USB a CW
// key-down gave sidetone and no RF. Split up now copies the receive VFO's
// mode, DATA state and filter to the unselected VFO with 26 01, after reading
// B's own mode; Split off puts that mode back. Frame format: IC-7300MK2 CI-V
// reference p. 23 (command 26, 00 selected / 01 unselected, then mode, data,
// filter), and the 26 00 transceive parser already in civ-codec.
// Run: node test/civ-mode-other-test.js
'use strict';

const assert = require('assert');
const { CivCodec } = require('../lib/codecs/civ-codec');
const { RIG_MODELS } = require('../lib/rig-models');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
}

// Frames FROM the radio are FE FE E0 94 <cmd> ... FD; frames TO it FE FE 94 E0 ...
const from94 = (...bytes) => Buffer.from([0xFE, 0xFE, 0xE0, 0x94, ...bytes, 0xFD]);
function radio(overrides) {
  const writes = [];
  const codec = new CivCodec(RIG_MODELS['IC-7300'], (d) => writes.push(Buffer.from(d).toString('hex')));
  const logs = [], errors = [];
  codec.on('log', (l) => logs.push(l));
  codec.on('error', (e) => errors.push(e));
  Object.assign(codec, overrides || {});
  return { codec, writes, logs, errors };
}
// The receive VFO as the poll last reported it: mode reply 04 <mode> <filter>, DATA reply 1A 06 <data> <filter>.
function receiveVfo(codec, mode, fil, data) {
  codec.onData(from94(0x1A, 0x06, data || 0x00, data ? fil : 0x00));
  codec.onData(from94(0x04, mode, fil));
}

console.log('CI-V other-VFO mode (#1169)');

test('the codec has copyModeToOther and restoreModeOther (the fix exists)', () => {
  const { codec } = radio();
  assert.strictEqual(typeof codec.copyModeToOther, 'function');
  assert.strictEqual(typeof codec.restoreModeOther, 'function');
});

test('CW on the receive VFO: 26 01 03 00 <filter> to the unselected VFO, nothing else', () => {
  const { codec, writes } = radio();
  receiveVfo(codec, 0x03, 0x02);
  assert.strictEqual(codec.copyModeToOther(), true);
  assert.deepStrictEqual(writes, ['fefe94e026010300' + '02' + 'fd']);
});

test('CW-R stays CW-R (07), not CW', () => {
  const { codec, writes } = radio();
  receiveVfo(codec, 0x07, 0x01);
  codec.copyModeToOther();
  assert.deepStrictEqual(writes, ['fefe94e026010700' + '01' + 'fd']);
});

test('USB-D2 copies the DATA number and that mode\'s filter', () => {
  const { codec, writes } = radio();
  receiveVfo(codec, 0x01, 0x03, 0x02);
  codec.copyModeToOther();
  assert.deepStrictEqual(writes, ['fefe94e02601010203fd']);
});

test('with save: reads 26 01 first, keeps the reply, and Split off sends it back', () => {
  const { codec, writes } = radio();
  receiveVfo(codec, 0x03, 0x02);
  codec.copyModeToOther({ save: true });
  assert.deepStrictEqual(writes, ['fefe94e02601fd', 'fefe94e026010300' + '02' + 'fd'], 'read, then set');
  codec.onData(from94(0x26, 0x01, 0x01, 0x00, 0x01));   // B was USB, DATA off, FIL1
  codec.onData(from94(0xFB));                           // ACK of the set
  writes.length = 0;
  assert.strictEqual(codec.restoreModeOther(), true);
  assert.deepStrictEqual(writes, ['fefe94e02601010001fd'], 'B back to USB FIL1');
  writes.length = 0;
  assert.strictEqual(codec.restoreModeOther(), false, 'once only');
  assert.deepStrictEqual(writes, []);
});

test('B\'s mode never read (no reply): Split off restores nothing', () => {
  const { codec, writes } = radio();
  receiveVfo(codec, 0x03, 0x02);
  codec.copyModeToOther({ save: true });
  writes.length = 0;
  assert.strictEqual(codec.restoreModeOther(), false);
  assert.deepStrictEqual(writes, []);
});

test('a copy without save (a new N while split is on) keeps the mode saved by the first press', () => {
  const { codec, writes } = radio();
  receiveVfo(codec, 0x03, 0x02);
  codec.copyModeToOther({ save: true });
  codec.onData(from94(0x26, 0x01, 0x01, 0x00, 0x01));
  codec.copyModeToOther();
  writes.length = 0;
  codec.restoreModeOther();
  assert.deepStrictEqual(writes, ['fefe94e02601010001fd']);
});

test('split turned off on the radio itself drops the saved mode (that session ended)', () => {
  const { codec, writes } = radio();
  codec.onData(from94(0x0F, 0x01));
  receiveVfo(codec, 0x03, 0x02);
  codec.copyModeToOther({ save: true });
  codec.onData(from94(0x26, 0x01, 0x01, 0x00, 0x01));
  codec.onData(from94(0x0F, 0x00));
  writes.length = 0;
  assert.strictEqual(codec.restoreModeOther(), false);
  assert.deepStrictEqual(writes, []);
});

test('no mode from the radio yet: nothing sent', () => {
  const { codec, writes } = radio();
  assert.strictEqual(codec.copyModeToOther({ save: true }), false);
  assert.deepStrictEqual(writes, []);
});

test('an Icom without command 26 NAKs: quiet (no CI-V error), latched off after three, nothing to put back', () => {
  const { codec, writes, logs, errors } = radio();
  receiveVfo(codec, 0x03, 0x02);
  for (let i = 0; i < 2; i++) {
    codec.copyModeToOther({ save: true });
    codec.onData(from94(0xFA));
    codec.onData(from94(0xFA));
  }
  assert.strictEqual(errors.length, 0, 'never raised as a CI-V error');
  assert.ok(logs.some(l => /26 01\) not supported/.test(l)), logs.join('\n'));
  writes.length = 0;
  assert.strictEqual(codec.copyModeToOther({ save: true }), false);
  assert.strictEqual(codec.restoreModeOther(), false);
  assert.deepStrictEqual(writes, []);
});

test('the 26 00 transceive broadcast (selected VFO) is not taken as B\'s mode', () => {
  const { codec, writes } = radio();
  receiveVfo(codec, 0x03, 0x02);
  codec.copyModeToOther({ save: true });
  codec.onData(from94(0x26, 0x00, 0x03, 0x00, 0x02));
  writes.length = 0;
  assert.strictEqual(codec.restoreModeOther(), false);
});

test('the test is in the runner list', () => {
  const fs = require('fs');
  const path = require('path');
  assert.ok(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'run-tests.js'), 'utf8').includes("'test/civ-mode-other-test.js'"));
});

console.log(`\nciv-mode-other-test: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
