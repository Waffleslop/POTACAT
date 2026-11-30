#!/usr/bin/env node
'use strict';
// GitHub #1166 (found on #1138's 1.14.9 log): a serial FT-891 answered
// "? (command error)" about 300 ms after every non-CW tune and four times at
// startup. The tune one was XT0; (clear the TX clarifier), the startup ones
// the VS; VFO probe. The FT-891 CAT reference (1909-C, command list on
// printed pp. 2-3) has neither XT nor VS; it has SV (swap) and RC/RD/RU
// (the clarifier). The FT-891 row now says so: caps.xit false (CW XIT
// shifts the VFO, the fallback main.js already takes), and no VFO-select
// commands, so the VS; probe is never sent and the A | B selector hides
// (A/B swap stays), as the FT-991A row does.
// Run: node test/ft891-no-xt-vs-test.js
const assert = require('assert');
const path = require('path');
const { EventEmitter } = require('events');
const { readSrc } = require('./_src');
const { RIG_MODELS, getTuneQuirks } = require('../lib/rig-models');
const { KenwoodCodec } = require('../lib/codecs/kenwood-codec');
const { RigController } = require('../lib/rig-controller');

let pass = 0, fail = 0;
const pending = [];
function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      pending.push(r.then(() => { pass++; console.log('  ok  ' + name); },
        (e) => { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }));
      return;
    }
    pass++; console.log('  ok  ' + name);
  } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// The FT-891 CAT reference 1909-C command list (printed pp. 2-3), as two-letter
// commands. Anything POTACAT writes to an FT-891 must be one of these.
const FT891_COMMANDS = new Set(('AB AC AG AI AM BA BC BD BI BP BS BU BY CF CH CN CO CS CT ' +
  'DA DN ED EK EU EX FA FB FS FT GT ID IF IS KM KP KR KS KY LK LM MA MC MD MG ML MR MS MT ' +
  'MW MX NA NB NL NR OI OS PA PB PC PL PR PS QI QR QS RA RC RD RG RI RL RM RS RU SC SD ' +
  'SH SM SQ ST SV TS TX UL UP VD VG VM VX ZI').split(' '));

function rig(modelName) {
  const model = Object.assign({}, RIG_MODELS[modelName]);
  model.tune = getTuneQuirks(model);
  const writes = [];
  const t = new EventEmitter();
  t.connect = () => {}; t.disconnect = () => {}; t.write = (d) => writes.push(String(d));
  const codec = new KenwoodCodec(model, (d) => t.write(d));
  const rc = new RigController(model, t, codec);
  rc.connected = true;
  return { rc, codec, writes };
}

console.log('\n=== #1166: FT-891, no XT and no VS ===');

test('the FT-891 manual list has no XT or VS, and has SV (the list this test checks against)', () => {
  assert.ok(!FT891_COMMANDS.has('XT'));
  assert.ok(!FT891_COMMANDS.has('VS'));
  assert.ok(FT891_COMMANDS.has('SV'));
});

test('FT-891: no native XIT, so main.js never sends XT0; on a tune', () => {
  const { rc } = rig('FT-891');
  assert.strictEqual(RIG_MODELS['FT-891'].caps.xit, false);
  assert.strictEqual(rc.hasNativeXit, false);
});

test('a Yaesu with XT keeps native XIT (FT-710)', () => {
  const { rc } = rig('FT-710');
  assert.strictEqual(rc.hasNativeXit, true);
});

test('FT-891: no VFO-select commands, and the A | B selector hides', () => {
  const m = RIG_MODELS['FT-891'];
  assert.strictEqual(m.commands.setVfoA, null);
  assert.strictEqual(m.commands.setVfoB, null);
  assert.strictEqual(m.caps.vfoSelect, false);
  assert.strictEqual(m.caps.vfo, true, 'A/B swap (SV) stays');
});

test('FT-891: the VFO/split poll never writes VS;', () => {
  const { codec, writes } = rig('FT-891');
  assert.strictEqual(codec._vsReadable(), false);
  for (let i = 0; i < 10; i++) codec.getVfoSplit();
  assert.ok(!writes.some((w) => /^VS/.test(w)), JSON.stringify(writes));
});

test('FT-891: selecting VFO B writes nothing the radio lacks', () => {
  const { codec, writes } = rig('FT-891');
  codec.setVfo('B');
  codec.setVfo('A');
  assert.deepStrictEqual(writes, [], JSON.stringify(writes));
});

test('FT-891: a USB tune and the poll write only commands in the FT-891 list', async () => {
  const { rc, writes } = rig('FT-891');
  rc.tune(7200000, 'USB');
  if (rc._startPolling) rc._startPolling();
  await wait(2500);
  rc.connected = false;
  if (rc._stopPolling) rc._stopPolling();
  assert.ok(writes.length > 3, 'something was written: ' + JSON.stringify(writes));
  const bad = writes.filter((w) => !FT891_COMMANDS.has(w.slice(0, 2)));
  assert.deepStrictEqual(bad, [], 'not FT-891 commands: ' + JSON.stringify(bad));
});

test('main.js sends native XIT only when the rig has it (hasNativeXit)', () => {
  const main = readSrc(path.join(__dirname, '..', 'main.js'));
  assert.ok(main.includes('if (useNativeXit && cat.hasNativeXit)'));
  assert.ok(main.includes('if (shouldDisableNativeXit && cat.hasNativeXit)'));
});

Promise.all(pending).then(() => {
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
