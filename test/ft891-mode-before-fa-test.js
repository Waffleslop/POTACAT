#!/usr/bin/env node
'use strict';
// GitHub #1138: an FT-891 picked in Settings stayed in LSB when FT8 was
// chosen, and the radio answered "?;". The Kenwood-protocol client in
// lib/cat.js knew a Yaesu only once the radio had answered FA; with nine
// digits, so a tune made before that answer sent MD2; then DA1;. The FT-891
// takes neither: its MD is MD P1 P2 with P1 0 = MAIN RX and P2 C = DATA
// (FT-891 CAT reference 1909-C, PDF p.12), and its DA is DIMMER (PDF p.7).
// The picked model now makes the client a Yaesu from connect. A Kenwood,
// Elecraft or QRP Labs model, or none, keeps the FA-digit detection.
// The direct serial codec (RigController + KenwoodCodec) is checked too: it
// takes its brand from the model and must keep sending MD0C; first.
// Run: node test/ft891-mode-before-fa-test.js
const assert = require('assert');
const path = require('path');
const { EventEmitter } = require('events');
const { readSrc } = require('./_src');
const { RIG_MODELS, getTuneQuirks } = require('../lib/rig-models');
const { CatClient } = require('../lib/cat');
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
const modeCmds = (w) => w.filter((x) => /^(MD|DA|DT)/.test(x));

// The CatClient as main.js's tcp branch sets it up, straight after connect:
// no FA answer yet, the radio in LSB on 40 m.
function client(modelName) {
  const c = new CatClient();
  const writes = [];
  c._write = (d) => writes.push(String(d));
  const model = modelName ? RIG_MODELS[modelName] : null;
  assert.ok(!modelName || model, 'model ' + modelName + ' exists');
  c.setPowerModel(model);
  c.setRigBrandModel(model);
  if (model && model.digiMd != null) c._digiMd = model.digiMd;
  const m = model && model.commands && model.commands.setDa && String(model.commands.setDa).match(/^([A-Za-z]+)\{val\}/);
  if (m) c._dataCmd = m[1].toUpperCase();
  c._target = { type: 'tcp', host: '192.0.2.10', port: 4532 };
  c.connected = true;
  c._lastParsedMode = 'LSB';
  return { c, writes };
}
async function firstTune(modelName, hz, mode) {
  const { c, writes } = client(modelName);
  assert.strictEqual(c._faDigitsDetected, false, 'no FA answer yet');
  c.tune(hz, mode);
  await wait(1100);
  c._stopPolling();
  for (const t of c._pendingTuneTimers) clearTimeout(t);
  return { c, writes };
}

console.log('\n=== #1138: FT-891 FT8 mode before the first FA answer ===');

test('FT-891 is a Kenwood-protocol Yaesu row', () => {
  assert.strictEqual(RIG_MODELS['FT-891'].brand, 'Yaesu');
  assert.strictEqual(RIG_MODELS['FT-891'].protocol, 'kenwood');
});

test('CatClient, FT-891 picked: the first FT8 tune sends MD0C;, never MD2; or DA1;', async () => {
  const { writes } = await firstTune('FT-891', 7074000, 'FT8');
  assert.deepStrictEqual(modeCmds(writes), ['MD0C;', 'MD0C;']);
  assert.ok(!writes.some((x) => /^DA/.test(x)), 'no DA (DIMMER on the FT-891)');
  assert.ok(writes.includes('FA007074000;'), 'nine-digit FA (PDF p.10): ' + JSON.stringify(writes));
  assert.strictEqual(writes[0], 'FA;', 'the FA probe still goes first');
});

test('CatClient, FT-891 picked: DIGL is MD08; before any FA answer', async () => {
  const { c, writes } = await firstTune('FT-891', 7074000, 'DIGL');
  assert.deepStrictEqual(modeCmds(writes), ['MD08;', 'MD08;']);
  assert.strictEqual(c._isYaesu(), true);
});

test('CatClient, FT-891 picked: polls MD0; from the first round', () => {
  const { c } = client('FT-891');
  assert.strictEqual(c._isYaesu(), true);
  assert.strictEqual(c._faDigits, 9);
});

test('CatClient, FT-2000 picked: Yaesu with its eight-digit FA', async () => {
  const { writes } = await firstTune('FT-2000', 14074000, 'FT8');
  assert.deepStrictEqual(modeCmds(writes), ['MD0C;', 'MD0C;']);
  assert.ok(writes.includes('FA14074000;'), JSON.stringify(writes));
});

test('CatClient, TS-590S/SG picked: still MD2; DA1; and 11-digit FA', async () => {
  const { c, writes } = await firstTune('TS-590S/SG', 7074000, 'FT8');
  assert.strictEqual(c._isYaesu(), false);
  assert.deepStrictEqual(modeCmds(writes), ['MD2;', 'DA1;', 'MD2;', 'DA1;']);
  assert.ok(writes.includes('FA00007074000;'));
});

test('CatClient, K3/K3S picked: still MD2; DT1;', async () => {
  const { c, writes } = await firstTune('K3/K3S', 7074000, 'FT8');
  assert.strictEqual(c._isYaesu(), false);
  assert.deepStrictEqual(modeCmds(writes), ['MD2;', 'DT1;', 'MD2;', 'DT1;']);
});

test('CatClient, QMX picked: still its MD6;', async () => {
  const { c, writes } = await firstTune('QMX', 7074000, 'FT8');
  assert.strictEqual(c._isYaesu(), false);
  assert.deepStrictEqual(modeCmds(writes).filter((x) => x.startsWith('MD')), ['MD6;', 'MD6;']);
});

test('CatClient, the legacy-protocol FT-817/818 is not made a Kenwood-protocol Yaesu', () => {
  const { c } = client('FT-817/818');
  assert.strictEqual(c._modelYaesu, false);
  assert.strictEqual(c._faDigits, 11);
});

test('CatClient, no model: the FA-digit fallback is unchanged', async () => {
  const { c, writes } = client(null);
  assert.strictEqual(c._isYaesu(), false);
  c._onData(Buffer.from('FA007074000;'));
  assert.strictEqual(c._isYaesu(), true, 'a nine-digit FA answer still makes it a Yaesu');
  c.tune(7074000, 'FT8');
  await wait(700);
  c._stopPolling();
  assert.deepStrictEqual(modeCmds(writes), ['MD0C;', 'MD0C;']);
});

test('CatClient, a reconnect to a new target keeps the model\'s FA width', () => {
  const { c } = client('FT-891');
  c.connected = false;
  c._target = null;
  c._connectTcp = () => {};
  c.connect({ type: 'tcp', host: '192.0.2.11', port: 4532 });
  assert.strictEqual(c._faDigits, 9);
  assert.strictEqual(c._isYaesu(), true);
  c.disconnect();
});

// The direct serial link as main.js builds it.
async function serialFirstTune(modelName, hz, mode) {
  const model = Object.assign({}, RIG_MODELS[modelName]);
  model.tune = getTuneQuirks(model);
  const writes = [];
  const t = new EventEmitter();
  t.connect = () => {}; t.disconnect = () => {}; t.write = (d) => writes.push(String(d));
  const codec = new KenwoodCodec(model, (d) => t.write(d));
  const rc = new RigController(model, t, codec);
  rc.connected = true;
  rc.tune(hz, mode);
  await wait(600);
  rc.connected = false;
  if (rc._stopPolling) rc._stopPolling();
  return writes;
}

test('serial codec, FT-891 picked: the first FT8 tune sends MD0C; (already right; guarded)', async () => {
  const w = await serialFirstTune('FT-891', 7074000, 'FT8');
  assert.deepStrictEqual(modeCmds(w), ['MD0C;', 'MD0C;']);
  assert.ok(w.includes('FA007074000;'));
});

test('serial codec, TS-590S/SG picked: still MD2; DA1;', async () => {
  const w = await serialFirstTune('TS-590S/SG', 7074000, 'FT8');
  assert.deepStrictEqual(modeCmds(w).slice(0, 2), ['MD2;', 'DA1;']);
});

test('main.js gives the tcp CatClient the picked model before it connects', () => {
  const main = readSrc(path.join(__dirname, '..', 'main.js'));
  const i = main.indexOf('cat.setRigBrandModel(rigModel)');
  assert.ok(i > 0, 'setRigBrandModel is called');
  const block = main.slice(main.lastIndexOf('cat = new CatClient();', i), i);
  assert.ok(block.includes('cat = new CatClient();'), 'inside the CatClient branch');
  const connect = main.indexOf('cat.connect(target);', i);
  assert.ok(connect > i, 'before cat.connect(target)');
});

Promise.all(pending).then(() => {
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
