'use strict';
// #1241: the FT-710's ATU button with an ATAS-120A. AC P1 P2 P3 picks the tuner
// with P2: 0 the internal or external tuner, 2 the ATAS (FT-710 CAT reference
// 2306-C, AC). The radio's menu TUNER TYPE SELECT (03-01-04, Table 2: 0 INT,
// 1 INT (FAST), 2 EXT, 3 ATAS) says which one it uses; POTACAT reads it with
// EX030104; before each tune. POTACAT always sent AC003;, so an ATAS never tuned.
const test = require('node:test');
const assert = require('node:assert');
const { RIG_MODELS } = require('../lib/rig-models');
const { KenwoodCodec } = require('../lib/codecs/kenwood-codec');
const { RigController } = require('../lib/rig-controller');

function ft710() {
  const out = [];
  const logs = [];
  const c = new KenwoodCodec(RIG_MODELS['FT-710'], (d) => out.push(String(d)));
  c.on('log', (l) => logs.push(l));
  return { c, out, logs };
}

test('the tune asks the radio which tuner it uses, and sends nothing else yet', () => {
  const { c, out } = ft710();
  assert.strictEqual(c.getAtuStartSequence(), null, 'the codec runs the FT-710 tune itself');
  c.startTune();
  assert.deepStrictEqual(out, ['EX030104;']);
  c.onData('EX0301040;'); // finish it so no timer is left behind
});

test('ATAS selected: AC023; (P2 = 2, Tuning Start)', () => {
  const { c, out, logs } = ft710();
  c.startTune();
  c.onData('EX0301043;');
  assert.deepStrictEqual(out, ['EX030104;', 'AC023;']);
  assert.ok(logs.some((l) => /ATAS: AC023;/.test(l)), 'the session log says why');
});

test('INT, INT (FAST) and EXT: AC003; as before', () => {
  for (const v of ['0', '1', '2']) {
    const { c, out } = ft710();
    c.startTune();
    c.onData('EX030104' + v + ';');
    assert.deepStrictEqual(out, ['EX030104;', 'AC003;'], 'TUNER TYPE ' + v);
  }
});

test('one tune per press: a late or repeated answer sends nothing more', () => {
  const { c, out } = ft710();
  c.startTune();
  c.onData('EX0301043;');
  c.onData('EX0301043;');
  assert.deepStrictEqual(out, ['EX030104;', 'AC023;']);
});

test('an EX030104 answer with no tune waiting sends nothing', () => {
  const { c, out } = ft710();
  c.onData('EX0301043;');
  assert.deepStrictEqual(out, []);
});

test('no answer: falls back to AC003; (what POTACAT sent before), once', async () => {
  const { c, out } = ft710();
  c.startTune();
  c.onData('?;');
  await new Promise((r) => setTimeout(r, 1000));
  assert.deepStrictEqual(out, ['EX030104;', 'AC003;']);
  c.onData('EX0301043;');
  assert.deepStrictEqual(out, ['EX030104;', 'AC003;'], 'an answer after the fallback is ignored');
});

test('the ATU on/off toggle and stop are unchanged (P2 = 0)', () => {
  const { c, out } = ft710();
  assert.strictEqual(c.getAtuStopCmd(), 'AC000;');
  c.setAtuEnabled(true);
  c.setAtuEnabled(false);
  assert.deepStrictEqual(out, ['AC001;', 'AC000;']);
});

test('RigController reaches the codec: the button press is the same tune', () => {
  const writes = [];
  const transport = { write: (d) => writes.push(String(d)), on() {}, connected: true };
  const model = RIG_MODELS['FT-710'];
  const codec = new KenwoodCodec(model, (d) => transport.write(d));
  const rc = new RigController(model, transport, codec);
  Object.defineProperty(rc, 'connected', { get: () => true });
  rc.startTune();
  assert.deepStrictEqual(writes, ['EX030104;']);
  codec.onData('EX0301043;');
  assert.deepStrictEqual(writes, ['EX030104;', 'AC023;']);
});

test('other Yaesus keep their sequences', () => {
  const c = new KenwoodCodec(RIG_MODELS['FT-891'], () => {});
  assert.ok(Array.isArray(c.getAtuStartSequence()));
});
