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
const { RemoteServer } = require('../lib/remote-server');
const { RemoteClient } = require('../lib/remote-client');
const { RemoteRigState } = require('../lib/remote-rig');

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
const NAK = [0xFE, 0xFE, 0xE0, 0x94, 0xFA, 0xFD];
/**
 * The radio answers every command, in order, 3 ms apart. `vd` answers the
 * voltage question: a raw value, 'refuse', or 'silent'.
 */
function answering(r, { vd = 157, tx = false } = {}) {
  const write = r.transport.write.bind(r.transport);
  let freeAt = 0;
  r.transport.write = (buf) => {
    const ok = write(buf);
    const [cmd, sub] = [buf[4], buf[5]];
    let body;
    if (cmd === 0x15 && sub === 0x15) body = vd === 'refuse' ? [0xFA] : vd === 'silent' ? null : [0x15, 0x15, ...bcd(vd)];
    else if (cmd === 0x03) body = [0x03, 0x00, 0x40, 0x07, 0x14, 0x00];
    else if (cmd === 0x04) body = [0x04, 0x01, 0x01];
    else if (cmd === 0x1C && buf.length === 7) body = [0x1C, sub, tx && sub === 0 ? 1 : 0];
    else if ((cmd === 0x15 || cmd === 0x14) && buf.length === 7) body = [cmd, sub, ...bcd(50)];
    else if (buf.length === 7) body = [cmd, sub, 0];
    else body = [0xFB];
    if (!body) return ok;
    freeAt = Math.max(freeAt, Date.now()) + 3;
    setTimeout(() => r.transport.reply([0xFE, 0xFE, 0xE0, buf[2], ...body, 0xFD]), freeAt - Date.now());
    return ok;
  };
}
const asked = (r) => r.trace.lines.filter((l) => VD.test(l));

console.log('Supply voltage (#763)');

test('each Icom: the printed points of its own manual come out as volts, through the real codec', () => {
  for (const name of SUPPORTED) {
    const r = rig('civ', name);
    assert.strictEqual(r.codec.getSupplyVoltage(), true, name);
    assert.ok(VD.test(r.trace.lines[0]), name + ': ' + r.trace.lines[0]);
    const points = name === 'IC-7610' ? [[151, 10], [181, 13]] : [[13, 10], [127, 13]];
    for (const [raw, volts] of points) { reply(r, raw); assert.deepStrictEqual(r.volts.pop(), { volts, bound: null }, `${name} raw ${raw}`); }
  }
  const r = rig('civ', 'IC-7300');
  reply(r, 157);
  assert.strictEqual(SupplyVoltage.text(r.volts[0].volts, r.volts[0].bound), '13.8 V');
});

test('at or past an end of the printed scale the reading is still shown, in words; a meter at rest shows nothing', () => {
  const said = (name, raw) => { const r = rig('civ', name); reply(r, raw); const v = r.volts.pop(); return v && SupplyVoltage.text(v.volts, v.bound); };
  for (const name of SUPPORTED) {
    const [first, last] = name === 'IC-7610' ? [151, 211] : [13, 241];
    assert.deepStrictEqual([0, 1, first - 1, first, last - 1, last, 255].map((raw) => said(name, raw)),
      [null, 'below 10 V', 'below 10 V', '10.0 V', last === 211 ? '15.9 V' : '16.0 V', '16 V or more', '16 V or more'], name);
  }
  assert.strictEqual(SupplyVoltage.text(null, null), '');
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

/** Ten minutes of the real poll loop against a radio that answers this way. */
function tenMinutes(vd) {
  T.startClock();
  const r = rig('civ', 'IC-7300');
  answering(r, { vd });
  r.transport.open();
  T.advance(600000);
  return r;
}
test('a radio that refuses it, or never answers it, is asked a few times, then not until the next connection', () => {
  for (const [vd, times] of [['refuse', 3], ['silent', 5]]) {
    const r = tenMinutes(vd);
    assert.strictEqual(asked(r).length, times, vd);
    r.transport.drop(); r.transport.open();
    T.advance(20000);
    assert.ok(asked(r).length > times, vd + ': asked again after a reconnect');
    r.rig.disconnect(); T.stopClock();
  }
  const ok = tenMinutes(157);
  assert.ok(asked(ok).length > 100, 'a radio that answers keeps being asked');
  ok.rig.disconnect();
});

test('it waits until no other command is waiting for its answer', () => {
  T.startClock();
  const r = rig('civ', 'IC-7300');
  r.codec.getFrequency();
  assert.strictEqual(r.codec.getSupplyVoltage(), true);
  assert.strictEqual(asked(r).length, 0, 'the frequency is still unanswered');
  r.transport.reply([0xFE, 0xFE, 0xE0, 0x94, 0x03, 0x00, 0x40, 0x07, 0x14, 0x00, 0xFD]);
  assert.strictEqual(asked(r).length, 1);
  r.codec.getFrequency(); T.advance(1100); // that answer is lost
  let cw = false;
  r.codec.getFrequency();
  assert.strictEqual(r.codec.getSupplyVoltage(() => !cw), true);
  cw = true;
  r.transport.reply([0xFE, 0xFE, 0xE0, 0x94, 0x03, 0x00, 0x40, 0x07, 0x14, 0x00, 0xFD]);
  assert.strictEqual(asked(r).length, 1, 'CW began while it waited');
});

test('the refusal of another command is neither hidden nor counted against this one, nor the other way round', () => {
  T.startClock();
  const r = rig('civ', 'IC-7300');
  const heard = [];
  r.codec.on('log', (m) => heard.push(m));
  for (let i = 0; i < 3; i++) {
    r.codec.getSupplyVoltage(); // its answer is lost
    r.codec.getFilter();
    r.transport.reply(NAK);
    T.advance(1100);
  }
  assert.strictEqual(heard.filter((m) => /width readback/.test(m)).length, 1, 'the filter question heard all three refusals');
  assert.strictEqual(r.codec.getSupplyVoltage(), true, 'still asked');
  reply(r, 157);
  assert.strictEqual(r.volts.length, 1);
  const scope = [];
  r.codec.on('scope-nak', (sub) => scope.push(sub));
  r.codec._scopePending = { sub: 0x14, at: Date.now() }; // already answered on the wire
  r.codec.getSupplyVoltage();
  r.transport.reply(NAK);
  assert.deepStrictEqual(scope, [], 'this question was alone: the refusal is its own');
});

test('one command at a time (paced): the question waits its turn there too, and its refusal is its own', () => {
  T.startClock();
  const r = rig('civ', 'IC-7300', { codecOpts: { pace: 'always' } });
  answering(r, { vd: 'refuse' });
  r.transport.open();
  T.advance(120000);
  assert.strictEqual(asked(r).length, 3);
  assert.ok(!r.codec._poUnsupported, 'the power meter is not blamed');
  r.rig.disconnect();
});

/** What the radio is sent in 60 s, with and without the voltage question. */
function minute(drive, withVolts, tx) {
  T.startClock();
  const model = { ...RIG_MODELS['IC-7300'] };
  if (!withVolts) delete model.civVdCal;
  const r = rig('civ', null, { model });
  answering(r, { tx });
  r.transport.open();
  drive(r.rig);
  T.advance(60000);
  r.rig.disconnect();
  T.stopClock();
  return r;
}
for (const [what, drive] of [['receive', () => {}], ['transmit', (g) => g.setTransmit(true)]]) {
  test(`${what}: every 4 to 6 s, and every other command stays the same at the same moment`, () => {
    const on = minute(drive, true, what === 'transmit'), off = minute(drive, false, what === 'transmit');
    const at = asked(on).map((l) => parseInt(l.slice(1), 10));
    assert.ok(at.length >= 11 && at.length <= 12, 'asked ' + at.length + ' times a minute');
    for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 3900 && at[i] - at[i - 1] <= 6100, 'gap ' + (at[i] - at[i - 1]));
    assert.strictEqual(asked(off).length, 0);
    assert.deepStrictEqual(on.trace.lines.filter((l) => !VD.test(l)), off.trace.lines);
    // Never on the poll that asks SWR and ALC, nor with the settings burst.
    assert.strictEqual(off.trace.lines.some((l) => / 15 1[13] fd$/.test(l)), what === 'transmit', 'the transmit meters are read then');
    const busy = new Set(off.trace.lines.filter((l) => / 15 1[23] fd$| 14 0a fd$/.test(l)).map((l) => parseInt(l.slice(1), 10)));
    assert.ok(!at.some((t) => busy.has(t)));
  });
}

test('nothing is asked while POTACAT keys CW', () => {
  const text = minute((g) => { g.noteTransmitting(55000); }, true, true);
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
  assert.deepStrictEqual(run('Volts', 3, 13.75 * 256), [{ volts: 13.75, bound: null }]);
  for (const v of [5.25, 9.5, 16.5, 28]) assert.deepStrictEqual(run('Volts', 3, v * 256), [{ volts: v, bound: null }], 'the number, whatever it is');
  assert.deepStrictEqual(run('Volts', 3, 0), [null]);
  assert.deepStrictEqual(run('Volts', 4, 13.75 * 256), [], 'after the fuse: not shown');
  assert.deepStrictEqual(run('Amps', 3, 13.75 * 256), []);
  assert.deepStrictEqual(run('Volts', 3, 13.75 * 1024), [null], 'firmware before 1.11 counted in 1/1024: no reading, not 55 V');
});

const NONE = { supplyVolts: null, supplyBound: null };
const at = (volts, bound) => ({ volts, bound: bound || null });
function mainPiece() {
  const m = { sent: [], pushes: 0, remote: false, flex: true, push: () => {} };
  const win = { isDestroyed: () => false, webContents: { send: (ch, v, b) => m.sent.push([ch, v, b]) } };
  m.s = startSupplyVoltage({ getWin: () => win, isRemoteMode: () => m.remote, isFlexRig: () => m.flex, pushStatus: () => { m.pushes++; m.push(); } });
  return m;
}
test('the main process: rounded, shown at once, emptied when readings stop', () => {
  T.startClock();
  const m = mainPiece(), s = m.s;
  assert.deepStrictEqual(s.statusField(), NONE, 'no reading is said, not left out');
  s.clear();
  assert.strictEqual(m.sent.length, 0, 'nothing to say about nothing');
  s.fromRadio(at(13.76));
  assert.deepStrictEqual(m.sent, [['cat-supply-voltage', 13.8, null]]);
  assert.deepStrictEqual(s.statusField(), { supplyVolts: 13.8, supplyBound: null });
  s.fromRadio(at(16, 'over'));
  assert.deepStrictEqual(s.statusField(), { supplyVolts: 16, supplyBound: 'over' });
  T.advance(60000);
  assert.deepStrictEqual(m.sent.pop(), ['cat-supply-voltage', null, null], 'a radio gone quiet');
  assert.deepStrictEqual(s.statusField(), NONE);
  m.flex = false; s.fromFlex(at(13.8));
  assert.deepStrictEqual(s.statusField(), NONE, 'a Flex beside another active radio');
  m.remote = true; s.fromRadio(at(13.8));
  assert.deepStrictEqual(s.statusField(), NONE, 'a local radio while driving a shack');
  s.fromShack({ supplyVolts: 10, supplyBound: 'under' });
  assert.deepStrictEqual(s.statusField(), { supplyVolts: 10, supplyBound: 'under' });
  s.fromShack({ freq: 14074000 });
  assert.deepStrictEqual(s.statusField(), NONE, 'an older shack, or one whose radio has no reading');
});

test('a Flex is slowed down to one change in 4 s; an Icom answer a few ms early is not dropped', () => {
  T.startClock();
  const f = mainPiece();
  for (let i = 0; i < 400; i++) { f.s.fromFlex(at(12.9 + (i % 2) / 10)); T.advance(20); } // 8 s of a Flex's meter
  assert.ok(f.sent.length >= 2 && f.sent.length <= 3, f.sent.length + ' sent');
  const i = mainPiece();
  for (const v of [13.8, 13.2, 12.9, 13.7]) { i.s.fromRadio(at(v)); assert.strictEqual(i.sent[i.sent.length - 1][1], v); T.advance(3995); }
  assert.strictEqual(i.pushes, 4);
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
  assert.strictEqual(SupplyVoltage.draw(row, out, 13.7, null), false);
  SupplyVoltage.draw(row, out, 16, 'over');
  assert.strictEqual(out.textContent, '16 V or more');
  assert.strictEqual(SupplyVoltage.draw(row, out, null), true, 'the row went');
  assert.ok(cls.has('hidden') && out.textContent === '');
  for (const f of ['index.html', 'remote.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', f), 'utf8');
    assert.ok(/class="(?:meter-row|em-group) hidden"[^>]*id="echo-supply-group"|id="supply-row" class="meter-row hidden"/.test(html), f + ' starts without the row');
  }
});

// Through the real server and a real client on loopback: the server merges each
// status over the last, and so do the phone app and a remote desktop.
async function throughTheServer() {
  const { X509Certificate } = require('crypto');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const PORT = 17763, TOKEN = 'supply-voltage-token-xyz';
  const say = console.log; console.log = () => {};
  const rs = new RemoteServer();
  let rc = null;
  try {
    rs.start(PORT, TOKEN, { requireToken: true, certDir: require('os').tmpdir() });
    for (let i = 0; i < 50 && !rs._tlsCertPem; i++) await wait(100);
    await wait(300);
    rc = new RemoteClient({ id: 'c', name: 'c', lanHost: `wss://127.0.0.1:${PORT}`, fingerprint: new X509Certificate(rs._tlsCertPem).fingerprint256, deviceToken: TOKEN }, { clientVersion: 'test', clientPlatform: 'desktop-test' });
    rc.on('log', () => {}); rc.on('error', () => {});
    let phone = {}, web = null; // the phone merges (echocat state/radio.ts), the web page draws each message
    const desktop = new RemoteRigState();
    rc.on('status', (msg) => { phone = { ...phone, ...msg }; web = msg; desktop.applyStatus(msg); });
    rc.on('message', (msg) => { if (msg.type === 'status') { phone = { ...phone, ...msg }; web = msg; desktop.applyStatus(msg); } });
    await new Promise((resolve, reject) => { rc.once('connected', resolve); setTimeout(() => reject(new Error('no connection')), 8000); rc.connect(); });
    await wait(200);
    const m = mainPiece();
    m.push = () => rs.broadcastRadioStatus({ freq: 14074000, ...m.s.statusField() });
    const seen = async () => { await wait(200); return [phone.supplyVolts, web && SupplyVoltage.text(web.supplyVolts, web.supplyBound), desktop.get('supplyVolts')]; };
    m.s.fromRadio(at(13.8));
    assert.deepStrictEqual(await seen(), [13.8, '13.8 V', 13.8]);
    m.s.clear(); // a disconnect, another radio, or a minute of silence
    assert.deepStrictEqual(await seen(), [null, '', null], 'the old voltage is gone everywhere');
    m.s.fromRadio(at(16, 'over'));
    assert.strictEqual((await seen())[1], '16 V or more');
    m.s.fromRadio(at(13.8));
    assert.strictEqual((await seen())[1], '13.8 V', 'the bound goes with its reading');
  } finally {
    if (rc) rc.close();
    rs.stop();
    console.log = say;
  }
}

(async () => {
  const name = 'through the real ECHOCAT server: a cleared voltage leaves the web page, the phone and a remote desktop';
  try { await throughTheServer(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
