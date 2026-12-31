#!/usr/bin/env node
'use strict';
// #2132: a K4 on the network link that POTACAT left in transmit is put in
// receive on the next connect, and no other K4 ever is. The real CatClient
// against a local server that speaks the K4 framing and records the CAT text.
// Run: node test/k4-tx-hold-test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { createK4TxHold, PROOF_MS } = require('../lib/k4-tx-hold');
const { CatClient } = require('../lib/cat');

const START = Buffer.from([0xFE, 0xFD, 0xFC, 0xFB]);
const END = Buffer.from([0xFB, 0xFC, 0xFD, 0xFE]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k4-hold-'));
let files = 0;
const newFile = () => path.join(dir, `held-${++files}.json`);
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

test('the mark: on disk before TX;, gone only when the K4 answers well after RX;', () => {
  const file = newFile();
  let t = 1000;
  const h = createK4TxHold({ file, overInHand: () => false, now: () => t });
  h.sending('K4.local', 'FA;');
  h.sending('K4.local', 'RX;');
  assert.ok(!fs.existsSync(file), 'a release with nothing keyed leaves no mark');
  h.sending('K4.local', 'TX;');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { 'k4.local': 1000 });
  t += 60000;
  h.heard('k4.local');
  assert.ok(fs.existsSync(file), 'answers while keyed prove nothing');
  h.sending('k4.local', 'RX;');
  t += PROOF_MS - 1;
  h.heard('k4.local');
  assert.ok(fs.existsSync(file), 'too early: the answer may be to a question sent before the RX;');
  t += 1;
  h.heard('k4.local');
  assert.ok(!fs.existsSync(file));
});

test('keyed again before the proof: the mark stays', () => {
  const file = newFile();
  let t = 0;
  const h = createK4TxHold({ file, overInHand: () => false, now: () => ++t });
  h.sending('a', 'TX;'); h.sending('a', 'RX;'); h.sending('a', 'TX;');
  t += PROOF_MS * 2;
  h.heard('a');
  assert.ok(fs.existsSync(file));
});

test('on connect: owed only to the radio with the mark, and never during an over of ours', () => {
  const file = newFile();
  createK4TxHold({ file, overInHand: () => false }).sending('a', 'TX;');
  let ours = false;
  const h = createK4TxHold({ file, overInHand: () => ours }); // POTACAT was started again
  assert.strictEqual(h.releaseOwed('b'), false, 'another K4');
  assert.strictEqual(h.releaseOwed('A'), true);
  ours = true;
  assert.strictEqual(h.releaseOwed('a'), false);
  assert.ok(fs.existsSync(file), 'still marked: the over ends with its own RX;');
});

test('a mark that cannot be read or written never stops anything, and is said once', () => {
  const bad = newFile();
  fs.writeFileSync(bad, '{not json');
  assert.strictEqual(createK4TxHold({ file: bad, overInHand: () => false }).releaseOwed('a'), false);
  const logs = [];
  const h = createK4TxHold({ file: path.join(dir, 'no-such-folder', 'x.json'), overInHand: () => false, log: (l) => logs.push(l) });
  h.sending('a', 'TX;'); h.sending('b', 'TX;');
  assert.strictEqual(logs.length, 1);
});

// ── the real client on a real socket ──────────────────────────────────────
async function k4Server() {
  const s = { cat: [], socks: [] };
  s.server = net.createServer((sock) => {
    s.socks.push(sock);
    let buf = Buffer.alloc(0);
    let authed = false;
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!authed) { if (buf.length < 96) return; buf = buf.subarray(96); authed = true; }
      while (buf.length >= 12) {
        assert.ok(buf.subarray(0, 4).equals(START));
        const n = buf.readUInt32BE(4);
        if (buf.length < 12 + n) return;
        if (buf[8] === 0) s.cat.push(buf.subarray(11, 8 + n).toString('ascii'));
        buf = buf.subarray(12 + n);
      }
    });
  });
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  s.port = s.server.address().port;
  return s;
}
const until = async (what, fn) => { for (let i = 0; i < 400; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail('timed out: ' + what); };
const INIT = ['RDY;', 'K41;', 'ER1;', 'EM3;', 'SL3;'];
async function connect(s, file, overInHand = () => false) {
  const c = new CatClient();
  if (file) c.k4TxHold = createK4TxHold({ file, overInHand });
  s.cat.length = 0;
  c.connect({ type: 'k4-network', host: '127.0.0.1', port: s.port, password: 'x' });
  await until('session', () => s.cat.includes('SL3;'));
  await new Promise((r) => setTimeout(r, 50));
  return c;
}
const beforePolling = (s) => s.cat.filter((x) => !/^(FA|MD|SMH|PC|NB|PING);$/.test(x));

test('a K4 nobody marked: the connect sends exactly what it always did', async () => {
  const s = await k4Server();
  for (const file of [null, newFile()]) {
    const c = await connect(s, file);
    assert.deepStrictEqual(beforePolling(s), INIT);
    c.disconnect();
  }
  s.server.close();
});

test('POTACAT dies during an over: the next start sends RX; once, after the session set-up', async () => {
  const s = await k4Server();
  const file = newFile();
  const dead = await connect(s, file);
  dead.setTransmit(true);
  await until('TX;', () => s.cat.includes('TX;'));
  assert.ok(fs.existsSync(file));
  dead.disconnect(); // what a crash leaves: the socket closes and no RX; was sent
  assert.ok(!s.cat.includes('RX;'));
  const c = await connect(s, file);
  assert.deepStrictEqual(beforePolling(s), [...INIT, 'RX;']);
  c.disconnect();
  s.server.close();
});

test('the link drops and comes back while the operator still holds PTT: transmit is left alone, key-up releases', async () => {
  const s = await k4Server();
  const file = newFile();
  const c = await connect(s, file, () => true);
  c.setTransmit(true);
  await until('TX;', () => s.cat.includes('TX;'));
  s.cat.length = 0;
  s.socks.at(-1).destroy();
  await until('reconnect', () => s.cat.includes('SL3;'));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepStrictEqual(beforePolling(s), INIT);
  c.setTransmit(false);
  await until('RX;', () => s.cat.includes('RX;'));
  c.disconnect();
  s.server.close();
});
