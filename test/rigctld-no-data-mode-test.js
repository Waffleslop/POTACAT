'use strict';
// GitHub #1195: some Hamlib backends have no data mode at all. The bundled
// rigctld's IC-746PRO (model 3046) lists only AM CW USB LSB RTTY FM CWR RTTYR,
// so JTCAT's `M PKTUSB 3000` came back RPRT -1 and the radio stayed in CW.
// When dump_caps' Mode list has no PKT form, the codec sends the voice
// sideband instead. Before the dump arrives (or when it never does), nothing
// changes: PKTUSB goes out as before.
const assert = require('assert');
const { RigctldCodec } = require('../lib/codecs/rigctld-codec');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

function make(modeListLine) {
  const writes = [];
  const logs = [];
  const codec = new RigctldCodec({ brand: 'Icom', model: 'IC-746PRO', caps: { filter: true } }, (s) => writes.push(s));
  codec.on('log', (m) => logs.push(m));
  if (modeListLine) {
    codec.probeCaps();
    // A trimmed slice of a real dump: the top-level list, then per-range lists.
    codec.onData('Caps dump for model: 3046\nModel name:\tIC-746PRO\n');
    codec.onData(modeListLine + '\n');
    codec.onData('\t\tMode list:  CW USB LSB RTTY FM PKTUSB\n'); // a range list: must be ignored
    codec.onData('RPRT 0\n');
  }
  writes.length = 0;
  return { codec, writes, logs };
}

const NO_PKT = 'Mode list: AM CW USB LSB RTTY FM CWR RTTYR';
const WITH_PKT = 'Mode list: AM CW USB LSB RTTY FM CWR RTTYR PKTLSB PKTUSB FM-D FMN AMN C4FM';

console.log('rigctld: a Hamlib backend with no data mode gets the voice sideband (#1195)');

test('IC-746PRO list: FT8 sends M USB, not M PKTUSB', () => {
  const { codec, writes, logs } = make(NO_PKT);
  const tok = codec.setMode('FT8', 14074000);
  assert.strictEqual(tok, 'USB');
  const m = writes.find((w) => w.startsWith('M '));
  assert.ok(m && /^M USB /.test(m), `wrote ${JSON.stringify(writes)}`);
  assert.ok(!writes.some((w) => /PKTUSB/.test(w)), 'no PKTUSB on the wire');
  assert.strictEqual(logs.filter((l) => /no data mode/i.test(l)).length, 1, `logs: ${JSON.stringify(logs)}`);
});

test('the fallback is logged once, not on every tune', () => {
  const { codec, logs } = make(NO_PKT);
  codec.setMode('FT8', 14074000);
  codec.setMode('FT4', 14080000);
  codec.setMode('FT8', 7074000);
  assert.strictEqual(logs.filter((l) => /no data mode/i.test(l)).length, 1);
});

test('DIGL on that list sends LSB', () => {
  const { codec, writes } = make(NO_PKT);
  assert.strictEqual(codec.setMode('DIGL', 7074000), 'LSB');
  assert.ok(writes.some((w) => /^M LSB /.test(w)));
});

test('voice and CW modes on that list are unchanged', () => {
  const { codec } = make(NO_PKT);
  assert.strictEqual(codec.setMode('USB', 14250000), 'USB');
  assert.strictEqual(codec.setMode('CW', 14030000), 'CW');
});

test('a rig whose list has PKTUSB still gets M PKTUSB 3000', () => {
  const { codec, writes } = make(WITH_PKT);
  assert.strictEqual(codec.setMode('FT8', 14074000), 'PKTUSB');
  assert.ok(writes.includes('M PKTUSB 3000\n'), `wrote ${JSON.stringify(writes)}`);
});

test('no dump read yet: PKTUSB as before', () => {
  const { codec, writes } = make(null);
  assert.strictEqual(codec.setMode('FT8', 14074000), 'PKTUSB');
  assert.ok(writes.includes('M PKTUSB 3000\n'), `wrote ${JSON.stringify(writes)}`);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
