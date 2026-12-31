#!/usr/bin/env node
'use strict';
// The radio's DC supply voltage beside power and SWR (#763).
// Each supported model's reply through its real codec, a radio without a
// published scale is asked nothing, and the question never moves or adds to
// what else the radio is sent, on receive, while transmitting or during CW.
// Run: node test/supply-voltage-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const T = require('./_tx-trace');
const SupplyVoltage = require('../lib/supply-voltage');
const { RIG_MODELS } = require('../lib/rig-models');
const { SmartSdrClient } = require('../lib/smartsdr');
const startSupplyVoltage = require('../main/supply-voltage');

let pass = 0, fail = 0;
function test(name, fn) {
  const say = console.log;
  try { fn(); pass++; say('  ok  ' + name); }
  catch (e) { fail++; say('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
  finally { console.log = say; T.stopClock(); }
}

const SUPPORTED = ['IC-7100', 'IC-7300', 'IC-7300 MK II', 'IC-7610', 'IC-9700'];
const VD = / 15 15 fd$/;
const bcd = (n) => { const s = String(n).padStart(4, '0'); return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2), 16)]; };
/** A rig with its real poll loop on a fake clock. */
function rig(family, name, opts) {
  const r = T.makeRig(family, name, opts);
  delete r.rig._startPolling; // makeRig switches the poll loop off
  r.volts = [];
  r.rig.on('supplyVoltage', (v) => r.volts.push(v));
  return r;
}
const reply = (r, raw, addr) => r.transport.reply([0xFE, 0xFE, 0xE0, addr === undefined ? r.codec.radioAddress : addr, 0x15, 0x15, ...bcd(raw), 0xFD]);
const asked = (r) => r.trace.lines.filter((l) => VD.test(l));

console.log('Supply voltage (#763)');

test('each Icom: the printed points of its own manual come out as volts, through the real codec', () => {
  for (const name of SUPPORTED) {
    const r = rig('civ', name);
    assert.strictEqual(r.codec.getSupplyVoltage(), true, name);
    assert.ok(VD.test(r.trace.lines[0]), name + ': ' + r.trace.lines[0]);
    const points = name === 'IC-7610' ? [[151, 10], [211, 16], [181, 13]] : [[13, 10], [241, 16], [127, 13]];
    for (const [raw, volts] of points) { reply(r, raw); assert.strictEqual(r.volts.pop(), volts, `${name} raw ${raw}`); }
  }
  const r = rig('civ', 'IC-7300');
  reply(r, 157);
  assert.strictEqual(SupplyVoltage.text(r.volts[0]), '13.8 V');
});

test('a meter at rest or past the end of the printed scale is no reading, not a voltage', () => {
  const r = rig('civ', 'IC-7300');
  for (const raw of [0, 12, 242, 255]) { reply(r, raw); assert.strictEqual(r.volts.pop(), null, 'raw ' + raw); }
  assert.strictEqual(SupplyVoltage.text(null), '');
});

test('only those models carry a scale, and every other model asks nothing', () => {
  assert.deepStrictEqual(Object.keys(RIG_MODELS).filter((m) => RIG_MODELS[m].civVdCal).sort(), SUPPORTED.slice().sort());
  T.startClock();
  for (const [name, m] of Object.entries(RIG_MODELS)) {
    const family = { civ: 'civ', kenwood: 'kenwood', rigctld: 'rigctld', 'yaesu-legacy': 'yaesu-legacy' }[m.protocol];
    if (!family || SUPPORTED.includes(name)) continue;
    const r = rig(family, name);
    r.transport.open();
    T.advance(12000);
    assert.ok(!r.trace.lines.some((l) => VD.test(l) || /RM8;|VD_METER/.test(l)), name);
    r.rig.disconnect();
  }
});

test('the wrong Radio Model: a radio at another model\'s address is not read with this scale', () => {
  const r = rig('civ', 'IC-7300');
  r.codec.setRadioAddress(0x98); // an IC-7610, whose scale differs
  assert.strictEqual(r.codec.getSupplyVoltage(), false);
  r.codec.setRadioAddress(0xA4); // an IC-705: no scale from its maker here
  assert.strictEqual(r.codec.getSupplyVoltage(), false);
  r.codec.setRadioAddress(0x60); // the operator's own address for the IC-7300
  assert.strictEqual(r.codec.getSupplyVoltage(), true);
  assert.strictEqual(r.trace.lines.length, 1);
});

test('a radio that refuses is asked three times, then never again', () => {
  const r = rig('civ', 'IC-7300');
  for (let i = 0; i < 3; i++) {
    assert.strictEqual(r.codec.getSupplyVoltage(), true);
    r.transport.reply([0xFE, 0xFE, 0xE0, 0x94, 0xFA, 0xFD]);
  }
  assert.strictEqual(r.codec.getSupplyVoltage(), false);
});

/** What the radio is sent in 60 s, with and without the voltage question. */
function minute(drive, withVolts) {
  T.startClock();
  const model = { ...RIG_MODELS['IC-7300'] };
  if (!withVolts) delete model.civVdCal;
  const r = rig('civ', null, { model });
  r.transport.open();
  drive(r.rig);
  T.advance(60000);
  r.rig.disconnect();
  T.stopClock();
  return r;
}
for (const [what, drive] of [['receive', () => {}], ['transmit', (g) => g.setTransmit(true)]]) {
  test(`${what}: every 4 to 6 s, and every other command stays the same at the same moment`, () => {
    const on = minute(drive, true), off = minute(drive, false);
    const at = asked(on).map((l) => parseInt(l.slice(1), 10));
    assert.ok(at.length >= 11 && at.length <= 12, 'asked ' + at.length + ' times a minute');
    for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 4000 && at[i] - at[i - 1] <= 6000);
    assert.strictEqual(asked(off).length, 0);
    assert.deepStrictEqual(on.trace.lines.filter((l) => !VD.test(l)), off.trace.lines);
    // Never on the poll that asks SWR and ALC, nor with the settings burst.
    assert.strictEqual(off.trace.lines.some((l) => / 15 1[13] fd$/.test(l)), what === 'transmit', 'the transmit meters are read then');
    const busy = new Set(off.trace.lines.filter((l) => / 15 1[23] fd$| 14 0a fd$/.test(l)).map((l) => parseInt(l.slice(1), 10)));
    assert.ok(!at.some((t) => busy.has(t)));
  });
}

test('nothing is asked while POTACAT keys CW', () => {
  const text = minute((g) => { g.noteTransmitting(55000); }, true);
  assert.deepStrictEqual(asked(text).map((l) => parseInt(l.slice(1), 10)).filter((t) => t < 55000), []);
  const paddle = minute((g) => { g._cwPttActive = true; }, true);
  assert.strictEqual(asked(paddle).length, 0);
});

test('FlexRadio: the +13.8A meter by name, only when it declares volts', () => {
  const list = (unit) => `R5|0|3.src=RAD#3.num=0#3.nam=+13.8A#3.low=10.5#3.hi=15.0#3.desc=Main radio input voltage before fuse#3.unit=${unit}#3.fps=0#`
    + '4.src=RAD#4.num=0#4.nam=+13.8B#4.low=10.5#4.hi=15.0#4.unit=Volts#4.fps=0#';
  const packet = (id, raw) => {
    const b = Buffer.alloc(32);
    b[0] = 0x38; b.writeUInt32BE(0x700, 4); b.writeUInt16BE(0x8002, 14); b.writeUInt16BE(id, 28); b.writeInt16BE(raw, 30);
    return b;
  };
  const run = (unit, id, raw) => {
    const c = new SmartSdrClient();
    c._meterIds = {};
    const got = [];
    c.on('supply-voltage', (v) => got.push(v));
    const say = console.log; console.log = () => {};
    try { c._parseStatusMessage(list(unit)); } finally { console.log = say; }
    c._parseMeterPacket(packet(id, raw));
    return got;
  };
  assert.deepStrictEqual(run('Volts', 3, 13.75 * 256), [13.75]);
  assert.deepStrictEqual(run('Volts', 4, 13.75 * 256), [], 'after the fuse: not shown');
  assert.deepStrictEqual(run('Amps', 3, 13.75 * 256), []);
  assert.deepStrictEqual(run('Volts', 3, 13.75 * 1024), [null], 'firmware before 1.11 counted in 1/1024: no reading, not 55 V');
});

test('the main process: rounded, shown at once, slowed down, emptied when readings stop', () => {
  T.startClock();
  const sent = []; let remote = false, flex = true, pushes = 0;
  const win = { isDestroyed: () => false, webContents: { send: (ch, v) => sent.push([ch, v]) } };
  const s = startSupplyVoltage({ getWin: () => win, isRemoteMode: () => remote, isFlexRig: () => flex, pushStatus: () => { pushes++; } });
  assert.deepStrictEqual(s.statusField(), {}, 'no reading: the field is absent');
  s.clear();
  assert.strictEqual(sent.length, 0, 'nothing to say about nothing');
  s.fromRadio(13.76);
  assert.deepStrictEqual(sent, [['cat-supply-voltage', 13.8]]);
  assert.deepStrictEqual(s.statusField(), { supplyVolts: 13.8 });
  for (let i = 0; i < 200; i++) { s.fromFlex(12.9 + (i % 2) / 10); T.advance(20); } // 4 s of a Flex's meter
  assert.ok(sent.length <= 2 && pushes <= 2, `${sent.length} sent, ${pushes} pushed`);
  T.advance(60000);
  assert.deepStrictEqual(sent.pop(), ['cat-supply-voltage', null], 'a radio gone quiet');
  assert.deepStrictEqual(s.statusField(), {});
  flex = false; s.fromFlex(13.8);
  assert.deepStrictEqual(s.statusField(), {}, 'a Flex beside another active radio');
  remote = true; s.fromRadio(13.8);
  assert.deepStrictEqual(s.statusField(), {}, 'a local radio while driving a shack');
  s.fromShack({ supplyVolts: 12.6 });
  assert.deepStrictEqual(s.statusField(), { supplyVolts: 12.6 });
  s.fromShack({ freq: 14074000 });
  assert.deepStrictEqual(s.statusField(), {}, 'an older shack, or one whose radio has no reading');
});

test('the display: "13.8 V", and no row at all without a reading', () => {
  const cls = new Set(['hidden']);
  const row = { classList: { contains: (c) => cls.has(c), toggle: (c, on) => { if (on) cls.add(c); else cls.delete(c); } } };
  const out = { textContent: '' };
  assert.strictEqual(SupplyVoltage.draw(row, out, undefined), false);
  assert.ok(cls.has('hidden'));
  assert.strictEqual(SupplyVoltage.draw(row, out, 13.8), true, 'the row appeared');
  assert.strictEqual(out.textContent, '13.8 V');
  assert.ok(!cls.has('hidden'));
  assert.strictEqual(SupplyVoltage.draw(row, out, 13.7), false);
  assert.strictEqual(SupplyVoltage.draw(row, out, null), true, 'the row went');
  assert.ok(cls.has('hidden') && out.textContent === '');
  for (const f of ['index.html', 'remote.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', f), 'utf8');
    assert.ok(/class="(?:meter-row|em-group) hidden"[^>]*id="echo-supply-group"|id="supply-row" class="meter-row hidden"/.test(html), f + ' starts without the row');
  }
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
