#!/usr/bin/env node
'use strict';
// #1177 diagnostic: phone voice over the Icom network arrived at about 63% of
// real time and the voice TX pump filled the gaps with silence. At the end of
// each over the audio stream logs one line: audio frames vs silence-fill
// frames, and the incoming chunk rate. Counting only; what is sent and when
// does not change.
// Run: node test/rsba1-voice-fill-log-test.js

const assert = require('assert');
const { AudioStream, voiceTxFillSummary } = require('../lib/rsba1-transport');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}

test('the summary line: frames, fill share, chunks per second, percent of real time', () => {
  const line = voiceTxFillSummary({
    name: 'audio', txRate: 48000, heldMs: 4700,
    chunks: 150, chunkSamples: 150 * 960, droppedSamples: 0,
    audioFrames: 150, fillFrames: 85,
  });
  assert.ok(line.startsWith('[rsba1/audio] voice TX fill (#1177): '), line);
  assert.ok(/150 audio frames, 85 silence-fill frames \(36% fill\)/.test(line), line);
  assert.ok(/150 chunks over 4\.70 s held \(31\.9 chunks\/s\)/.test(line), line);
  assert.ok(/3\.00 s of audio = 64% of real time/.test(line), line);
  assert.ok(/0 samples dropped on overflow/.test(line), line);
});

test('the summary line never divides by zero', () => {
  const line = voiceTxFillSummary({ name: 'audio', txRate: 48000, heldMs: 0, chunks: 0, chunkSamples: 0, audioFrames: 0, fillFrames: 0 });
  assert.ok(/0 audio frames, 0 silence-fill frames \(0% fill\)/.test(line), line);
  assert.ok(/\(- chunks\/s\)/.test(line) && /= - of real time/.test(line), line);
  assert.ok(!/NaN|Infinity/.test(line), line);
});

test('a streamed over at about 63% of real time logs one line at the end that matches what was sent', () => {
  const realNow = Date.now;
  let now = 1000000;
  Date.now = () => now;
  try {
    const logs = [];
    const a = new AudioStream({ host: '127.0.0.1', port: 50003, log: (m) => logs.push(m), enableTxAudio: true, txSampleRate: 48000 });
    a.connected = true;
    a.socket = {};
    a._sendTracked = () => {};
    const sent = []; // true = silence frame
    const origSend = a._sendVoiceFrame.bind(a);
    a._sendVoiceFrame = (frame, ch) => { sent.push(frame.every((v) => v === 0)); return origSend(frame, ch); };
    const pump = () => { if (a._voiceTxTimer) { clearTimeout(a._voiceTxTimer); a._voiceTxTimer = null; } a._voiceTxPump(); };

    a.startVoiceTx();
    if (a._voiceTxTimer) { clearTimeout(a._voiceTxTimer); a._voiceTxTimer = null; }
    const startMs = now;
    let chunks = 0, nextChunk = now;
    const chunk = new Float32Array(960).fill(0.25);
    // Hold PTT for 2 s; a 20 ms chunk arrives every 32 ms (62.5% of real time).
    while (now - startMs < 2000) {
      now += 1;
      if (now >= nextChunk) { a.pushVoiceChunk(chunk); chunks++; nextChunk += 32; }
      if ((now - startMs) % 20 === 0) pump();
    }
    a.stopVoiceTx();
    for (let i = 0; i < 400 && a._voiceTxActive; i++) { now += 20; pump(); }
    assert.ok(!a._voiceTxActive, 'the over drained and stopped');

    const fill = sent.filter(Boolean).length;
    const audio = sent.length - fill;
    assert.ok(fill > 0 && audio > 0, `fill ${fill} audio ${audio}`);
    assert.strictEqual(a._voiceTxSamplesSent, sent.length * 960, 'every frame sent is counted once');
    const lines = logs.filter((m) => /voice TX fill \(#1177\)/.test(m));
    assert.strictEqual(lines.length, 1, 'one line per over');
    const line = lines[0];
    assert.ok(line.includes(`${audio} audio frames, ${fill} silence-fill frames`), line);
    assert.ok(line.includes(`audio in: ${chunks} chunks over 2.00 s held`), line);
    const pct = Number((line.match(/= (\d+)% of real time/) || [])[1]);
    assert.ok(pct >= 60 && pct <= 66, line);
    assert.ok(/samples dropped on overflow/.test(line), line);
    // It comes after the existing stop line, and the counters are gone.
    const stopIdx = logs.findIndex((m) => /voice TX stopped \(done\)/.test(m));
    assert.ok(stopIdx >= 0 && logs.indexOf(line) === stopIdx + 1, 'right after the stop line');
    assert.strictEqual(a._voiceTxStats, null);
  } finally {
    Date.now = realNow;
  }
});

test('the counters are diagnostic only: the pump and the senders never read them', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'rsba1-transport.js'), 'utf8');
  const reads = src.split('\n').filter((l) => /_voiceTxStats/.test(l));
  for (const l of reads) {
    const t = l.trim();
    const ok = /^this\._voiceTxStats = /.test(t)
      || /^const stats\s+= this\._voiceTxStats;/.test(t)
      || /^const stats = this\._voiceTxStats;/.test(t)
      || /^if \(this\._voiceTxStats\) this\._voiceTxStats\.(fillFrames|audioFrames)\+\+;$/.test(t)
      || /^if \(this\._voiceTxStats && !this\._voiceTxStats\.releasedMs\) this\._voiceTxStats\.releasedMs = Date\.now\(\);$/.test(t);
    assert.ok(ok, 'unexpected use of the counters: ' + t);
  }
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
