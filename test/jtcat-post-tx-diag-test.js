'use strict';
const { readSrc } = require('./_src');
// #133 (with #757): what the FT8 receiver got after our own transmission goes
// to the CAT log, so the next "0 decodes after I transmit, until Restart audio"
// report carries the receive state around the end of TX. Diagnostic only.
// Run: node test/jtcat-post-tx-diag-test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Diag = require('../lib/jtcat-post-tx-diag');

let pass = 0;
function t(name, fn) { fn(); pass++; console.log('  ok  ' + name); }

const TX_END = 1_000_000_012_640; // FT8: tones end 12.64 s into the slot
const SLOT = 1_000_000_000_000;   // the slot we transmitted in
const FT8 = 15000;

t('the slot we transmitted in is not a receive cycle', () => {
  const d = Diag.createPostTxDiag();
  const r = d.onDecode({ lastTxEndMs: TX_END, periodStartMs: SLOT, cycleMs: FT8, decodes: 0, phoneDriven: true });
  assert.strictEqual(r.log, false);
  assert.strictEqual(r.k, 0);
});

t('no transmission yet: nothing logged', () => {
  const d = Diag.createPostTxDiag();
  assert.strictEqual(d.onDecode({ lastTxEndMs: 0, periodStartMs: SLOT, cycleMs: FT8, decodes: 0 }).log, false);
});

t('0 decodes after TX: the first four receive cycles are logged, then nothing', () => {
  const d = Diag.createPostTxDiag();
  const logged = [];
  for (let i = 1; i <= 6; i++) {
    const r = d.onDecode({ lastTxEndMs: TX_END, periodStartMs: SLOT + i * FT8, cycleMs: FT8, decodes: 0, phoneDriven: false });
    logged.push(r.log);
    assert.strictEqual(r.k, i);
  }
  assert.deepStrictEqual(logged, [true, true, true, true, false, false]);
});

t('a station that keeps decoding: no line without a phone, one line (cycle 1) with one', () => {
  const desk = Diag.createPostTxDiag();
  const phone = Diag.createPostTxDiag();
  const a = [], b = [];
  for (let i = 1; i <= 4; i++) {
    a.push(desk.onDecode({ lastTxEndMs: TX_END, periodStartMs: SLOT + i * FT8, cycleMs: FT8, decodes: 9, phoneDriven: false }).log);
    b.push(phone.onDecode({ lastTxEndMs: TX_END, periodStartMs: SLOT + i * FT8, cycleMs: FT8, decodes: 9, phoneDriven: true }).log);
  }
  assert.deepStrictEqual(a, [false, false, false, false]);
  assert.deepStrictEqual(b, [true, false, false, false]);
});

t('the next transmission starts the count again', () => {
  const d = Diag.createPostTxDiag();
  for (let i = 1; i <= 5; i++) d.onDecode({ lastTxEndMs: TX_END, periodStartMs: SLOT + i * FT8, cycleMs: FT8, decodes: 0 });
  const tx2 = TX_END + 6 * FT8;
  const r = d.onDecode({ lastTxEndMs: tx2, periodStartMs: SLOT + 7 * FT8, cycleMs: FT8, decodes: 0 });
  assert.deepStrictEqual(r, { log: true, k: 1 });
});

t('FT4: the 7.5 s slot we sent in is skipped, the next counts', () => {
  const d = Diag.createPostTxDiag();
  const txEnd = SLOT + 5040;
  assert.strictEqual(d.onDecode({ lastTxEndMs: txEnd, periodStartMs: SLOT, cycleMs: 7500, decodes: 0 }).k, 0);
  assert.strictEqual(d.onDecode({ lastTxEndMs: txEnd, periodStartMs: SLOT + 7500, cycleMs: 7500, decodes: 0 }).k, 1);
});

t('feeds are tallied per window and reset when taken', () => {
  const d = Diag.createPostTxDiag();
  d.noteFeed('main window', 128); d.noteFeed('main window', 128); d.noteFeed('FT8 window', 64); d.noteFeed('x', 0);
  assert.deepStrictEqual(d.takeFeeds(), { 'main window': 256, 'FT8 window': 64 });
  assert.deepStrictEqual(d.takeFeeds(), {});
});

t('the line names decodes, samples against one slot, peak, feeders, phone and bridge', () => {
  const line = Diag.formatLine({ k: 1, sinceTxMs: 2360, decodes: 0, audio: { written: 180000, expected: 180000, peak: 0.4123 },
    feeds: { 'main window': 180000 }, phoneConnected: true, bridgeOpen: true });
  assert.strictEqual(line, 'after our transmission (ended 2.4 s ago), receive cycle 1: 0 decodes; audio 180000 of 180000 samples (100%), peak 0.412; fed by main window 180000; an ECHOCAT device is connected; listen bridge open');
});

t('two captures, clipping, a short capture and silence are named', () => {
  assert.ok(/200%, more than one slot of audio: two captures feeding the engine\?/.test(
    Diag.formatLine({ k: 2, sinceTxMs: 17000, decodes: 0, audio: { written: 360000, expected: 180000, peak: 0.3 }, feeds: {} })));
  assert.ok(/peak 1\.000 \(clipped\)/.test(Diag.formatLine({ k: 1, decodes: 0, audio: { written: 180000, expected: 180000, peak: 1 } })));
  assert.ok(/\(20%, the capture is running short\)/.test(Diag.formatLine({ k: 1, decodes: 0, audio: { written: 36000, expected: 180000, peak: 0.2 } })));
  assert.ok(/peak 0\.000 \(silence\)/.test(Diag.formatLine({ k: 1, decodes: 0, audio: { written: 180000, expected: 180000, peak: 0 } })));
  assert.ok(/1 decode;/.test(Diag.formatLine({ k: 1, decodes: 1, audio: null })));
  assert.ok(/audio for this cycle not measured/.test(Diag.formatLine({ k: 1, decodes: 0, audio: null })));
  assert.ok(/fed by no window/.test(Diag.formatLine({ k: 1, decodes: 0, feeds: {} })));
});

// --- wiring ---
const root = path.join(__dirname, '..');
const main = readSrc(path.join(root, 'main.js'));
const engine = fs.readFileSync(path.join(root, 'lib', 'ft8-engine.js'), 'utf8');

t('the engine keeps the audio stats of the slot it posts for decoding', () => {
  assert.ok(/this\._lastPostedAudio = \{ periodStartMs:/.test(engine), 'engine does not record the posted slot audio');
});

t('main tallies window feeds in jtcat-audio and logs from the FT8 decode handler', () => {
  assert.ok(/require\('\.\/lib\/jtcat-post-tx-diag'\)/.test(main), 'module not required');
  const h = main.indexOf("ipcMain.on('jtcat-audio'");
  assert.ok(h > 0);
  const body = main.slice(h, main.indexOf('});', h));
  assert.ok(/jtcatPostTxDiag\.noteFeed\(/.test(body), 'jtcat-audio does not tally feeds');
  const feedAt = body.indexOf('jtcatPostTxDiag.noteFeed(');
  assert.ok(feedAt > body.indexOf('jtcatRxFromWebSdr()'), 'feeds are tallied before the routes that drop the window audio');
  const d = main.indexOf("ft8Engine.on('decode', async (data) => {");
  assert.ok(d > 0);
  const dec = main.slice(d, d + 8000);
  assert.ok(/jtcatPostTxDiagTick\(data\)/.test(dec), 'decode handler does not call the diagnostic');
  assert.ok(dec.indexOf('jtcatPostTxDiagTick(data)') > dec.indexOf('remoteServer.broadcastJtcatDecode('), 'the line is written after the decodes went to the phone');
  assert.ok(/function jtcatPostTxDiagTick\(data\)/.test(main));
  const fn = main.slice(main.indexOf('function jtcatPostTxDiagTick(data)'), main.indexOf('function jtcatPostTxDiagTick(data)') + 2500);
  assert.ok(/_jtcatLastTxEndMs/.test(fn), 'uses the existing TX-end stamp');
  assert.ok(/try \{/.test(fn), 'a diagnostic must never break the decode handler');
});

console.log(`\njtcat-post-tx-diag: ${pass} passed`);
