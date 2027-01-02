#!/usr/bin/env node
'use strict';
// main/sdr-connect.js, main/sdr-listen.js and main/jtcat-websdr.js started together, with stand-ins for the receivers, the
// windows and the phone. No port is opened, and there is no way here to move or key a radio.
const assert = require('assert');
const { EventEmitter } = require('events');
const Module = require('module');
const { ownedValue, ownedValues } = require('../lib/owned-value');

const made = [], told = [], probe = { answer: null };
const client = (kind) => class extends EventEmitter {
  constructor(o) { super(); this.kind = kind; this.o = o; this.did = []; this.connected = false; made.push(this); }
  connect(...a) { this.did.push(['connect', ...a]); }
  attach(...a) { this.did.push(['attach', ...a]); }
  tune(...a) { this.did.push(['tune', ...a]); }
  setAgc(on) { this.did.push(['agc', on]); }
  disconnect() { this.did.push(['disconnect']); const was = this.connected; this.connected = false; if (was) this.emit('disconnected'); }
  up() { this.connected = true; this.emit('connected'); }
};
const fakes = {
  '../lib/kiwisdr': { KiwiSdrClient: client('kiwi') }, '../lib/websdr': { WebSdrClient: client('websdr') },
  '../lib/rtltcp-audio': { RtlTcpAudioClient: client('rtl'), probeRtlTcp: async () => probe.answer },
  '../lib/sdrconnect-client': { probeSdrConnect: async (h, p) => { probe.at = [h, p]; if (probe.refuse) throw new Error('refused'); return { ok: true }; } },
  '../lib/sdrconnect-audio': { SdrConnectAudioClient: client('sdrconnect') },
};
const ipcMain = new EventEmitter(); ipcMain.handle = (n, fn) => { ipcMain.asked = { ...ipcMain.asked, [n]: fn }; };
const electron = { ipcMain, webContents: { getAllWebContents: () => [{ send: (...a) => told.push(['all', ...a]) }] } };
const load = /** @type {any} */ (Module)._load;
/** @type {any} */ (Module)._load = function (id, ...rest) { return id === 'electron' ? electron : fakes[id] || load.call(this, id, ...rest); };

let pass = 0, fail = 0;
const tests = [], test = (name, fn) => tests.push([name, fn]);
const soon = () => new Promise((r) => setImmediate(r));
const HF = [[30e3, 54e6]], KIWI = { host: 'k.example', port: 8073 };
const SDR_LIST = [{ host: 'http://k.example:8073/', label: 'Hill' }, { host: 'pi.local:1234', label: 'Pi' }];

function start(settings = {}) {
  ipcMain.removeAllListeners(); made.length = told.length = 0; probe.answer = null;
  const win = (name) => ({ isDestroyed: () => false, webContents: { send: (...a) => told.push([name, ...a]) } });
  const t = { dial: { hz: 14074000, mode: 'DIGU' }, reach: HF, sdrOnly: false, jtcatHz: 0, freqs: [], lines: [], fed: [], share: null, connect: null };
  const settingsOwner = ownedValue(), serverOwner = ownedValue(), sdrClientOwner = ownedValue(), windows = ownedValues(['main', 'vfo', 'jtcat']);
  const sendCatLog = (l) => t.lines.push(l), dial = () => t.dial;
  const common = { settingsOwner, sdrClientOwner, sendCatLog };
  t.jtcat = require('../main/jtcat-websdr')({ ...common, windows, isJtcatIpAudioReady: (w) => !!w && w === windows.get('jtcat'), audioSafeSend: (wc, ch, f) => wc.send(ch, f.sampleRate),
    engines: () => t.engines || { jtcatManager: { running: true, feedAudio: (id, pcm) => t.fed.push(pcm.length) }, ft8Engine: null }, jtcatDialHz: () => t.jtcatHz });
  t.sdr = require('../main/sdr-listen')({ ...common, serverOwner, windows, sendCatFrequency: (hz) => t.freqs.push(hz), dial,
    rig: { reachNow: () => t.reach, unlistedBand: () => '', name: () => 'IC-7300', sdrOnly: () => t.sdrOnly }, toRemoteAudio: (...a) => told.push(['audio', ...a]) });
  t.link = require('../main/sdr-connect')({ ...common, ipcMain, dial, sdr: t.sdr, jtcat: t.jtcat,
    scope: { shareFor: () => t.share, sdrConnectFor: () => t.connect, rtlTcpFor: (host, port) => ({ host, port, of: 'scope' }) } });
  t.link.register();
  settingsOwner.set({ myCallsign: 'N0CALL', kiwiSdrList: SDR_LIST, ...settings }); // all of these only after the start
  for (const n of ['main', 'vfo', 'jtcat']) windows.set(n, win(n));
  serverOwner.set({ hasClient: () => true, sendToClient: (m) => told.push(['phone', m]) });
  t.open = async (o) => { ipcMain.emit('kiwi-connect', {}, { ...KIWI, ...o }); await soon(); return made[made.length - 1]; };
  t.up = async (o) => { const c = await t.open(o); c.up(); return c; };
  t.to = (who, what) => told.filter((m) => m[0] === who && (who === 'phone' ? m[1].type : m[1]) === what).map((m) => (who === 'phone' ? m[1] : m[2]));
  t.owner = sdrClientOwner;
  return t;
}

test('a KiwiSDR picked by hand: password and https are read from the address, it goes to the dial and is heard at once', async () => {
  const t = start(), c = await t.open({ host: 'pw@https://k.example/' });
  assert.deepStrictEqual([c.kind, c.did], ['kiwi', [['connect', 'k.example', 8073, 'pw', 'N0CALL', { tls: true }]]]);
  assert.ok(!t.lines.join().includes('pw@') && !t.link.isActive() && t.link.tunable() === null);
  c.reach = [[0, 30e6]]; c.up();
  assert.deepStrictEqual(c.did.slice(1), [['tune', 14074, 'usb'], ['agc', true]]);
  const s = { connected: true, host: 'k.example:8073', kind: 'kiwisdr', reach: [[0, 30e6]], rigReach: HF, sdrOnly: false };
  assert.deepStrictEqual([t.to('all', 'kiwi-status'), t.to('phone', 'kiwi-status'), t.to('audio', 'kiwi-active')], [[s], [{ type: 'kiwi-status', ...s }], [true]]);
  assert.deepStrictEqual([t.sdr.listenSdr.live, t.sdr.listenSdr.auto, t.sdr.sdrHoldsDial(), t.link.tunable() === c], [true, false, false, true]);
  assert.deepStrictEqual([t.sdr.displayFreqHz(), t.sdr.displayMode()], [14074000, 'DIGU'], 'a chosen SDR: every readout shows the radio');
  const pcm = new Float32Array([0.5, -0.5]);
  for (let i = 0; i < 10; i++) c.emit('audio', pcm, 12000);
  for (const [who, ch] of [['vfo', 'kiwi-audio'], ['main', 'kiwi-audio'], ['audio', 'kiwi-audio-frame']]) assert.ok(t.to(who, ch).length === 10 && t.to(who, ch)[0].pcm === pcm, who);
  assert.deepStrictEqual(t.to('phone', 'kiwi-audio')[0], { type: 'kiwi-audio', pcm: [0.5, -0.5], sampleRate: 12000 });
  assert.deepStrictEqual([t.lines.filter((l) => /First audio/.test(l)).length, t.lines.filter((l) => /Streaming audio to ECHOCAT/.test(l)).length, t.fed], [1, 1, []]);
  c.emit('smeter', -73);
  assert.deepStrictEqual(t.to('vfo', 'kiwi-smeter'), [-73]);
  ipcMain.emit('kiwi-tune', {}, { freqKhz: 7200, mode: 'PKTLSB' });
  assert.deepStrictEqual(c.did.pop(), ['tune', 7200, 'lsb']);
});
test('each kind of receiver gets its own client, and is tuned before or with the connect', async () => {
  const t = start();
  let c = await t.open({ port: 8901 });
  assert.deepStrictEqual([c.kind, c.did], ['websdr', [['connect', 'k.example', 8901, 14074, 'usb', { callsign: 'N0CALL' }]]]);
  t.dial = { hz: 0, mode: '' };
  assert.deepStrictEqual((await t.open({ port: 8901 })).did[0].slice(3, 5), [7200, 'usb']);
  t.dial = { hz: 7100000, mode: 'LSB' }; probe.answer = { tunerName: 'R820T' };
  c = await t.open({ port: 1234 });
  assert.deepStrictEqual([c.kind, c.o.sdr.of, c.did], ['rtl', 'scope', [['tune', 7100, 'LSB'], ['connect', 'k.example', 1234]]]);
  t.share = { client: 'the scope' };
  c = await t.open({ port: 1234 });
  assert.deepStrictEqual([c.host, c.port, c.did[1]], ['k.example', 1234, ['attach', 'the scope', t.share]]);
  c = await t.open({ port: 5454 });
  assert.deepStrictEqual([c.kind, c.did], ['sdrconnect', [['tune', 7100, 'LSB'], ['connect', 'k.example', 5454]]]);
  t.connect = { kind: 'sdrconnect' };
  c = await t.open({ port: 9000 });
  assert.ok(c.kind === 'sdrconnect' && c.o.sdr === t.connect, 'the address the scope reads');
  c.up();
  assert.strictEqual(t.to('phone', 'kiwi-status').pop().kind, 'sdrconnect');
  await t.open({ host: '' });
  assert.ok(/No host/.test(t.lines.pop()) && t.owner.get() === c, 'no address: the one playing stays');
});
test('another receiver picked while the first is still asked what it is: only the second is connected', async () => {
  const t = start();
  ipcMain.emit('kiwi-connect', {}, { host: 'slow', port: 1234 });
  ipcMain.emit('kiwi-connect', {}, { host: 'quick', port: 8073 });
  await soon();
  assert.deepStrictEqual(made.map((c) => c.did[0][1]), ['quick']);
  const first = made[0]; first.up();
  await t.open({ host: 'next' });
  assert.deepStrictEqual([first.did.pop(), t.sdr.listenSdr.live], [['disconnect'], false]);
});
test('two messages read together: the first receiver is there already, so a second pick or a disconnect closes it', async () => {
  const both = (o, p) => { ipcMain.emit('kiwi-connect', {}, { ...KIWI, ...o }); if (p) ipcMain.emit('kiwi-connect', {}, { ...KIWI, ...p }); else ipcMain.emit('kiwi-disconnect'); };
  for (const first of [{}, { port: 5454 }, { port: 1234 }]) {
    const t = start(); t.share = first.port === 1234 ? { client: 'the scope' } : null;
    both(first, { host: 'second' }); await soon();
    assert.deepStrictEqual([made.length, made[0].did.pop(), t.owner.get() === made[1]], [2, ['disconnect'], true]);
    const u = start(); u.share = t.share;
    both(first); await soon();
    assert.deepStrictEqual([made.length, made[0].did.pop(), u.owner.get()], [1, ['disconnect'], null]);
  }
});
test('what each end leaves behind: the name, who chose it, and who may still tune it', async () => {
  const t = start(), named = () => { told.length = 0; t.sdr.kiwiStatusHint(); return t.to('main', 'kiwi-status')[0].host; };
  let c = await t.up({ tls: true });
  assert.deepStrictEqual([c.did[0][5], named(), t.sdr.listenSdrState().manual], [{ tls: true }, 'k.example:8073', true]);
  c.emit('error', 'busy');
  assert.deepStrictEqual([named(), t.link.isActive()], ['k.example:8073', true], 'an error alone does not end it');
  c.connected = false; assert.strictEqual(t.link.tunable(), null, 'not connected: not tuned');
  c.connected = true; c.disconnect(); assert.strictEqual(named(), undefined);
  c.connected = true; assert.strictEqual(t.link.tunable(), null, 'closed: not tuned');
  c = await t.up(); c.disconnect = () => {}; ipcMain.emit('kiwi-disconnect');
  assert.strictEqual(named(), undefined);
  t.owner.set(c); assert.strictEqual(t.sdr.listenSdrState().manual, false, 'closed in a window: no longer the operator\'s choice');
  c = await t.up(); t.link.close(); t.owner.set(Object.assign(c, { connected: true }));
  assert.strictEqual(t.sdr.listenSdrState().manual, true, 'closed from a device: as it always was');
});
test('with one connected, a tune nobody can hear does not bring up another; the scope\'s own server is not asked again', async () => {
  const t = start(), c = await t.up({ auto: true }); c.reach = [[0, 30e6]];
  probe.answer = { tunerName: 'R820T' };
  assert.deepStrictEqual([t.sdr.listenSdrArbitrate(162550000, 'FM'), made.length], ['none', 1]);
  let asked = 0; const real = fakes['../lib/rtltcp-audio'].probeRtlTcp;
  fakes['../lib/rtltcp-audio'].probeRtlTcp = async () => { asked++; return null; };
  t.share = { client: 'the scope' }; await t.open({ port: 1234 });
  t.share = null; await t.open({ port: 1234 });
  fakes['../lib/rtltcp-audio'].probeRtlTcp = real;
  assert.strictEqual(asked, 1);
});
test('a frequency the radio cannot reach: a listed SDR comes up and takes it; back in range the radio is heard again', async () => {
  const t = start();
  assert.strictEqual(t.sdr.listenSdrArbitrate(14200000, 'USB'), 'rig');
  probe.answer = { tunerName: 'R820T' };
  assert.strictEqual(t.sdr.listenSdrArbitrate(162550000, 'FM'), 'sdr');
  await soon();
  const c = made[0]; c.reach = [[24e6, 1766e6]];
  assert.deepStrictEqual([c.did[1], t.freqs], [['connect', 'pi.local', 1234], []]);
  c.up();
  assert.deepStrictEqual([c.did.pop(), t.freqs], [['tune', 162550, 'fm'], [162550000]]);
  assert.deepStrictEqual(t.to('all', 'kiwi-status').map((m) => [m.connected, m.available]), [[false, true], [true, undefined]], 'there first, then heard');
  assert.ok(t.sdr.sdrHoldsDial() && t.sdr.displayFreqHz() === 162550000 && t.sdr.displayMode() === 'FM' && /the radio stays on/.test(t.lines.pop()));
  assert.deepStrictEqual(t.sdr.listenSdrState(), { connected: true, reach: c.reach, manual: false });
  assert.strictEqual(t.sdr.listenSdrArbitrate(7100000, 'LSB'), 'rig');
  assert.deepStrictEqual([t.sdr.listenSdr.live, t.freqs.pop(), t.link.tunable() === c, t.to('audio', 'kiwi-active')], [false, 14074000, true, [true, false]], 'idle, still connected');
  c.emit('connected');
  assert.ok(!t.sdr.listenSdr.live, 'connected again: the tune that asked for it is done');
  const heard = told.length; c.emit('audio', new Float32Array(4), 12000);
  assert.strictEqual(told.length, heard, 'idle: nobody hears it');
});
test('an SDR the operator chose follows the dial, and the radio tunes too', async () => {
  const t = start(), c = await t.up();
  c.reach = [[0, 30e6]];
  assert.strictEqual(t.sdr.listenSdrArbitrate(7100000, 'LSB'), 'rig');
  assert.ok(t.sdr.listenSdr.live && !t.sdr.listenSdr.auto);
});
test('nothing can hear it: refused on every screen, and no connection is tried', async () => {
  const t = start({ kiwiSdrList: [] });
  assert.strictEqual(t.sdr.listenSdrArbitrate(450000000, 'FM'), 'none');
  const why = t.to('vfo', 'tune-blocked')[0];
  assert.ok(/450\.000/.test(why) && /IC-7300/.test(why) && !made.length);
  assert.deepStrictEqual([t.to('main', 'app-notice'), t.to('phone', 'tune-blocked')], [[{ text: why, kind: 'warn', duration: 12000 }], [{ type: 'tune-blocked', reason: why }]]);
});
test('a receiver that refuses is not asked again by itself, and the operator is told once a minute; by hand it is', async () => {
  const t = start(), ask = () => t.sdr.listenSdrConnectFor(70e6, 'USB', 'x');
  t.reach = [[0, 1]];
  probe.answer = { tunerName: 'R820T' };
  assert.strictEqual(ask(), true); await soon();
  made[0].emit('refused', 'ip_limit=1440,203.0.113.7'); made[0].emit('error', 'closed');
  assert.deepStrictEqual([ask(), ask(), made.length, t.to('main', 'app-notice').length], [false, false, 1, 1]);
  // A tune then says on every screen why that SDR is not used, and does not ask for another (#1591).
  assert.strictEqual(t.sdr.listenSdrArbitrate(70e6, 'USB'), 'none');
  assert.match(t.to('phone', 'tune-blocked').at(-1).reason, /outside IC-7300's range\. .*will not connect to it again by itself/);
  assert.strictEqual(made.length, 1);
  await t.open({ host: 'pi.local', port: 1234 });
  assert.strictEqual(made.length, 2);
  const g = [], u = start(); for (const n of ['noteManual', 'noteFailure', 'noteRefusal', 'noteSuccess']) u.sdr.sdrConnectGuard[n] = () => g.push(n);
  let c = await u.open(); c.emit('error', 'no'); c.emit('disconnected');
  assert.deepStrictEqual(g.splice(0), ['noteManual', 'noteFailure'], 'counted once');
  c = await u.open({ auto: true }); c.up(); c.emit('audio', new Float32Array(1), 12000); c.emit('disconnected'); c.emit('refused', 'time limit');
  assert.deepStrictEqual(g.splice(0), ['noteSuccess', 'noteRefusal'], 'a close after audio is none, a refusal is');
  c = await u.up(); g.length = 0; ipcMain.emit('kiwi-disconnect'); c.emit('error', 'late');
  assert.deepStrictEqual(g, [], 'closed by choice');
});
test('closed in a window here, or from a device: the receiver is let go and the radio is heard', async () => {
  const t = start();
  let c = await t.up();
  ipcMain.emit('kiwi-disconnect');
  assert.deepStrictEqual([c.did.pop(), t.owner.get(), t.link.isActive(), t.sdr.listenSdr.live, t.freqs], [['disconnect'], null, false, false, [14074000]]);
  assert.deepStrictEqual([t.to('all', 'kiwi-status').pop(), t.to('phone', 'kiwi-status').pop(), t.to('audio', 'kiwi-active').pop()], [{ connected: false }, { type: 'kiwi-status', connected: false }, false]);
  assert.strictEqual(t.sdr.listenSdrState(), null);
  c = await t.up(); c.disconnect = () => {}; ipcMain.emit('kiwi-disconnect');
  assert.ok(!t.sdr.listenSdr.live && t.freqs.length === 2, 'also when the receiver never says it closed');
  c = await t.up(); c.disconnect();
  assert.ok(!t.link.isActive() && t.link.tunable() === null, 'it closed by itself');
  c = await t.up(); t.link.close();
  assert.deepStrictEqual([c.did.pop(), t.owner.get(), t.link.isActive()], [['disconnect'], null, false]);
});
test('a failure names the receiver in every window', async () => {
  const t = start(), c = await t.up();
  c.emit('error', 'too busy');
  assert.deepStrictEqual([t.to('all', 'kiwi-status').pop(), t.to('phone', 'kiwi-status').pop()], [{ connected: false, error: 'too busy', host: 'k.example:8073' }, { type: 'kiwi-status', connected: false, error: 'too busy' }]);
  assert.ok(!t.sdr.listenSdr.live && /Error: too busy/.test(t.lines.pop()));
});
test('the radio is off: the SDR takes the tune and every readout; when the radio is back it is not moved', async () => {
  const t = start(), c = await t.up();
  t.sdrOnly = true;
  t.sdr.listenSdrTakeWithoutRig(7100000, 'LSB', 'with the radio off');
  assert.ok(t.sdr.sdrHoldsDial() && t.sdr.displayFreqHz() === 7100000 && t.to('all', 'kiwi-status').pop().sdrOnly === true);
  t.sdr.listenSdrRadioBack();
  assert.deepStrictEqual([c.did.pop(), t.freqs.pop(), t.sdr.listenSdr], [['tune', 14074, 'usb'], 14074000, { live: true, auto: false, hz: 7100000, mode: 'LSB', withoutRig: false }]);
  const n = c.did.length; t.sdr.listenSdrRadioBack();
  assert.strictEqual(c.did.length, n, 'only after a spell without the radio');
  const u = start(); await u.up({ auto: true });
  u.sdr.listenSdrTakeWithoutRig(7100000, 'LSB', 'x'); u.sdr.listenSdrRadioBack();
  assert.ok(!u.sdr.listenSdr.live && u.link.tunable(), 'one that only stood in goes idle');
});
test('JTCAT receiving from the SDR: it goes to JTCAT\'s dial and is decoded, heard or not; otherwise JTCAT never gets it', async () => {
  const t = start({ jtcatRxSource: 'websdr' });
  t.jtcatHz = 7074000;
  const c = await t.up({ auto: true });
  assert.deepStrictEqual(c.did[1], ['tune', 7074, 'usb', { lo: 0.1, hi: 3 }]);
  c.emit('audio', new Float32Array(1200), 12000);
  assert.deepStrictEqual([t.fed.length, t.to('jtcat', 'jtcat-vita49-audio'), t.to('vfo', 'kiwi-audio')], [1, [12000], []], 'idle, and still decoded');
  const old = []; t.engines = { jtcatManager: { running: false }, ft8Engine: { _running: true, feedAudio: (p) => old.push(p) } };
  c.emit('audio', new Float32Array(1200), 12000);
  assert.deepStrictEqual([old.length, t.jtcat.jtcatWebSdrFollowDial(0), t.jtcat.jtcatWebSdrFollowDial(21074, 'x')], [1, false, true]);
  const sizes = []; t.engines = { jtcatManager: { running: true, feedAudio: (id, p) => sizes.push(p.length) } };
  const frame = () => c.emit('audio', new Float32Array(1000), 7119);
  for (let i = 0; i < 7; i++) frame();
  const run = sizes.splice(0);
  c.emit('connected'); for (let i = 0; i < 7; i++) frame();
  assert.deepStrictEqual(sizes, run, 'connected again: a new stream');
  const u = start(); u.jtcatHz = 7074000;
  const d = await u.up(); d.emit('audio', new Float32Array(1200), 12000);
  assert.deepStrictEqual([d.did[1], u.fed, u.jtcat.jtcatWebSdrFollowDial(21074)], [['tune', 14074, 'usb'], [], false]);
});
test('Settings asks whether SDRconnect is there: one question, and a refusal is explained', async () => {
  start();
  const ask = (...a) => ipcMain.asked['sdrconnect-probe']({}, ...a);
  assert.deepStrictEqual([await ask(), probe.at, await ask({ host: ' pi ', port: '6000' }), probe.at], [{ ok: true }, ['127.0.0.1', 5454], { ok: true }, ['pi', 6000]]);
  probe.refuse = true;
  const r = await ask({ host: 'pi' });
  assert.ok(r.ok === false && r.problem && !made.length, JSON.stringify(r));
});
test('what the main window is told at load: an SDR is listed, and its reach', () => {
  const t = start();
  t.sdr.kiwiStatusHint();
  const m = t.to('main', 'kiwi-status')[0];
  assert.ok(m.connected === false && m.available === true && Array.isArray(m.reach));
  const u = start({ kiwiSdrList: [] }); u.sdr.kiwiStatusHint();
  assert.strictEqual(u.to('main', 'kiwi-status')[0].available, false);
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message).slice(0, 1000)); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
