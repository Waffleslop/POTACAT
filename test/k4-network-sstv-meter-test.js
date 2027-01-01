// Elecraft K4 over the network (2026-12-17 report): the S-meter read S1 while
// the radio showed S6, and SSTV played the picture to a PC sound device so the
// K4 keyed with no audio.
//   - S-meter: in K4 mode (K41;) SM is a bar count 00-42 with no published
//     S-unit map; SMH is dBm (K4 Programmer's Reference rev D5). POTACAT polls
//     SMH and converts dBm to the 0-255 scale (S9 = -73 dBm = 120).
//   - SSTV: with no transmit sound device chosen, the picture goes over the K4
//     link in Opus frames, as FT8 does (#1283).
// Run: node test/k4-network-sstv-meter-test.js
'use strict';
const { readSrc } = require('./_src');

const assert = require('assert');
const path = require('path');
const K4Smeter = require('../lib/k4-smeter');
const K4Tx = require('../lib/k4-jtcat-tx');
const { CatClient } = require('../lib/cat');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
}
const root = path.join(__dirname, '..');
const main = readSrc(path.join(root, 'main.js'));
console.log('K4 network: S-meter and SSTV');

test('SMH replies parse to dBm; anything else is not a reading', () => {
  assert.strictEqual(K4Smeter.parseSmh('SMH-073'), -73);
  assert.strictEqual(K4Smeter.parseSmh('SMH+005'), 5);
  assert.strictEqual(K4Smeter.parseSmh('SMH$-101'), -101);
  assert.strictEqual(K4Smeter.parseSmh('SM07'), null);
  assert.strictEqual(K4Smeter.parseSmh('SMH'), null);
});

test('dBm lands on the scale every meter draws: S9 at 120, S6 at 80, S0 at 0', () => {
  const s = (v) => Math.round(v * 9 / 120); // the meters' S-unit for a value at or below S9
  assert.ok(Math.abs(K4Smeter.scaleFromDbm(-73) - 120) <= 1, 'S9');
  assert.strictEqual(s(K4Smeter.scaleFromDbm(-91)), 6, 'S6 = -91 dBm');
  assert.strictEqual(K4Smeter.scaleFromDbm(-140), 0);
  assert.strictEqual(K4Smeter.scaleFromDbm(0), 255);
});

function k4Client() {
  const c = new CatClient();
  c._target = { type: 'k4-network', host: 'k4.local', port: 9205 };
  const got = [];
  c.on('smeter', (v, dbm) => got.push({ v, dbm }));
  return { c, got };
}

test('the K4 link turns an SMH reply into a meter reading with its dBm', () => {
  const { c, got } = k4Client();
  c._onData(Buffer.from('SMH-091;'));
  assert.strictEqual(got.length, 1);
  assert.strictEqual(got[0].dbm, -91);
  assert.strictEqual(Math.round(got[0].v * 9 / 120), 6);
});

test('the K4 link ignores SM bar counts (no S-unit map); other radios still read SM', () => {
  const { c, got } = k4Client();
  c._onData(Buffer.from('SM13;'));
  assert.strictEqual(got.length, 0, 'a bar count was drawn as a meter value');
  const other = new CatClient();
  other._target = { type: 'tcp', host: 'flex', port: 5002 };
  const seen = [];
  other.on('smeter', (v) => seen.push(v));
  other._onData(Buffer.from('SM0120;'));
  assert.deepStrictEqual(seen, [120]);
});

test('the K4 link polls SMH; other links do not', () => {
  const src = readSrc(path.join(root, 'lib', 'cat.js'));
  assert.ok(/if \(this\._isK4Network\(\)\) this\._write\('SMH;'\);/.test(src));
  assert.ok(/_isK4Network\(\) \{ return !!\(this\._target && this\._target\.type === 'k4-network'\); \}/.test(src));
});

test('SSTV goes over the K4 link only with no transmit sound device chosen', () => {
  const u = K4Tx.sstvUsesK4Network;
  assert.strictEqual(u({ targetType: 'k4-network', rigOutput: '', sstvOutput: '' }), true);
  assert.strictEqual(u({ targetType: 'k4-network', rigOutput: 'usb-codec', sstvOutput: '' }), false, 'the radio has a sound device');
  assert.strictEqual(u({ targetType: 'k4-network', rigOutput: '', sstvOutput: 'signalink' }), false, 'SSTV has its own device');
  assert.strictEqual(u({ targetType: 'serial', rigOutput: '', sstvOutput: '' }), false);
});

test('48 kHz picture audio goes to 12 kHz by a 4-sample average', () => {
  const d = K4Tx.decimate48to12(new Float32Array([1, 1, 1, 1, 0, 0, 0.4, 0.4, 0.5]));
  assert.strictEqual(d.length, 2);
  assert.strictEqual(d[0], 1);
  assert.ok(Math.abs(d[1] - 0.2) < 1e-6);
  assert.strictEqual(K4Tx.RATE, 12000);
});

test('main.js: the SSTV dispatch has the K4 branch, and HALT stops it on the wire', () => {
  assert.ok(/const useK4NetworkTx = !useDaxTx && !useIcomNetworkTx && !useYaesuLanTx && K4JtcatTx\.sstvUsesK4Network\(/.test(main));
  assert.ok(/\} else if \(useK4NetworkTx\) \{\s*k4SstvTx\(k4Over, outDurSec\);/.test(main));
  const halt = main.slice(main.indexOf('function sstvHaltTxNow('), main.indexOf('function sstvHaltTxNow(') + 400);
  assert.ok(/k4SstvTxCancel\('HALT'\)/.test(halt));
  const prep = main.slice(main.indexOf('function k4SstvPrepare('), main.indexOf('function k4SstvTx('));
  assert.ok(/k4SstvOver\.prepare\(K4JtcatTx\.decimate48to12\(samples48\)/.test(prep));
  assert.ok(!/handleRemotePtt/.test(prep), 'preparing never touches PTT');
  const fn = main.slice(main.indexOf('function k4SstvTx('), main.indexOf('function sstvOutAudio('));
  assert.ok(/keyed: \(\) => _remoteTxState/.test(fn), 'the picture stops when PTT is released');
  assert.ok(/handleRemotePtt\(false\)/.test(fn));
  // #2132: the picture's audio is ready before the key; if it is not, nothing is keyed.
  const send = main.slice(main.indexOf('const sstvKeyAndSend = SstvSend.guard('));
  const at = send.search(/k4Over = k4SstvPrepare\(out\.samples\);\n\s*if \(!k4Over\.ok\) return;/);
  assert.ok(at > 0 && at < send.indexOf('handleRemotePtt(true'));
});

test('this test is in the list CI runs', () => {
  assert.ok(readSrc(path.join(root, 'scripts', 'run-tests.js')).includes("'test/k4-network-sstv-meter-test.js'"));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
