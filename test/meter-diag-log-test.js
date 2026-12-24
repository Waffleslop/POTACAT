#!/usr/bin/env node
'use strict';
// #312 first step: the Icom S-meter (15 02) and ALC (15 13) requests and the
// radio's replies reach session.log, rate-limited (lib/meter-diag-log.js), and
// nothing about what is sent or how a reply is read changes.
// Run: node test/meter-diag-log-test.js

const assert = require('assert');
const { createMeterDiagLog } = require('../lib/meter-diag-log');
const { CivCodec } = require('../lib/codecs/civ-codec');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}

const MODEL = { brand: 'Icom', protocol: 'civ', civAddr: 0x94, caps: { txpower: true }, cw: {}, maxPower: 100 };
const hex = (buf) => Array.from(buf).map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
/** A radio reply to a meter read: FE FE E0 94 15 <sub> <2 BCD bytes> FD. */
const meterReply = (sub, val) => {
  const s = String(val).padStart(4, '0');
  return Buffer.from([0xFE, 0xFE, 0xE0, 0x94, 0x15, sub, parseInt(s.slice(0, 2), 16), parseInt(s.slice(2), 16), 0xFD]);
};

function rig(clock) {
  const written = [];
  const logs = [];
  const codec = new CivCodec(MODEL, (b) => written.push(Buffer.from(b)), { meterDiag: { first: 3, everyMs: 10000, now: () => clock.t } });
  codec.on('log', (m) => logs.push(m));
  return { codec, written, logs, diag: () => logs.filter((m) => m.startsWith('meter diag:')) };
}

// --- the throttle ---

test('first N requests and replies are logged whole, then quiet', () => {
  const clock = { t: 0 };
  const d = createMeterDiagLog({ first: 2, everyMs: 10000, now: () => clock.t });
  const lines = [];
  for (let i = 0; i < 10; i++) {
    clock.t += 1000;
    lines.push(d.request('s', 'S-meter (15 02)', 'FE FE 94 E0 15 02 FD'));
    lines.push(d.reply('s', 'S-meter (15 02)', 'FE FE E0 94 15 02 00 42 FD', 42));
  }
  const got = lines.filter(Boolean);
  assert.strictEqual(got[0], 'meter diag: S-meter (15 02) request FE FE 94 E0 15 02 FD');
  assert.strictEqual(got[1], 'meter diag: S-meter (15 02) reply FE FE E0 94 15 02 00 42 FD -> 42');
  assert.strictEqual(got.length, 4, got.join('\n'));
});

test('after the first N: one summary per window with counts and the last reply', () => {
  const clock = { t: 0 };
  const d = createMeterDiagLog({ first: 1, everyMs: 10000, now: () => clock.t });
  const lines = [];
  for (let i = 0; i < 25; i++) {
    clock.t += 1000;
    lines.push(d.request('s', 'S-meter (15 02)', 'REQ'));
    lines.push(d.reply('s', 'S-meter (15 02)', 'REP' + i, i));
  }
  const sums = lines.filter((l) => l && / in the last /.test(l));
  assert.strictEqual(sums.length, 2, lines.filter(Boolean).join('\n'));
  assert.match(sums[0], /^meter diag: S-meter \(15 02\) \d+ requests, \d+ replies in the last 10 s; last reply REP\d+ -> \d+$/);
});

test('requests with no replies show up as "0 replies" in the summary (the frozen meter)', () => {
  const clock = { t: 0 };
  const d = createMeterDiagLog({ first: 1, everyMs: 5000, now: () => clock.t });
  d.request('s', 'S-meter (15 02)', 'REQ');
  d.reply('s', 'S-meter (15 02)', 'REP', 7);
  const lines = [];
  for (let i = 0; i < 12; i++) { clock.t += 1000; lines.push(d.request('s', 'S-meter (15 02)', 'REQ')); }
  const sums = lines.filter(Boolean);
  assert.ok(sums.length >= 1);
  assert.match(sums[0], / requests, 0 replies in the last 5 s; last reply REP -> 7$/);
});

test('a meter that never answers is said so, not five requests and then silence', () => {
  const clock = { t: 0 };
  const r = rig(clock);
  for (let i = 0; i < 30; i++) { clock.t += 1000; r.codec.getSmeter(); }
  assert.strictEqual(r.written.length, 30);
  const sums = r.diag().filter((l) => / in the last /.test(l));
  assert.strictEqual(sums.length, 2, r.diag().join('\n'));
  assert.strictEqual(sums[0], 'meter diag: S-meter (15 02) 10 requests, 0 replies in the last 10 s; no reply yet this connection');
});

test('a meter that stops after one reply is said so, with that reply', () => {
  const clock = { t: 0 };
  const r = rig(clock);
  r.codec.getAlc();
  r.codec.onData(meterReply(0x13, 12));
  for (let i = 0; i < 20; i++) { clock.t += 1000; r.codec.getAlc(); }
  const sums = r.diag().filter((l) => / in the last /.test(l));
  assert.ok(sums.length >= 1, r.diag().join('\n'));
  assert.strictEqual(sums[0], 'meter diag: ALC (15 13) 10 requests, 0 replies in the last 10 s; last reply FE FE E0 94 15 13 00 12 FD -> 12');
});

test('a refusal (IC-7300MK2 CI-V guide: NG is FE FE E0 <radio> FA FD) heard while the meter is unanswered is counted', () => {
  const clock = { t: 0 };
  const r = rig(clock);
  const NG = Buffer.from([0xFE, 0xFE, 0xE0, 0x94, 0xFA, 0xFD]);
  const errors = [];
  r.codec.on('error', (e) => errors.push(e.message));
  for (let i = 0; i < 14; i++) { clock.t += 1000; r.codec.getSmeter(); r.codec.onData(NG); }
  const sum = r.diag().find((l) => / in the last /.test(l));
  assert.strictEqual(sum, 'meter diag: S-meter (15 02) 10 requests, 0 replies in the last 10 s, 10 refusals (FA) from the radio while it was unanswered; no reply yet this connection');
  assert.strictEqual(errors.length, 14, 'each NG is still handled as before');
});

test('a healthy meter: requests and replies agree, and no refusal is blamed on it', () => {
  const clock = { t: 0 };
  const r = rig(clock);
  const NG = Buffer.from([0xFE, 0xFE, 0xE0, 0x94, 0xFA, 0xFD]);
  r.codec.on('error', () => {});
  for (let i = 0; i < 40; i++) { clock.t += 1000; r.codec.getSmeter(); r.codec.onData(meterReply(0x02, 42)); r.codec.onData(NG); }
  const sums = r.diag().filter((l) => / in the last /.test(l));
  assert.ok(sums.length >= 3);
  for (const l of sums) assert.match(l, /^meter diag: S-meter \(15 02\) (\d+) requests, \1 replies in the last 10 s; last reply /);
});

test('meters are counted apart; a lazy hex is only built when logged', () => {
  let built = 0;
  const clock = { t: 0 };
  const d = createMeterDiagLog({ first: 1, everyMs: 60000, now: () => clock.t });
  const lazy = () => { built++; return 'X'; };
  assert.ok(d.request('s', 'S', lazy));
  assert.ok(d.request('a', 'A', lazy));
  for (let i = 0; i < 20; i++) assert.strictEqual(d.request('s', 'S', lazy), null);
  assert.strictEqual(built, 2);
});

// --- the CI-V codec: logs, and sends and reads exactly as before ---

test('S-meter: request bytes and decoded value unchanged; log lines bounded', () => {
  const clock = { t: 0 };
  const r = rig(clock);
  const vals = [];
  r.codec.on('smeter', (v) => vals.push(v));
  for (let i = 0; i < 60; i++) {
    clock.t += 1000;
    r.codec.getSmeter();
    r.codec.onData(meterReply(0x02, 100 + i));
  }
  assert.strictEqual(r.written.length, 60);
  for (const w of r.written) assert.strictEqual(hex(w), 'FE FE 94 E0 15 02 FD');
  assert.deepStrictEqual(vals, Array.from({ length: 60 }, (_, i) => 100 + i));
  const d = r.diag();
  assert.strictEqual(d[0], 'meter diag: S-meter (15 02) request FE FE 94 E0 15 02 FD');
  assert.strictEqual(d[1], 'meter diag: S-meter (15 02) reply FE FE E0 94 15 02 01 00 FD -> 100');
  // 3 requests + 3 replies, then one summary per 10 s over the remaining ~57 s.
  assert.ok(d.length >= 6 + 4 && d.length <= 6 + 6, d.join('\n'));
});

test('ALC: request bytes and decoded value unchanged; logged with its own label', () => {
  const clock = { t: 0 };
  const r = rig(clock);
  const vals = [];
  r.codec.on('alc', (v) => vals.push(v));
  r.codec.getAlc();
  r.codec.onData(meterReply(0x13, 255));
  assert.strictEqual(hex(r.written[0]), 'FE FE 94 E0 15 13 FD');
  assert.deepStrictEqual(vals, [255]);
  assert.deepStrictEqual(r.diag(), [
    'meter diag: ALC (15 13) request FE FE 94 E0 15 13 FD',
    'meter diag: ALC (15 13) reply FE FE E0 94 15 13 02 55 FD -> 255',
  ]);
});

test('SWR and power meter replies are not logged by the meter diag', () => {
  const clock = { t: 0 };
  const r = rig(clock);
  r.codec.getSwr();
  r.codec.onData(meterReply(0x12, 48));
  assert.deepStrictEqual(r.diag(), []);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
