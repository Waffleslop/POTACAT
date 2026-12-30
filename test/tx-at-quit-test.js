#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// #1446: closing POTACAT while a radio is keyed. The release goes out, the
// link confirms it, then POTACAT closes. The rigctld case runs the REAL
// bundled rigctld, in front of a radio that takes 250 ms to answer.
// Run: node test/tx-at-quit-test.js
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { createTxAtQuit, createPinState, rigctldReleasePending, WAIT_MS } = require('../lib/tx-at-quit');
const { RigctldCodec } = require('../lib/codecs/rigctld-codec');
const { createRigctldServer } = require('../lib/rigctld-server');

let passed = 0, failed = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A closing POTACAT: `links` are the unconfirmed ones, `keyed` what release() finds. */
function app({ keyed = false, links = [] } = {}) {
  const s = { keyed, links, order: [], logs: [], warned: null };
  s.q = createTxAtQuit({
    release: () => { const k = s.keyed; s.keyed = false; if (k) s.order.push('release'); return k; },
    unconfirmed: () => s.links,
    log: (l) => s.logs.push(l),
    warn: (l) => { s.warned = l; },
  });
  s.close = () => new Promise((r) => { const t0 = Date.now(); s.held = s.q.hold(() => { s.order.push('close'); r(Date.now() - t0); }); if (!s.held) r(0); });
  return s;
}

t('nothing keyed: closing is not held up at all', () => {
  const s = app();
  assert.strictEqual(s.q.hold(() => { throw new Error('must not run'); }), false);
  let ran = false; s.q.before(() => { ran = true; });
  assert.ok(ran, 'before() runs at once');
  assert.deepStrictEqual(s.logs, []);
});
t('keyed: released first, closed only when the link has confirmed', async () => {
  const s = app({ keyed: true, links: ['rigctld'] });
  setTimeout(() => { s.order.push('confirmed'); s.links = []; }, 300);
  const ms = await s.close();
  assert.deepStrictEqual(s.order, ['release', 'confirmed', 'close']);
  assert.ok(ms < WAIT_MS, `${ms} ms`);
  assert.strictEqual(s.q.hold(() => {}), false, 'the second pass goes straight through');
  assert.strictEqual(s.warned, null);
});
t('a release sent just before closing is waited for too', async () => {
  const s = app({ links: ['the sound-card PTT'] });
  setTimeout(() => { s.links = []; }, 200);
  await s.close();
  assert.strictEqual(s.held, true);
});
t('no answer: closing goes on after the limit, says so once, and does not wait again', async () => {
  const s = app({ keyed: true, links: ['rigctld'] });
  const ms = await s.close();
  assert.ok(ms >= WAIT_MS && ms < WAIT_MS + 700, `${ms} ms`);
  assert.deepStrictEqual(s.warned, ['rigctld']);
  assert.match(s.logs.join('\n'), /may still be transmitting/);
  assert.strictEqual(s.q.hold(() => {}), false);
});
t('while it waits, a second close is held and nothing may key', async () => {
  const s = app({ keyed: true });
  const p = s.close();
  assert.strictEqual(s.q.closing, true);
  assert.strictEqual(s.q.hold(() => { s.order.push('twice'); }), true);
  await p;
  assert.deepStrictEqual(s.order, ['release', 'close']);
});
t('the sound card\'s pin: keyed until the window says it is off', () => {
  const p = createPinState();
  assert.strictEqual(p.mayBeKeyed(), false, 'never used');
  p.sent(true); p.result({ ok: true, state: true });
  assert.strictEqual(p.mayBeKeyed(), true);
  p.sent(false);
  assert.strictEqual(p.mayBeKeyed(), true, 'sent is not done');
  p.result({ ok: true, state: true });
  assert.strictEqual(p.mayBeKeyed(), true, 'a late answer to the key-down is not the release');
  const lost = { ok: false, state: false, error: 'write failed' };
  assert.strictEqual(p.needsRelease(), false, 'on its way');
  p.result(lost);
  assert.strictEqual(p.mayBeKeyed(), true);
  assert.strictEqual(p.needsRelease(), true, 'sent again');
  p.result({ ok: true, state: false });
  assert.strictEqual(p.mayBeKeyed(), false);
  p.sent(false); p.result({ ok: false, state: false, error: 'no CM108/CM119 USB sound card found' });
  assert.strictEqual(p.mayBeKeyed(), false, 'an unplugged card holds nothing');
});
/** main/tx-at-quit.js itself, with a window that answers as told and Electron's dialog stubbed. */
function wiring({ answer, cat = null, keyed = false }) {
  const Module = require('module');
  const load = Module._load;
  const w = { sent: [], logs: [], dialogs: 0 };
  Module._load = function (id, ...rest) { return id === 'electron' ? { dialog: { showMessageBox: async () => { w.dialogs++; } } } : load.call(this, id, ...rest); };
  try {
    delete require.cache[require.resolve('../main/tx-at-quit')];
    const win = { isDestroyed: () => false, webContents: { send: (_c, m) => { w.sent.push(m.state); const r = answer(m, w.sent.length); if (r) setTimeout(() => w.api.cm108PttAnswered(r), 10); } } };
    w.api = require('../main/tx-at-quit')({ getWin: () => win, getCat: () => cat, isRemoteMode: () => false, sendCatLog: (l) => w.logs.push(l), HEADLESS: false, release: () => keyed });
  } finally { Module._load = load; }
  w.close = () => new Promise((r) => w.api.txAtQuit.before(r));
  return w;
}
const PIN = { type: 'none', ptt: 'cm108', gpio: 3 };
t('a sound-card release that failed before the close is sent again, until it works', async () => {
  const w = wiring({ answer: (m, n) => ({ ok: m.state || n >= 4, state: m.state, error: 'write failed' }) });
  w.api.cm108Ptt(true, PIN); w.api.cm108Ptt(false, PIN);
  await wait(50);
  await w.close();
  assert.deepStrictEqual(w.sent, [true, false, false, false], 'on, off (failed), and off again twice');
  assert.strictEqual(w.dialogs, 0);
});
t('a pin left on with nothing else keyed is let go', async () => {
  const w = wiring({ answer: (m) => ({ ok: true, state: m.state }) });
  w.api.cm108Ptt(true, PIN);
  await wait(50);
  await w.close();
  assert.deepStrictEqual(w.sent, [true, false]);
});
t('rigctld refuses the release: sent again, and said when it never works', async () => {
  for (const [good, dialogs] of [[3, 0], [99, 1]]) {
    let n = 0;
    const codec = new RigctldCodec({ brand: 'Hamlib' }, () => { n++; setTimeout(() => codec._parseLine(n >= good ? 'RPRT 0' : 'RPRT -5'), 5); });
    const w = wiring({ keyed: true, answer: () => null, cat: { connected: true, _codec: codec, setTransmit: (on) => codec.setTransmit(on) } });
    codec._pttOn = true; // keyed by an earlier, accepted T 1
    codec.setTransmit(false);
    await wait(30);
    assert.strictEqual(codec.pttReleasePending(), true, 'an error is not a release');
    await w.close();
    assert.strictEqual(w.dialogs, dialogs);
    assert.strictEqual(codec.pttReleasePending(), good === 99);
  }
  // [the reply to the key-down, the reply to the release, may still be keyed]
  for (const [on, off, keyed] of [['RPRT 0', 'RPRT -5', true], ['RPRT 0', 'RPRT 0', false], ['RPRT -5', 'RPRT -5', true],
    ['RPRT -4', 'RPRT -4', false], ['RPRT -1', 'RPRT -1', false], ['RPRT -11', 'RPRT -11', false], [null, 'RPRT -5', false]]) {
    const c = new RigctldCodec({ brand: 'Hamlib' }, () => {});
    if (on) { c.setTransmit(true); c._parseLine(on); }
    c.setTransmit(false); c._parseLine(off);
    assert.strictEqual(c.pttReleasePending(), keyed, `${on} then ${off}`);
  }
  const quick = new RigctldCodec({ brand: 'Hamlib' }, () => {});
  for (const on of [true, false, true]) quick.setTransmit(on);
  for (let i = 0; i < 3; i++) quick._parseLine('RPRT 0');
  quick.setTransmit(false); quick._parseLine('RPRT -5');
  assert.strictEqual(quick.pttReleasePending(), true, 'keyed again before the first release was answered');
  const none = new RigctldCodec({ brand: 'Hamlib' }, () => {});
  none.setTransmit(false); none._parseLine('RPRT -11');
  assert.strictEqual(none.pttReleasePending(), false, 'a server that cannot key holds nothing');
});
t('rigctld: a T 0 is pending until its own reply', () => {
  const c = new RigctldCodec({ brand: 'Hamlib' }, () => {});
  c.setTransmit(true); c._parseLine('RPRT 0');
  assert.strictEqual(rigctldReleasePending(c), false);
  c.getFrequency(); c.setTransmit(false);
  assert.strictEqual(rigctldReleasePending(c), true);
  c._parseLine('14074000');
  assert.strictEqual(rigctldReleasePending(c), true, 'the frequency reply is not the answer');
  c._parseLine('RPRT 0');
  assert.strictEqual(rigctldReleasePending(c), false);
  assert.strictEqual(rigctldReleasePending({}), false, 'another codec');
});

/** The real rigctld in front of a radio that takes 250 ms over a PTT command. */
async function realRigctld(waitForIt) {
  const bin = path.join(__dirname, '..', 'assets', 'hamlib', process.platform === 'win32' ? 'rigctld.exe' : 'rigctld');
  if (!fs.existsSync(bin)) return null;
  let ptt = false;
  const shim = createRigctldServer({ getFreqHz: () => 14074000, setFreqHz: () => true, getPtt: () => ptt, setPtt: (on) => { ptt = on; return true; } }, { host: '127.0.0.1' });
  const shimPort = await shim.listen(0);
  // The slow radio: a command waits here first. When rigctld is gone its command is too.
  const slow = net.createServer((c) => {
    const up = net.connect(shimPort, '127.0.0.1');
    c.on('data', (d) => { const go = () => { if (!c.destroyed) up.write(d); }; if (/T /.test(String(d))) setTimeout(go, 250); else go(); });
    up.on('data', (d) => { if (!c.destroyed) c.write(d); });
    c.on('close', () => { c.destroy(); up.destroy(); }); c.on('error', () => {}); up.on('error', () => {});
  });
  await new Promise((r) => slow.listen(0, '127.0.0.1', r));
  const port = await new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const proc = spawn(bin, ['-m', '2', '-r', `127.0.0.1:${slow.address().port}`, '-T', '127.0.0.1', '-t', String(port)], { stdio: 'ignore', windowsHide: true });
  let sock = null;
  try {
    for (let i = 0; i < 60 && !sock; i++) {
      await wait(100);
      sock = await new Promise((r) => { const s = net.connect(port, '127.0.0.1'); s.once('connect', () => r(s)); s.once('error', () => r(null)); });
    }
    assert.ok(sock, 'rigctld came up');
    sock.on('error', () => {});
    const codec = new RigctldCodec({ brand: 'Hamlib' }, (d) => sock.write(d));
    sock.on('data', (d) => String(d).split('\n').filter(Boolean).forEach((l) => codec._parseLine(l)));
    codec.setTransmit(true);
    for (let i = 0; i < 100 && !ptt; i++) await wait(50);
    assert.ok(ptt, 'keyed');
    await wait(400);
    const kill = () => new Promise((r) => { proc.once('exit', r); proc.kill(); });
    if (waitForIt) {
      await new Promise((r) => createTxAtQuit({ release: () => { codec.setTransmit(false); return true; }, unconfirmed: () => (rigctldReleasePending(codec) ? ['rigctld'] : []) }).before(r));
    } else {
      codec.setTransmit(false);
      await wait(20);
    }
    await kill();
    await wait(400);
    return ptt;
  } finally {
    try { proc.kill(); } catch {}
    if (sock) sock.destroy();
    slow.close();
    shim.close && shim.close();
  }
}
t('the real rigctld: stopped at once it leaves the radio keyed; waited for, it does not', async () => {
  const [before, after] = await Promise.all([realRigctld(false), realRigctld(true)]);
  if (before === null) { console.log('       (skipped: no bundled rigctld)'); return; }
  assert.strictEqual(before, true, 'the fault, as it was');
  assert.strictEqual(after, false, 'the radio was let go before rigctld stopped');
});

t('main.js: every way out goes through it, and first', () => {
  const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
  assert.match(main, /win\.on\('close', \(e\) => \{\n\s*if \(txAtQuit\.hold\(/, 'the window\'s X, while the window can still drive the pin');
  assert.match(main, /app\.on\('before-quit', \(e\) => \{\n\s*if \(txAtQuit\.hold\(\(\) => app\.quit\(\)\)\) \{ e\.preventDefault\(\); return; \}/);
  assert.match(main, /\['SIGINT', 'SIGTERM'\]\) process\.on\(sig, \(\) => txAtQuit\.before\(/);
  const relaunch = main.match(/app\.relaunch\(\);\s*app\.exit\(0\)/g) || [];
  const covered = main.match(/txAtQuit\.before\(\(\) => \{ app\.relaunch\(\); app\.exit\(0\); \}\)/g) || [];
  assert.strictEqual(covered.length, relaunch.length, 'a restart too');
  assert.match(main, /if \(state && txAtQuit\.closing\) return false;/);
  assert.match(main, /function gatedSetTransmit\(state, emission\) \{\n\s*if \(state && txAtQuit\.closing\) return false;/, 'FreeDV and the external tuner key here');
  assert.match(main, /txAtQuit\.before\(\(\) => \{[\s\S]{0,900}const stall = setTimeout[\s\S]{0,1200}getAutoUpdater\(\)\.quitAndInstall\(\);/, 'an update too, its 20 s started after the wait');
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ok  ' + name); }
    catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
  }
  console.log(`\nClosing while transmitting: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
