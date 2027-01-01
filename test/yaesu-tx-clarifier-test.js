#!/usr/bin/env node
'use strict';
// GitHub #1404: CW XIT on a serial FT-891 moved receive as well as transmit.
// The fake radio below works out its receive and transmit frequencies the way
// the FT-891 Operating Manual describes the clarifier (1611A, printed p. 33),
// and takes only commands from the CAT reference 1909-C.
// Run: node test/yaesu-tx-clarifier-test.js
const assert = require('assert');
const path = require('path');
const { EventEmitter } = require('events');
const { readSrc } = require('./_src');
const C = require('../lib/yaesu-tx-clarifier');
const { RIG_MODELS, getTuneQuirks } = require('../lib/rig-models');
const { KenwoodCodec } = require('../lib/codecs/kenwood-codec');
const { RigController } = require('../lib/rig-controller');

let pass = 0, fail = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const SPOT = 14043000;

function radio({ menu = '0', offset = 0, on = false, silent = [], menuStuck = false, clearsOnTune = false } = {}) {
  const r = {
    vfo: SPOT, menu, offset, on, silent, sent: [], worstRx: 0,
    get rx() { return r.vfo + (r.on && r.menu !== '1' ? r.offset : 0); },
    get tx() { return r.vfo + (r.on && r.menu !== '0' ? r.offset : 0); },
    take(cmd) {
      r.sent.push(cmd);
      const c = cmd.replace(/;$/, '');
      let m;
      if (silent.includes(c)) return null;
      if (c === 'EX0518') return 'EX0518' + r.menu + ';';
      if (c === 'IF') return `IF001${String(r.vfo).padStart(9, '0')}${r.offset < 0 ? '-' : '+'}${String(Math.abs(r.offset)).padStart(4, '0')}${r.on ? 1 : 0}0300000;`;
      if ((m = /^EX0518([012])$/.exec(c))) { if (!menuStuck) r.menu = m[1]; }
      else if (c === 'CF010') r.on = true;
      else if (c === 'CF000') r.on = false;
      else if (c === 'RC') r.offset = 0;
      else if ((m = /^R([UD])(\d{4})$/.exec(c))) r.offset += (m[1] === 'U' ? 1 : -1) * Number(m[2]);
      else if ((m = /^FA(\d{9})$/.exec(c))) { r.vfo = Number(m[1]); if (clearsOnTune) { r.offset = 0; r.on = false; } }
      if (r.watch) r.worstRx = Math.max(r.worstRx, Math.abs(r.rx - r.vfo));
      return null;
    },
  };
  return r;
}
function rig(opts, disk = { held: null }) {
  const r = radio(opts);
  const logs = [], notices = [];
  const make = () => C.createTxClarifier('FT-891', {
    query: async (cmd) => r.take(cmd), send: (cmd) => { r.take(cmd); },
    remember: (h) => { disk.held = h; }, recall: () => disk.held,
    log: (l) => logs.push(l), notice: (n) => notices.push(n),
  });
  return { r, clar: make(), make, logs, notices, disk };
}
const state = (r) => ({ menu: r.menu, offset: r.offset, on: r.on });

test('the exact bytes from a factory radio, +200 Hz', async () => {
  const { r, clar } = rig();
  assert.deepStrictEqual(await clar.set(200), { action: 'set' });
  assert.deepStrictEqual(r.sent, ['EX0518;', 'IF;', 'CF000;', 'EX05181;', 'EX0518;', 'RC;', 'RU0200;', 'CF010;', 'IF;']);
});
test('transmit moves, receive does not (and never does on the way)', async () => {
  for (const hz of [200, -150, 999]) {
    const { r, clar } = rig();
    r.watch = true;
    await clar.set(hz);
    assert.strictEqual(r.rx, SPOT);
    assert.strictEqual(r.tx, SPOT + hz);
    clar.set(0);
    assert.strictEqual(r.worstRx, 0);
    assert.strictEqual(r.tx, SPOT);
  }
});
test('everything goes back: the operator\'s menu, offset and on/off', async () => {
  for (const was of [{ menu: '0', offset: 0, on: false }, { menu: '2', offset: -340, on: true }, { menu: '1', offset: 75, on: false }, { menu: '0', offset: 120, on: true }]) {
    const { r, clar, disk } = rig(was);
    await clar.set(200);
    assert.ok(disk.held);
    clar.restore('quit');
    assert.deepStrictEqual(state(r), was);
    assert.strictEqual(disk.held, null);
    await clar.set(300);
    assert.deepStrictEqual(state(r), was, 'nothing is set after the end');
  }
});
test('a second tune with the offset still on writes nothing', async () => {
  const { r, clar } = rig();
  await clar.set(200);
  r.sent.length = 0;
  assert.deepStrictEqual(await clar.set(200), { action: 'already' });
  assert.deepStrictEqual(r.sent, ['EX0518;', 'IF;']);
});
test('if a frequency change clears the clarifier, the next tune sets it again and still restores the operator\'s values', async () => {
  const { r, clar } = rig({ menu: '2', offset: 50, on: true, clearsOnTune: true });
  await clar.set(200);
  r.take('FA014050000;');
  await clar.set(200);
  assert.strictEqual(r.tx, 14050200);
  assert.strictEqual(r.rx, 14050000);
  clar.set(0);
  assert.deepStrictEqual(state(r), { menu: '2', offset: 50, on: true });
});
test('the operator moved 05-18 to RX meanwhile: back to TX before the clarifier is used', async () => {
  const { r, clar } = rig();
  await clar.set(200);
  r.menu = '0';
  await clar.set(250);
  assert.strictEqual(r.rx, SPOT);
  assert.strictEqual(r.tx, SPOT + 250);
});
test('a radio that does not answer is not written to, and the operator is told once', async () => {
  for (const silent of [['EX0518'], ['IF']]) {
    const { r, clar, notices, logs } = rig({ silent });
    assert.deepStrictEqual(await clar.set(200), { action: 'failed' });
    await clar.set(200);
    assert.ok(r.sent.every((c) => c === 'EX0518;' || c === 'IF;'), r.sent.join(' '));
    assert.strictEqual(notices.length, 1);
    assert.ok(/\+200 Hz not applied/.test(logs[0]), logs[0]);
    assert.strictEqual(clar.engaged, false);
  }
});
test('05-18 will not change to TX: the clarifier stays off and receive stays put', async () => {
  const { r, clar } = rig({ menuStuck: true });
  r.watch = true;
  assert.deepStrictEqual(await clar.set(200), { action: 'failed' });
  assert.strictEqual(r.on, false);
  assert.strictEqual(r.worstRx, 0);
  assert.ok(!r.sent.includes('CF010;'));
});
test('off or closed while the radio is still answering: nothing is left on', async () => {
  for (const end of [(c) => c.set(0), (c) => c.restore('quit')]) {
    for (let ticks = 0; ticks < 8; ticks++) {
      const { r, clar } = rig({ menu: '2', offset: 40, on: false });
      const p = clar.set(200);
      for (let i = 0; i < ticks; i++) await null;
      end(clar);
      await p;
      assert.deepStrictEqual(state(r), { menu: '2', offset: 40, on: false }, `after ${ticks} ticks`);
    }
  }
});
test('two changes in a row: the last one wins', async () => {
  const { r, clar } = rig();
  await Promise.all([clar.set(100), clar.set(-300)]);
  assert.strictEqual(r.tx, SPOT - 300);
  clar.set(0);
  assert.deepStrictEqual(state(r), { menu: '0', offset: 0, on: false });
});
test('the radio leaves CW: off after two readings, not one stale one', async () => {
  const { r, clar } = rig();
  await clar.set(200);
  clar.noteMode('USB'); clar.noteMode('CW'); clar.noteMode('USB');
  assert.strictEqual(r.on, true);
  clar.noteMode('USB');
  assert.deepStrictEqual(state(r), { menu: '0', offset: 0, on: false });
  await clar.set(200);
  for (let i = 0; i < 5; i++) clar.noteMode('CW-R');
  assert.strictEqual(r.on, true);
});
test('after a crash the next connect puts it back; a radio changed since is left alone', async () => {
  const a = rig({ menu: '2', offset: 60, on: false });
  await a.clar.set(200);
  await a.make().recover();
  assert.deepStrictEqual(state(a.r), { menu: '2', offset: 60, on: false });
  assert.strictEqual(a.disk.held, null);

  const b = rig();
  await b.clar.set(200);
  b.r.offset = 10; // the operator used the clarifier since
  b.r.sent.length = 0;
  await b.make().recover();
  assert.deepStrictEqual(b.r.sent, ['EX0518;', 'IF;']);

  const c = rig({}, { held: { menu: '7', offset: 'x' } });
  await c.clar.recover();
  assert.deepStrictEqual(c.r.sent, []);
  assert.strictEqual(c.disk.held, null);
});

function controller(name, r) {
  const model = Object.assign({}, RIG_MODELS[name]);
  model.tune = getTuneQuirks(model);
  const writes = [];
  const t = new EventEmitter();
  t.connect = () => {}; t.disconnect = () => {};
  let codec;
  t.write = (data) => {
    const cmd = String(data);
    writes.push(cmd);
    const reply = r && r.take(cmd);
    if (reply) setImmediate(() => codec.onData(reply));
  };
  codec = new KenwoodCodec(model, (data) => t.write(data));
  const rc = new RigController(model, t, codec);
  rc.connected = true;
  return { rc, writes };
}
test('through the real tune path: VFO on the spot, transmit 200 up, no XT', async () => {
  const r = radio();
  const { rc, writes } = controller('FT-891', r);
  assert.strictEqual(rc.hasNativeXit, false, 'no clarifier attached (a Hamlib link): as before');
  rc.txClarifier = C.createTxClarifier('FT-891', { query: (c) => rc.queryRaw(c).catch(() => null), send: (c) => rc.sendRaw(c) });
  assert.strictEqual(rc.hasNativeXit, true);
  rc.tune(14055000, 'CW', { xit: 200 });
  await wait(900);
  assert.strictEqual(r.rx, 14055000);
  assert.strictEqual(r.tx, 14055200);
  rc.tune(14250000, 'USB', { xit: 0 });
  await wait(700);
  assert.deepStrictEqual(state(r), { menu: '0', offset: 0, on: false });
  rc._stopPolling(); rc.connected = false;
  assert.ok(!writes.some((w) => /^XT/.test(w)), writes.join(' '));
});
test('other Yaesus still send XT1; RC; RU', () => {
  const { rc, writes } = controller('FT-710');
  rc.setXit(200);
  assert.deepStrictEqual(writes, ['XT1;', 'RC;', 'RU0200;']);
});
test('only a serial FT-891', () => {
  assert.ok(C.specFor('FT-891'));
  for (const m of Object.keys(RIG_MODELS)) if (m !== 'FT-891') assert.strictEqual(C.specFor(m), null, m);
  assert.strictEqual(C.appliesToLink('serial'), true);
  for (const t of ['rigctld', 'rigctldnet', 'flrig', 'icom', 'tcp', undefined]) assert.strictEqual(C.appliesToLink(t), false);
});
test('main.js attaches it and gives it back on every path that gives the audio menus back', () => {
  const main = readSrc(path.join(__dirname, '..', 'main.js'));
  assert.ok(main.includes('yaesuTxClarifierAttach(cat, transport, target)'));
  const audio = main.match(/^ +restoreYaesuTxAudioInput\(/gm).length;
  const clar = main.match(/^ +restoreYaesuTxClarifier\(/gm).length;
  assert.strictEqual(clar, audio);
  assert.ok(main.includes('if (!settings.cwXit && cat.txClarifier && cat.txClarifier.engaged) nativeXit = 0;'));
});

(async () => {
  console.log('CW XIT on the FT-891 (#1404)');
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
