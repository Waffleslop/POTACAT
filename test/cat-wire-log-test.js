#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// #1352: with the verbose CAT log on, the log shows the bytes POTACAT sends and
// a radio's bare "?;". Off: nothing is added. Never a login or a password.
// (The Icom network, SCU-LAN10 and K4 logins are checked in full handshakes, in
// rsba1-transport.test.js, sculan10-test.js and cat-client-transmit-test.js.)
// Run: node test/cat-wire-log-test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { attachCatWireLog, REPEAT_FIRST, REPEAT_GAP_MS, SUMMARY_MS } = require('../lib/cat-wire-log');
const { RigController } = require('../lib/rig-controller');
const { KenwoodCodec } = require('../lib/codecs/kenwood-codec');
const { CivCodec } = require('../lib/codecs/civ-codec');
const { getModel } = require('../lib/rig-models');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}

class FakeTransport extends EventEmitter {
  constructor() { super(); this.writes = []; }
  write(data) { this.writes.push(data); return true; }
}
function rig(opts = {}) {
  const t = new FakeTransport();
  const lines = [];
  const st = { on: opts.on !== false, t: 1000 };
  attachCatWireLog(t, { enabled: () => st.on, log: (l) => lines.push(l), now: () => st.t, semicolonCat: opts.semicolonCat !== false });
  return { t, lines, st, reply: (s) => t.emit('data', Buffer.from(s, 'latin1')) };
}

test('a filter width the radio refuses: the bytes sent, then the refusal naming them', () => {
  const r = rig();
  r.t.write('FA;'); r.reply('FA014074000;');
  r.t.write('SH0115;');
  r.reply('?;');
  assert.deepStrictEqual(r.lines, [
    'CAT > FA;',
    'CAT > SH0115;',
    'CAT < ?; the radio refused a command (sent before it: SH0115;)',
  ]);
});

test('the same through the real FT-710 codec and controller', () => {
  const t = new FakeTransport();
  const lines = [];
  attachCatWireLog(t, { enabled: () => true, log: (l) => lines.push(l), semicolonCat: true });
  const model = getModel('FT-710');
  assert.ok(model && model.protocol === 'kenwood');
  const cat = new RigController(model, t, new KenwoodCodec(model, (d) => t.write(d)));
  cat.connected = true;
  cat.sendRaw('SH0115;');
  t.emit('data', Buffer.from('?;'));
  assert.strictEqual(t.writes.join(''), 'SH0115;', 'the radio gets exactly what it got before');
  assert.ok(lines.includes('CAT > SH0115;'), lines.join('\n'));
  assert.ok(lines.some((l) => l.startsWith('CAT < ?;') && l.includes('SH0115;')), lines.join('\n'));
});

test('several commands unanswered: the refusal lists them and does not pick one', () => {
  const r = rig();
  r.t.write('FA;'); r.t.write('SH0115;'); r.t.write('NB01;'); r.t.write('SM0;');
  r.reply('FA014074000;?;SM0012;');
  assert.strictEqual(r.lines.pop(), 'CAT < ?; the radio refused a command (one of these, sent before it, oldest first: SH0115; NB01; SM0;)');
});

test('a "?;" split over two chunks is one refusal; a "?" inside a reply is none', () => {
  const r = rig();
  r.t.write('XX;');
  r.reply('?'); r.reply(';');
  assert.strictEqual(r.lines.filter((l) => l.startsWith('CAT <')).length, 1);
  r.reply('ID?0;');
  assert.strictEqual(r.lines.filter((l) => l.startsWith('CAT <')).length, 1);
});

test('verbose log off: not one line, and nothing kept from before', () => {
  const r = rig({ on: false });
  for (let i = 0; i < 100; i++) { r.st.t += 1000; r.t.write('FA;'); r.t.write('SH0115;'); r.reply('?;'); }
  assert.deepStrictEqual(r.lines, []);
  assert.strictEqual(r.t.writes.length, 200, 'every command still sent');
  r.st.on = true;
  r.reply('?;');
  assert.deepStrictEqual(r.lines, ['CAT < ?; the radio refused a command (nothing was sent in the second before it)']);
});

test('polls do not fill the log: first few whole, then counted', () => {
  const r = rig();
  for (let i = 0; i < 60; i++) { r.st.t += 1000; r.t.write('FA;'); r.reply('FA014074000;'); r.t.write('SM0;'); r.reply('SM0012;'); }
  const fa = r.lines.filter((l) => l === 'CAT > FA;');
  assert.strictEqual(fa.length, REPEAT_FIRST);
  const sums = r.lines.filter((l) => /not logged one by one/.test(l));
  assert.strictEqual(sums.length, 1, r.lines.join('\n'));
  assert.match(sums[0], /^CAT repeats in the last 30 s, not logged one by one: FA; x\d+, SM0; x\d+$/);
  assert.ok(r.lines.length <= 2 * REPEAT_FIRST + 60000 / SUMMARY_MS, r.lines.join('\n'));
  // The one command that matters is still whole, in the middle of all that.
  r.t.write('SH0115;'); r.reply('?;');
  assert.deepStrictEqual(r.lines.slice(-2), ['CAT > SH0115;', 'CAT < ?; the radio refused a command (sent before it: SH0115;)']);
});

test('a command sent again after a pause is logged again', () => {
  const r = rig();
  for (let i = 0; i < 5; i++) { r.t.write('SH0115;'); r.st.t += REPEAT_GAP_MS + 1; }
  assert.strictEqual(r.lines.filter((l) => l === 'CAT > SH0115;').length, 5);
});

test('CI-V goes out as hex, and scope bytes that spell "?;" are not a refusal', () => {
  const r = rig({ semicolonCat: false });
  const codec = new CivCodec({ brand: 'Icom', protocol: 'civ', civAddr: 0x94, caps: {}, cw: {} }, (d) => r.t.write(d));
  codec.getSmeter();
  assert.deepStrictEqual(r.lines, ['CAT > FE FE 94 E0 15 02 FD']);
  r.t.emit('data', Buffer.from([0xFE, 0xFE, 0xE0, 0x94, 0x27, 0x00, 0x3B, 0x3F, 0x3B, 0xFD]));
  assert.strictEqual(r.lines.length, 1);
});

test('a long binary write is cut, newlines are shown', () => {
  const r = rig();
  r.t.write(Buffer.alloc(500, 0x80));
  assert.match(r.lines[0], /^CAT > 80 80 .* \.\.\. \(500 bytes\)$/);
  assert.ok(r.lines[0].length < 200);
  r.t.write('F 14074000\n');
  assert.strictEqual(r.lines[1], 'CAT > F 14074000\\n');
});

test('a Hamlib password typed as a command is taken out', () => {
  const r = rig();
  r.t.write('\\password s3cret-word\n');
  r.t.write(Buffer.from('\\PASSWORD s3cret-word\n'));
  assert.ok(r.lines.length === 2 && r.lines.every((l) => /<redacted>/.test(l)), r.lines.join('\n'));
  assert.ok(!r.lines.join('\n').includes('s3cret'));
  assert.strictEqual(r.t.writes[0], '\\password s3cret-word\n', 'the radio side still gets it');
});

test('logging never costs a command: a log that throws, and the write result', () => {
  const t = new FakeTransport();
  attachCatWireLog(t, { enabled: () => true, log: () => { throw new Error('disk full'); }, semicolonCat: true });
  assert.strictEqual(t.write('TX0;'), true);
  t.emit('data', Buffer.from('?;'));
  assert.deepStrictEqual(t.writes, ['TX0;']);
});

test('main.js attaches it to the live radio link, on the Verbose CAT log setting only', () => {
  const src = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
  const at = src.indexOf('attachCatWireLog(transport, {');
  assert.ok(at > 0);
  const call = src.slice(at, src.indexOf('});', at));
  assert.ok(/enabled: \(\) => settings\.verboseLog === true/.test(call), call);
  assert.ok(/semicolonCat: codec instanceof KenwoodCodec/.test(call), call);
  assert.ok(src.indexOf('bindRigStateEvents(cat);', at) > at);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
