#!/usr/bin/env node
'use strict';
// lib/yaesu-acc-scope.js + lib/yaesu-acc-settings.js: a Yaesu's band scope read
// from its ACC jack by a home-made ESP32-S3 board (#1397). Frames here are
// synthetic, built from the two published descriptions (sources in
// docs/yaesu-acc-scope.md). No capture from a board has been read yet.
// Run: node test/yaesu-acc-scope-test.js
const assert = require('assert');
const { EventEmitter } = require('events');
const { readSrc } = require('./_src');
const path = require('path');
const A = require('../lib/yaesu-acc-scope');
const S = require('../lib/yaesu-acc-settings');
const { newRigRecord } = require('../lib/rig-record');
const { normalizeSettingsSerialPaths } = require('../lib/serial-path');

let pass = 0, fail = 0;
const jobs = [];
function test(name, fn) { jobs.push([name, fn]); }

const STATUS = 'ACC pipe: version 2.0.1, SPI mode 2, frames 120, bytes 491520, cut short 0, not sent 0, DATA1 0, up 5 s, edges/s CS 25 CLOCK 819261 DATA2 147000 DATA1 0';
const DEAD = STATUS.replace('frames 120', 'frames 0').replace(/CS 25 CLOCK 819261 DATA2 147000/, 'CS 0 CLOCK 0 DATA2 0');
/** 850 levels: a floor of 20 with one carrier. */
const line = (at, level = 250) => { const l = new Uint8Array(850).fill(20); l[at] = level; return l; };
const body = (at = 425, o) => A.buildFtdx10Body(line(at), o);

function run(chunks) {
  const p = new A.AccBoardParser();
  const got = { frames: [], status: [], formats: [], p };
  p.on('frame', (f) => got.frames.push(f)); p.on('status', (t) => got.status.push(t)); p.on('format', (f) => got.formats.push(f));
  for (const c of chunks) p.feed(c);
  return got;
}
const split = (buf, n) => { const out = []; for (let i = 0; i < buf.length; i += n) out.push(buf.subarray(i, i + n)); return out; };

// ── the stream ──────────────────────────────────────────────────────────────

test('the MM5AGM header is as its document prints it: YA, type, flags, length and sequence low byte first', () => {
  const p = A.buildPacket('ya', body(), { seq: 0x0102 });
  assert.deepStrictEqual([...p.subarray(0, 8)], [0x59, 0x41, 0x46, 0, 0x00, 0x10, 0x02, 0x01]);
  assert.strictEqual(p.length, 8 + 4096);
});

test('the FTDX10_WF_HUB header is as its document prints it: 66 CC FF, length high byte first, XOR', () => {
  const p = A.buildPacket('hub', Buffer.from([1, 2, 4]));
  assert.deepStrictEqual([...p], [0x66, 0xCC, 0xFF, 0x00, 0x03, 0x07, 1, 2, 4]);
});

for (const fmt of ['ya', 'hub']) {
  test(`${fmt}: found by itself, whatever the chunk size`, () => {
    const stream = Buffer.concat([0, 1, 2, 3].map((i) => A.buildPacket(fmt, body(100 + i), { seq: i })));
    for (const n of [1, 2, 7, 64, 4096, 4103, 100000]) {
      const g = run(split(stream, n));
      assert.strictEqual(g.frames.length, 4, 'chunks of ' + n);
      assert.deepStrictEqual(g.formats, [fmt]);
      assert.ok(g.frames[2].body.equals(body(102)));
      assert.strictEqual(g.p.skipped + g.p.damaged + g.p.missed, 0);
    }
  });

  test(`${fmt}: opened in the middle of a frame, with garbage between frames`, () => {
    const noise = Buffer.from(Array.from({ length: 777 }, (_, i) => (i * 37) & 0xFF));
    const s = Buffer.concat([A.buildPacket(fmt, body(1), { seq: 1 }).subarray(1500), A.buildPacket(fmt, body(2), { seq: 2 }), noise, A.buildPacket(fmt, body(3), { seq: 3 })]);
    const g = run(split(s, 333));
    assert.strictEqual(g.frames.length, 2);
    assert.ok(g.frames[1].body.equals(body(3)));
  });

  test(`${fmt}: bytes lost inside a frame cost that frame, not the next one`, () => {
    const a = A.buildPacket(fmt, body(1), { seq: 1 });
    const torn = Buffer.concat([a.subarray(0, 900), a.subarray(1000)]);
    const g = run([Buffer.concat([torn, A.buildPacket(fmt, body(2), { seq: 2 }), A.buildPacket(fmt, body(3), { seq: 3 })])]);
    assert.strictEqual(g.frames.length, 2);
    assert.ok(g.frames[0].body.equals(body(2)));
    assert.strictEqual(g.p.damaged, 1);
  });

  test(`${fmt}: a header inside the picture does not break the frame`, () => {
    const b = body();
    const other = fmt === 'ya' ? [0x59, 0x41, 0x46, 0, 0, 0x10] : [0x66, 0xCC, 0xFF, 0x10, 0x00, 0x00];
    Buffer.from(other).copy(b, 300);
    const g = run([Buffer.concat([A.buildPacket(fmt, b, { seq: 1 }), A.buildPacket(fmt, b, { seq: 2 })])]);
    assert.strictEqual(g.frames.length, 2);
  });
}

test('hub: a bad checksum is dropped and counted', () => {
  const bad = A.buildPacket('hub', body(5)); bad[1000] ^= 0x10;
  const g = run([bad, A.buildPacket('hub', body(6))]);
  assert.strictEqual(g.frames.length, 1);
  assert.strictEqual(g.p.damaged, 1);
});

test('hub: a short read the firmware forwarded, and a length over its limit, are not frames', () => {
  const long = Buffer.from([0x66, 0xCC, 0xFF, 0xFF, 0xFF, 0]);
  const g = run([A.buildPacket('hub', Buffer.alloc(900, 3)), long, A.buildPacket('hub', body())]);
  assert.strictEqual(g.frames.length, 1);
  assert.strictEqual(g.p.odd, 1);
});

test('ya: a frame flagged cut short is dropped; a sequence gap is counted, across the wrap too', () => {
  const g = run([A.buildPacket('ya', body(), { seq: 65534 }), A.buildPacket('ya', body(), { seq: 65535, flags: 1 }), A.buildPacket('ya', body(), { seq: 1 })]);
  assert.strictEqual(g.frames.length, 2);
  assert.strictEqual(g.p.damaged, 1);
  assert.strictEqual(g.p.missed, 2);
});

test('ya: a frame of another length is a short read once the format is known', () => {
  const g = run([A.buildPacket('ya', body(), { seq: 1 }), A.buildPacket('ya', Buffer.alloc(2000, 9), { seq: 2 }), A.buildPacket('ya', body(), { seq: 3 })]);
  assert.strictEqual(g.frames.length, 2);
  assert.strictEqual(g.p.odd, 1);
  assert.strictEqual(g.p.missed, 0);
});

test('ya: the status line is text, never a frame, and its counts are read', () => {
  const g = run(split(A.buildPacket('ya', Buffer.from(STATUS), { type: 'T' }), 10));
  assert.deepStrictEqual(g.status, [STATUS]);
  const s = A.parseStatus(STATUS);
  assert.deepStrictEqual([s.version, s.mode, s.frames, s.cs, s.clock, s.data], ['2.0.1', 2, 120, 25, 819261, 147000]);
  assert.strictEqual(A.parseStatus('ACC pipe: SPI mode 2, frames 3').cs, null, 'version 1 has no counts');
  assert.strictEqual(A.parseStatus('something else'), null);
});

test('the buffer is bounded: a megabyte of noise and half headers holds at most one packet', () => {
  const p = new A.AccBoardParser();
  let most = 0;
  const chunk = Buffer.alloc(1000);
  for (let i = 0; i < 1000; i++) {
    for (let k = 0; k < chunk.length; k++) chunk[k] = (i * 31 + k * 7) & 0xFF;
    Buffer.from([0x59, 0x41, 0x46, 0, 0xFF, 0x1F]).copy(chunk, 500);
    p.feed(chunk);
    most = Math.max(most, p._buf.length);
  }
  assert.ok(most <= 8192 + 8 + 1000, String(most));
  assert.strictEqual(p.frames, 0);
  assert.ok(p.unread.length <= 400);
});

test('a board that was given the other firmware is found again', () => {
  const g = run([A.buildPacket('hub', body()), Buffer.alloc(A.RELOCK_BYTES + 100, 0xAA), A.buildPacket('ya', body(), { seq: 1 })]);
  assert.deepStrictEqual(g.formats, ['hub', 'ya']);
  assert.strictEqual(g.frames.length, 2);
});

// ── the picture ─────────────────────────────────────────────────────────────

test('levels are inverted, 850 wide, and the ends of the span are the ends of the picture', () => {
  const f = A.decodeRow(body(425), 7);
  assert.strictEqual(f.wf1.length, 850);
  assert.deepStrictEqual([f.seq, f.kind, f.aligned], [7, 0, true]);
  assert.strictEqual(Math.max(...f.wf1), 250);
  assert.strictEqual(Math.min(...f.wf1), 20);
  // Point 425 of the radio's row is the centre; the span is 791 points round it (30..820).
  const at = (p) => { const w = A.decodeRow(body(p)).wf1; const i = w.indexOf(250); return i < 0 ? -1 : (i + w.lastIndexOf(250)) / 2; };
  assert.ok(Math.abs(at(425) - 424.5) <= 1, String(at(425)));
  assert.ok(at(30) <= 1);
  assert.ok(at(820) >= 848);
  assert.strictEqual(at(29), -1, 'outside the span is not drawn');
  assert.strictEqual(at(821), -1);
});

test('a signal lands on the frequency the shared axis gives it (100 kHz span)', () => {
  const Axis = require('../lib/scope-axis');
  const axis = Axis.scopeAxis({ centerHz: 14074000, spanHz: 100000, anchor: 'center' });
  assert.strictEqual(axis.known, true);
  const p = 425 + 200;                                    // MM5AGM: freq = centre + (p - 425) x span / 791
  const want = 14074000 + 200 * 100000 / 791;
  const w = A.decodeRow(body(p)).wf1;
  const x = ((w.indexOf(250) + w.lastIndexOf(250)) / 2 + 0.5) / 850;
  const got = axis.startHz + x * (axis.endHz - axis.startHz);
  assert.ok(Math.abs(got - want) < 150, `${got} against ${want}`);
});

test("the frame's own tuning is read for the log only", () => {
  assert.deepStrictEqual(A.readTuning(body(425, { vfoHz: 7100000, spanCode: 6, placement: 2 })), { layout: 'FTDX10', vfoHz: 7100000, spanHz: 100000, placement: 'fix' });
  assert.strictEqual(A.readTuning(Buffer.alloc(4096)), null);
  assert.ok(/FTDX10 layout, .*CENTER/.test(A.describeFrame({ format: 'hub', body: body() })));
});

// ── the port ────────────────────────────────────────────────────────────────

/** Fake ports and a hand-moved clock. */
function bench({ openErrors = [], tx = () => false, fps = 20 } = {}) {
  let now = 1e6, id = 0;
  const timers = new Map();
  const ports = [];
  class Port extends EventEmitter {
    constructor(o) { super(); this.o = o; this.sets = []; this.writes = 0; this.isOpen = false; this.opening = false; this.closed = 0; ports.push(this); }
    open(cb) { this.opening = true; this.finishOpen = () => { this.opening = false; const e = openErrors.shift(); if (!e) this.isOpen = true; cb(e ? new Error(e) : null); }; if (!Port.hold) this.finishOpen(); }
    set(l, cb) { this.sets.push(l); if (cb) cb(null); }
    write() { this.writes++; }
    close(cb) { this.isOpen = false; this.closed++; if (cb) cb(null); this.emit('close'); }
  }
  const src = new A.AccScopeSource({ port: 'COM7', fps }, {
    createPort: (o) => new Port(o), isTransmitting: tx, now: () => now,
    setTimeout: (fn, ms) => { timers.set(++id, { fn, at: now + ms }); return id; }, clearTimeout: (h) => timers.delete(h),
    setInterval: (fn, ms) => { timers.set(++id, { fn, at: now + ms, every: ms }); return id; }, clearInterval: (h) => timers.delete(h),
  });
  const ev = { frame: [], diag: [], log: [], first: [], waiting: 0 };
  for (const k of ['frame', 'diag', 'log', 'first']) src.on(k, (x) => ev[k].push(x));
  src.on('waiting', () => ev.waiting++);
  const advance = (ms, each) => {
    for (let t = 0; t < ms; t += 20) {
      now += 20;
      if (each) each(t);
      for (const [h, x] of [...timers]) if (timers.has(h) && now >= x.at) { if (x.every) x.at += x.every; else timers.delete(h); x.fn(); }
    }
  };
  return { src, ev, ports, Port, advance, timers, last: () => ports[ports.length - 1] };
}
const tickle = () => new Promise((r) => setImmediate(r));

test('the port opens with DTR and RTS low, without hanging up at close, and nothing is ever written', async () => {
  const b = bench();
  b.src.start(); await tickle();
  const o = b.last().o;
  assert.deepStrictEqual([o.path, o.autoOpen, o.hupcl, o.rtscts], ['COM7', false, false, false]);
  assert.deepStrictEqual(b.last().sets, [{ dtr: false, rts: false }]);
  b.last().emit('data', A.buildPacket('hub', body()));
  await b.src.stop();
  assert.strictEqual(b.last().writes, 0);
  assert.strictEqual(b.last().closed, 1);
  assert.strictEqual(b.timers.size, 0, 'no timer left');
  assert.ok(!/\.write\(/.test(readSrc(path.join(__dirname, '../lib/yaesu-acc-scope.js'))), 'the module has no write call');
});

test('25 frames a second are drawn at the Frame rate setting', async () => {
  const count = async (fps) => {
    const b = bench({ fps }); b.src.start(); await tickle();
    let i = 0;
    b.advance(10000, (t) => { if (t % 40 === 0) b.last().emit('data', A.buildPacket('ya', body(), { seq: i++ })); });
    assert.strictEqual(b.ev.first.length, 1);
    assert.strictEqual(b.ev.diag.length, 0);
    return b.ev.frame.length / 10;
  };
  assert.ok(Math.abs(await count(20) - 20) < 1);
  assert.ok(Math.abs(await count(10) - 10) < 1);
  assert.ok(Math.abs(await count(60) - 25) < 1, 'never more than the board sends');
});

test('unplugged: tried again after 2, 4, 8, 15, then every 30 s, said once; frames start it over', async () => {
  const b = bench({ openErrors: [null, 'Opening COM7: File not found', 'Opening COM7: File not found', 'Opening COM7: File not found', 'Opening COM7: File not found', 'Opening COM7: File not found', 'Opening COM7: File not found'] });
  b.src.start(); await tickle();
  b.last().emit('data', A.buildPacket('hub', body()));
  b.last().isOpen = false; b.last().emit('close', new Error('gone'));
  assert.strictEqual(b.ev.diag[0].key, 'acc-lost');
  const at = []; let n = b.ports.length;
  b.advance(125000, (t) => { if (b.ports.length !== n) { n = b.ports.length; at.push(Math.round(t / 1000)); } if (b.last().isOpen && t % 1000 === 0) b.last().emit('data', A.buildPacket('hub', body())); });
  assert.deepStrictEqual(at.slice(0, 6), [2, 6, 14, 29, 59, 89]);
  assert.strictEqual(b.ev.log.filter((l) => /File not found/.test(l)).length, 1);
  assert.ok(b.last().isOpen, 'back');
  assert.strictEqual(b.src._retryAt, 0);
});

test('a port another program holds, and one that is not there, say so', async () => {
  for (const [m, key] of [['Opening COM7: Access denied', 'acc-port-busy'], ['Error Resource temporarily unavailable Cannot lock port', 'acc-port-busy'],
    ['Error: No such file or directory, cannot open /dev/ttyACM0', 'acc-port-missing'], ['Opening COM7: Unknown error code 31', 'acc-port-error']]) {
    const b = bench({ openErrors: [m] }); b.src.start(); await tickle();
    assert.strictEqual(b.ev.diag[0].key, key, m);
    b.src.stop();
  }
});

test('stop while the port is still opening closes it, and a restart waits for that', async () => {
  const b = bench(); b.Port.hold = true;
  b.src.start(); await tickle();
  let closed = false;
  const p = b.src.stop().then(() => { closed = true; });
  await tickle();
  assert.strictEqual(closed, false);
  b.last().finishOpen(); await p;
  assert.strictEqual(b.last().closed, 1);
  assert.strictEqual(b.last().sets.length, 0);
});

test('no picture: each cause gets its own words', async () => {
  const cases = [
    ['acc-silent', () => null],
    ['acc-radio-quiet', (t) => (t % 5000 === 0 ? A.buildPacket('ya', Buffer.from(DEAD), { type: 'T' }) : null)],
    ['acc-unknown', (t) => (t % 100 === 0 ? Buffer.from([0xAA, 0x55, 1, 2, 3, 4, 5, 6]) : null)],
    ['acc-log-socket', (t) => (t % 1000 === 0 ? Buffer.from('[WiFi] connecting\r\n') : null)],
    ['acc-damaged', (t) => { if (t % 40) return null; const x = A.buildPacket('hub', body()); x[700] ^= 1; return x; }],
  ];
  for (const [key, feed] of cases) {
    const b = bench(); b.src.start(); await tickle();
    b.advance(20000, (t) => { const c = feed(t); if (c) b.last().emit('data', c); });
    assert.deepStrictEqual(b.ev.diag.map((d) => d.key), [key], 'once, and only that');
    assert.strictEqual(b.ports.length, 1, 'the port stays open and the picture can come back');
    b.last().emit('data', A.buildPacket('hub', body()));
    b.src.stop();
  }
  for (const k of ['silent', 'unknown']) assert.ok(/MM5AGM.*SLTPLAN/.test(A.diag(k).detail), 'names what works');
  assert.ok(/DX10 Console/.test(A.diag('unknown').detail));
});

test("no card's key is 'silent': that one shows the SCU-LAN10 button", () => {
  for (const k of ['no-port', 'port-conflict', 'missing', 'busy', 'open-failed', 'lost', 'radio-quiet', 'damaged', 'log-socket', 'unknown', 'silent']) {
    const d = A.diag(k, { port: 'COM7' });
    assert.ok(/^acc-/.test(d.key), k);
    assert.ok(d.headline && d.action && !/undefined/.test(JSON.stringify(d)), k);
  }
});

test('silence is not judged while transmitting, nor just after', async () => {
  let keyed = false;
  const b = bench({ tx: () => keyed }); b.src.start(); await tickle();
  b.last().emit('data', A.buildPacket('ya', body(), { seq: 1 }));
  keyed = true; b.advance(60000); assert.strictEqual(b.ev.diag.length, 0);
  keyed = false; b.advance(9000); assert.strictEqual(b.ev.diag.length, 0);
  b.advance(4000); assert.strictEqual(b.ev.diag[0].key, 'acc-radio-quiet');
});

// ── settings ────────────────────────────────────────────────────────────────

test('off by default, only on the radios with published captures, never beside the SCU-LAN10', () => {
  const on = { enabled: true, port: 'COM7' };
  assert.strictEqual(S.forRig({ model: 'FTDX10' }), null);
  assert.strictEqual(S.forRig(null), null);
  assert.deepStrictEqual(S.forRig({ model: 'FTDX10', accScope: on }), on);
  assert.deepStrictEqual(S.forRig({ model: 'FTDX101MP', accScope: on }), on);
  for (const m of ['FTDX101D', 'FT-710', 'IC-7300', '', undefined]) assert.strictEqual(S.forRig({ model: m, accScope: on }), null, String(m));
  assert.strictEqual(S.forRig({ model: 'FTDX10', accScope: on, catTarget: { type: 'yaesu-lan' } }), null);
  const models = require('../lib/rig-models').RIG_MODELS;
  for (const m of S.MODELS) assert.ok(models[m], m + ' is a model name');
});

test('a rig that never used it stores nothing', () => {
  assert.strictEqual(S.toSave({ enabled: false, port: '' }), undefined);
  assert.deepStrictEqual(S.toSave({ enabled: false, port: ' COM7 ' }), { enabled: false, port: 'COM7' });
  assert.ok(!('accScope' in newRigRecord({ id: 'a' })));
  assert.deepStrictEqual(newRigRecord({ id: 'a', accScope: { enabled: true, port: 'COM7' } }).accScope, { enabled: true, port: 'COM7' });
});

test("the radio's own ports are refused, however they are spelled", () => {
  const key = (port, o) => { const c = S.portConflict(port, { platform: 'win32', ...o }); return c && c.key; };
  assert.strictEqual(key('COM5', { catTarget: { type: 'serial', path: 'COM5' } }), 'cat');
  assert.strictEqual(key('com5', { catTarget: { type: 'rigctld', serialPort: '\\\\.\\COM5' } }), 'cat');
  assert.strictEqual(key('COM6', { catTarget: { type: 'rigctld', serialPort: 'COM5', pttPort: 'COM6' } }), 'ptt');
  assert.strictEqual(key('COM6', { catTarget: { path: 'COM5' }, cwKeyPort: 'COM6' }), 'cwkey');
  assert.strictEqual(key('COM8', { winKeyerPort: 'COM8' }), 'winkeyer');
  assert.strictEqual(key('COM6', { catTarget: { path: 'COM5' }, ports: [{ path: 'COM6', friendlyName: 'Silicon Labs Dual CP2105 USB to UART Bridge: Standard COM Port (COM6)' }] }), 'radio-usb');
  assert.strictEqual(key('COM7', { catTarget: { path: 'COM5' }, cwKeyPort: 'none' }), null);
  assert.strictEqual(key('', { catTarget: {} }), null);
  assert.strictEqual(S.portConflict('/dev/tty.usbserial-1', { platform: 'darwin', catTarget: { path: '/dev/cu.usbserial-1' } }).key, 'cat');
  assert.strictEqual(S.portConflict('/dev/serial/by-id/x', { platform: 'linux', catTarget: { path: '/dev/ttyUSB0' }, resolve: () => '/dev/ttyUSB0' }).key, 'cat');
});

test("the picker puts the board's own USB first and names it", () => {
  const p = S.pickerPorts([{ path: 'COM5', friendlyName: 'CP2105 (COM5)' }, { path: 'COM7', friendlyName: 'USB Serial Device (COM7)', vendorId: '303A' }]);
  assert.deepStrictEqual(p.map((x) => x.path), ['COM7', 'COM5']);
  assert.ok(/^ESP32 board/.test(p[0].friendlyName));
});

test('a typed port name is put right like every other', () => {
  const s = { rigs: [{ id: 'a', accScope: { enabled: true, port: 'com 7' } }] };
  normalizeSettingsSerialPaths(s, 'win32');
  assert.strictEqual(s.rigs[0].accScope.port, 'COM7');
});

// ── the glue ────────────────────────────────────────────────────────────────

const main = readSrc(path.join(__dirname, '../main.js'));
const fn = (sig) => { const i = main.indexOf(sig); assert.ok(i >= 0, sig); return main.slice(i, main.indexOf('\n}\n', i)); };

test('main: a source of its own on the shared path, that never sends CAT and checks the port first', () => {
  assert.ok(/if \(accScopeSettings\(\) && !\(sdr\.enabled && sdr\.preferSdr\)\) return 'yaesu-acc';/.test(fn('function scopeSourceKind() {')));
  assert.ok(/if \(kind === 'yaesu-acc'\) \{ startAccScope\(\); return; \}/.test(fn('function startYaesuScope() {')));
  assert.ok(/if \(accScopeSource\) \{ stopAccScope\(why\); return; \}/.test(fn('function stopYaesuScope(why) {')));
  assert.ok(/if \(!caps\.nativeScope && accScopeSettings\(\)\) caps\.nativeScope = 'yaesu-acc';/.test(fn('function getRigCapabilities(rigType) {')));
  const s = fn('function startAccScope() {');
  assert.ok(s.indexOf('if (refused)') > 0 && s.indexOf('if (refused)') < s.indexOf('new SerialPort'), 'a refused port is never opened');
  assert.ok(/src\.on\('frame', yaesuScopeOnFrame\);/.test(s), 'the same fan-out as every source');
  const all = main.slice(main.indexOf('let accScopeSource = null;'), main.indexOf('function startIcomScope() {'));
  assert.ok(!/sendRaw|setTransmit|EX0|\.write\(/.test(all), 'no CAT write, no PTT');
});

/** The ACC block of main.js, run with stand-ins. */
function glue(rig, extra = {}) {
  const log = [], status = [], frames = [], ports = [];
  let every = null;
  class SerialPort extends EventEmitter {
    constructor(o) { super(); this.path = o.path; ports.push(this); }
    open(cb) { this.isOpen = true; cb(null); }
    set(l, cb) { cb(null); }
    close(cb) { this.isOpen = false; cb(null); }
  }
  const st = { status: 'stopped' };
  const env = {
    YaesuAccScope: A, YaesuAccSettings: S, settings: { rigs: [rig], activeRigId: rig.id, catTarget: rig.catTarget, ...extra },
    process: { platform: 'win32' }, _realSerialPath: (p) => p, yaesuScopeState: st, _currentFreqHz: 14074000,
    sendCatLog: (l) => log.push(l), yaesuScopeSetStatus: (s2, d) => { st.status = s2; status.push(d ? d.key : s2); },
    yaesuScopeTxNow: () => false, yaesuScopeOnFrame: (f) => frames.push(f), sculanScopeReadRadio: () => { env.reads++; }, reads: 0,
    require: () => ({ SerialPort }), setInterval: (f) => { every = f; return 1; }, clearInterval: () => { every = null; },
    isRemoteMode: () => false, yaesuScopeWanted: () => true, stopYaesuScope: () => {}, startYaesuScope: () => { status.push('restart'); },
    cat: { connected: true }, app: { getPath: () => '/ud' }, path, fs: { writeFileSync: (p, b) => log.push(`WROTE ${b.length}`) },
  };
  const block = main.slice(main.indexOf('let accScopeSource = null;'), main.indexOf('function startIcomScope() {'));
  // eslint-disable-next-line no-new-func
  const f = new Function('env', 'let sculanScopeCatDead = 0; const { ' + Object.keys(env).filter((k) => k !== 'reads').join(', ') + ' } = env;\n' + block
    + '\nreturn { startAccScope, stopAccScope, accScopeSettings };')(env);
  return { ...f, env, log, status, frames, ports, tick: () => every && every() };
}

test('main, run: the port opens, a frame reaches the shared fan-out and one is saved; a rig switch lets go of the port', async () => {
  const g = glue({ id: 'a', model: 'FTDX10', catTarget: { type: 'serial', path: 'COM5' }, accScope: { enabled: true, port: 'COM7' } });
  g.startAccScope(); g.startAccScope(); await tickle();
  assert.deepStrictEqual(g.ports.map((p) => p.path), ['COM7']);
  assert.strictEqual(g.env.yaesuScopeState.source, 'yaesu-acc');
  assert.strictEqual(g.env.yaesuScopeState.centerHz, 14074000);
  g.ports[0].emit('data', A.buildPacket('hub', body()));
  assert.strictEqual(g.frames.length, 1);
  assert.ok(g.log.includes('WROTE 4096'));
  g.tick(); assert.strictEqual(g.env.reads, 2, 'span read at the start and again every 2 s');
  g.env.settings.activeRigId = 'other';
  g.tick();
  assert.strictEqual(g.ports[0].isOpen, false);
  assert.deepStrictEqual(g.status.slice(-2), ['stopped', 'restart']);
});

test("main, run: the CAT port, or no port, is never opened, and the card says why", async () => {
  for (const [port, key] of [['COM5', 'acc-port-conflict'], ['', 'acc-no-port']]) {
    const g = glue({ id: 'a', model: 'FTDX10', catTarget: { type: 'serial', path: 'COM5' }, accScope: { enabled: true, port } });
    g.startAccScope(); await tickle();
    assert.strictEqual(g.ports.length, 0);
    assert.deepStrictEqual(g.status, [key]);
  }
  assert.strictEqual(glue({ id: 'a', model: 'FTDX10' }).accScopeSettings(), null, 'a rig without the setting');
});

test('the Band Scope window has no SCU-LAN10 row for it, and keeps the sweep speed', () => {
  const s = readSrc(path.join(__dirname, '../renderer/scope-popout.js'));
  assert.ok(/const notYaesu = !yaesuSource && !accBoard && /.test(s), 'keeps the sweep speed');
  assert.ok(/state\.source === 'sculan10' \|\| accBoard\) \? 'none'/.test(s), 'no SCU-LAN10 row');
});

test('the rig editor says which firmware works, that it is unofficial, and checks the port before saving', () => {
  const html = readSrc(path.join(__dirname, '../renderer/index.html'));
  const box = html.slice(html.indexOf('id="rig-acc-scope"'), html.indexOf('id="rig-sdr-scope"'));
  for (const w of ['MM5AGM', 'SLTPLAN', 'DX10 Console', 'not a Yaesu product']) assert.ok(box.includes(w), w);
  assert.ok(!/https?:/.test(box), 'no link to firmware');
  const app = readSrc(path.join(__dirname, '../renderer/app.js'));
  const save = app.slice(app.indexOf('async function saveRigEditor() {'));
  assert.ok(save.indexOf('accScopePortProblem()') > 0 && save.indexOf('accScopePortProblem()') < save.indexOf('rig.catTarget = catTarget;'));
});

(async () => {
  for (const [name, f] of jobs) {
    try { await f(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
