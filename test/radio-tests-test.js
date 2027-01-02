#!/usr/bin/env node
'use strict';
// main/radio-tests.js, main/hamlib-test.js, main/rig-commands.js and main/rig-lists.js, started with fakes. No port is opened:
// the serial port, the network radios and Hamlib's socket are stand-ins, and the clock runs fast.
const assert = require('assert');
const { EventEmitter } = require('events');
const { ownedValue } = require('../lib/owned-value');

// Stand-ins, put in before the files under test load them.
const fake = { port: null, tcp: null, icom: null, lan: null, flrig: null, commander: null, sock: null, listed: ['COM3'], log: [] };
const put = (name, exports) => { require.cache[require.resolve(name)] = /** @type {any} */ ({ exports }); };
class Port extends EventEmitter {
  constructor(o) { super(); this.o = o; fake.log.push('open ' + o.path + ' ' + o.baudRate + (o.rtscts ? ' rts/cts' : '') + ' stop ' + o.stopBits); }
  open(cb) { setImmediate(() => { const err = fake.port.refuse; cb(err || null); if (!err) this.emit('open'); }); }
  set(l) { fake.log.push('lines ' + JSON.stringify(l)); }
  close() { fake.log.push('close'); }
  write(d) { const r = fake.port.answer(d, this.o); if (r) setImmediate(() => this.emit('data', Buffer.from(r))); }
  static async list() { return fake.listed.map((path) => ({ path })); }
}
put('serialport', { SerialPort: Port });
const link = (key) => class extends EventEmitter {
  connect(o) { fake.log.push(key + ' ' + o.host + ':' + (o.port || o.controlPort || o.basePort)); setImmediate(() => fake[key](this, o)); }
  write(d) { if (this.onWrite) this.onWrite(d); }
  disconnect() { fake.log.push(key + ' closed'); }
};
put('../lib/transport', { ...require('../lib/transport'), TcpTransport: link('tcp') });
put('../lib/rsba1-transport', { ...require('../lib/rsba1-transport'), RsBa1Transport: link('icom') });
put('../lib/sculan10-transport', { ...require('../lib/sculan10-transport'), Sculan10Transport: link('lan') });
put('../lib/flrig-transport', { ...require('../lib/flrig-transport'), probeFlrig: async (at) => { fake.log.push('flrig ' + at.host + ':' + at.port); return fake.flrig; } });
put('../lib/codecs/commander-codec', { ...require('../lib/codecs/commander-codec'), probeCommander: async (at) => { fake.log.push('commander ' + at.host + ':' + at.port); return fake.commander; } });
put('../lib/cat', { ...require('../lib/cat'), listSerialPorts: async () => ['COM3'] });
require('child_process').execFile = /** @type {any} */ ((bin, args, o, cb) => { fake.log.push(bin + ' ' + args); setImmediate(() => cb(fake.execError || null, '  301   Hamlib   Rotor   1.0   Stable   X\n')); });
require('net').createConnection = /** @type {any} */ ((o, ready) => { const s = /** @type {any} */ (new EventEmitter()); fake.log.push('ask ' + o.host + ':' + o.port); s.destroy = () => {}; s.write = (d) => fake.sock(s, d); setImmediate(ready); return s; });

let pass = 0, fail = 0;
const tests = [], test = (name, fn) => tests.push([name, fn]);
const realTimeout = setTimeout;
global.setTimeout = /** @type {any} */ ((fn, ms, ...a) => realTimeout(fn, (ms || 0) / 50, ...a));
const wait = (ms) => new Promise((r) => realTimeout(r, ms));
const owned = (v) => { const o = ownedValue(null); o.set(v); return o; };
const CIV = (body) => Buffer.from([0xFE, 0xFE, 0xE0, 0x94, ...body, 0xFD]);
const CIV_14074 = CIV([0x03, 0x00, 0x40, 0x07, 0x14, 0x00]);

function start(settings = { catTarget: { type: 'serial' } }) {
  const t = { h: {}, settings, lines: [], cat: null, flex: null, saves: 0, errors: '' };
  fake.log = [];
  const ipcMain = { handle: (n, fn) => { assert.ok(!t.h[n], n + ' twice'); t.h[n] = fn; } }, settingsOwner = owned(settings);
  const did = (name, value) => async (...a) => { fake.log.push([name, ...a.filter((x) => typeof x !== 'object')].join(' ')); return value; };
  const shared = { ipcMain, settingsOwner, sendCatLog: (l) => t.lines.push(l), connectCatSafe: (why) => fake.log.push('connect ' + why) };
  require('../main/radio-tests')({ ...shared, waitForSerialPortFree: did('wait', true), resolveCatHostPort: (o, port) => ({ host: o.host || '127.0.0.1', port: o.port || port }), letGoOfRadio: did('let go') }).register();
  require('../main/hamlib-test')({ ...shared, waitForSerialPortFree: did('wait', true), rigctld: { stopLive: did('stop live', t.live = settings.hadLive), startTest: async (spec, port) => { fake.log.push('start ' + spec.rigId + ' ' + port); if (t.noStart) throw new Error('no rigctld'); return t.proc = { exitCode: t.exit === undefined ? null : t.exit }; }, endTest: async (p) => { assert.strictEqual(p, t.proc); await wait(20); fake.log.push('end'); }, errors: () => t.errors } }).register();
  require('../main/rig-commands')({ ...shared, saveSettings: (s) => { assert.strictEqual(s, settings); t.saves++; }, getCat: () => t.cat, getSmartSdr: () => t.flex }).register();
  require('../main/rig-lists')({ ipcMain, sendCatLog: shared.sendCatLog, findRigctld: () => 'rigctld', listRigs: async (p) => { if (t.noRigs) throw new Error('no list'); return [p]; }, hamlibInstallHint: () => 'hint', findRotctld: () => 'rotctld', rotctldInstallHint: () => 'rotor hint' }).register();
  t.ask = async (name, config) => { const r = await t.h[name]({}, config); const before = fake.log.length, said = t.lines.length, back = () => fake.log.slice(before).some((l) => /^connect/.test(l)) || t.lines.slice(said).some((l) => /finished/.test(l));
    for (let i = 0; i < 300 && !back() && !/hamlib|flrig|commander/.test(name); i++) await wait(10); // connected again after the answer
    t.after = fake.log.slice(before); return r; };
  return t;
}

test('a serial radio: let go first, then the port; the saved radio is connected again when the port is free', async () => {
  const t = start(), port = require('../lib/serial-path').normalizeSerialPath('COM Port 3'); // tidied to COM3 on Windows only
  fake.port = { answer: (d) => (String(d) === 'FA;' ? 'FA014074000;' : null) };
  assert.deepStrictEqual(await t.ask('test-serial-cat', { portPath: 'COM Port 3', baudRate: 38400, model: 'FT-710' }), { success: true, frequency: '14.074000' });
  assert.deepStrictEqual(fake.log[0], 'let go serial serial CAT test');
  assert.ok(fake.log[1].startsWith(`open ${port} 38400`), fake.log[1]);
  assert.deepStrictEqual(t.after, [`wait ${port} 3000`, 'connect serial CAT test finished']);
});
test('no answer with RTS low: RTS/CTS is tried, but never where RTS keys the radio, nor after a port that will not open', async () => {
  const model = 'FTDX10', opens = () => fake.log.filter((l) => /^open/.test(l)).length;
  const t = start();
  fake.port = { answer: (d, o) => (o.rtscts ? 'FA014074000;' : null) };
  const r = await t.ask('test-serial-cat', { portPath: 'COM3', model });
  assert.ok(r.success && /RTS\/CTS flow control/.test(r.note), JSON.stringify(r));
  assert.strictEqual(opens(), 2);
  const u = start(), silent = await u.ask('test-serial-cat', { portPath: 'COM3', model, ptt: 'rts' });
  assert.deepStrictEqual([silent.success, opens(), u.lines], [false, 1, [require('../lib/serial-hs-trial').pttRtsSkipLine('COM3')]]);
  const v = start(); fake.port = { refuse: new Error('Access denied'), answer: () => null };
  const no = await v.ask('test-serial-cat', { portPath: 'COM3', model });
  assert.ok(no.success === false && no.portError === true && opens() === 1, JSON.stringify(no));
  assert.strictEqual(v.after.pop(), 'connect serial CAT test finished', 'a failed test connects it again too');
});
test('a radio keyed by DTR or RTS: both lines are put low at every open, and only flow control raises RTS', async () => {
  const lines = () => fake.log.filter((l) => /^lines/.test(l)), low = 'lines {"dtr":false,"rts":false}';
  const t = start();
  fake.port = { answer: () => 'FA014074000;' };
  await t.ask('test-serial-cat', { portPath: 'COM3', dtrOff: true });
  assert.strictEqual(lines()[0], low);
  const u = start();
  fake.port = { answer: (d, o) => (o.rtscts ? 'FA014074000;' : null) };
  await u.ask('test-serial-cat', { portPath: 'COM3', model: 'FTDX10' });
  assert.deepStrictEqual([lines()[0], lines()[1]], [low, 'lines {"dtr":false,"rts":true}']);
  const v = start();
  fake.port = { answer: () => CIV_14074 };
  await v.ask('test-icom-civ', { portPath: 'COM5', civAddress: 0x94 });
  assert.strictEqual(lines()[0], low);
});
test('WSJT-X Mode: the test says so, and the radio is not taken from WSJT-X', async () => {
  const t = start({ enableWsjtx: true, catTarget: { type: 'serial' } });
  fake.port = { answer: () => 'FA014074000;' };
  assert.ok((await t.ask('test-serial-cat', { portPath: 'COM3' })).wsjtxNote);
  assert.ok(!t.after.some((l) => /^connect/.test(l)) && /finished/.test(t.lines.pop()));
  fake.flrig = { ok: true, version: '2', xcvr: 'X', freqHz: 14074000, mode: 'USB' };
  assert.ok(!('wsjtxNote' in await t.ask('test-flrig', {})));
});
test('Icom CI-V: the frequency, a refusal, and silence', async () => {
  const t = start(), ask = () => t.ask('test-icom-civ', { portPath: 'COM5', civAddress: 0x94 });
  fake.port = { answer: (d) => (Buffer.from(d).equals(Buffer.from([0xFE, 0xFE, 0x94, 0xE0, 0x03, 0xFD])) ? CIV_14074 : null) };
  assert.deepStrictEqual(await ask(), { success: true, frequency: '14.074000' });
  assert.deepStrictEqual([fake.log[0], fake.log[1]], ['let go serial Icom CI-V test', 'open COM5 115200 stop 1']);
  assert.deepStrictEqual(t.after, ['wait COM5 3000', 'connect Icom CI-V test finished']);
  fake.port = { answer: () => CIV([0xFA]) };
  assert.match((await ask()).error, /NAK/);
  fake.port = { answer: () => null };
  assert.match((await ask()).error, /No CI-V response/);
});
test('CI-V over TCP: only hangs up, asks, and closes', async () => {
  const t = start();
  fake.tcp = (l) => { l.onWrite = () => setImmediate(() => l.emit('data', CIV_14074)); l.emit('connect'); };
  assert.strictEqual((await t.ask('test-civ-tcp', { host: ' 10.0.0.5 ', port: '4000' })).frequency, '14.074000');
  assert.deepStrictEqual([fake.log.slice(0, 3), t.after], [['let go network CI-V TCP test', 'tcp 10.0.0.5:4000', 'tcp closed'], ['connect CI-V over TCP test finished']]);
  fake.tcp = (l) => l.emit('error', new Error('refused'));
  assert.deepStrictEqual(await t.ask('test-civ-tcp', {}), { success: false, error: 'refused' });
});
test('Yaesu LAN: no address, nothing is touched; else ID and FA, and always logged out', async () => {
  const t = start();
  assert.match((await t.ask('test-yaesu-lan', { host: ' ' })).error, /address first/);
  assert.ok(!fake.log.some((l) => /let go|lan/.test(l)));
  fake.lan = (l) => { l.sessionId = 7; l.onWrite = (d) => { assert.strictEqual(d, 'ID;FA;'); l.emit('data', Buffer.from('ID0800;')); l.emit('data', Buffer.from('FA014074000;')); }; l.emit('log', 'logged in'); l.emit('connect'); };
  const r = await t.ask('test-yaesu-lan', { host: '192.168.49.1', username: 'u', password: 'p' });
  assert.deepStrictEqual([r.success, r.sessionId, r.id, r.frequency, r.logs], [true, 7, '0800', '14.074000', ['logged in']]);
  assert.ok(fake.log.includes('let go lan Yaesu LAN test') && fake.log.includes('lan closed'));
  fake.lan = (l) => l.emit('error', new Error('SCU-LAN10: wrong password'));
  assert.strictEqual((await t.ask('test-yaesu-lan', { host: 'x' })).error, 'wrong password');
});
test('Icom network: the address the radio names is asked first; an error explains itself', async () => {
  const t = start(), asked = [];
  assert.match((await t.ask('test-icom-network', {})).error, /Host\/IP is required/);
  fake.icom = (l) => {
    l.onWrite = (d) => { asked.push(d[2]); if (d[2] === 0xB2) setImmediate(() => l.emit('data', Buffer.from([0xFE, 0xFE, 0xE0, 0xB2, 0x03, 0x00, 0x40, 0x07, 0x14, 0x00, 0xFD]))); };
    l.emit('radio-info', { name: 'IC-7760', civAddress: 0xB2 }); l.emit('connect');
  };
  const r = await t.ask('test-icom-network', { host: 'h', civAddress: 0x94 });
  assert.deepStrictEqual([r.success, r.frequency, r.civAddress, r.radioName, asked[0]], [true, '14.074000', 0xB2, 'IC-7760', 0xB2]);
  assert.ok(fake.log.includes('let go network Icom Network test') && fake.log.includes('icom closed'));
  asked.length = 0;
  fake.icom = (l) => { l.onWrite = (d) => asked.push(d[2]); l.emit('connect'); };
  assert.match((await t.ask('test-icom-network', { host: 'h', civAddress: 0xA4 })).error, /did not answer CI-V frequency probes \(0xA4, 0x00, 0x98/);
  assert.deepStrictEqual([asked[0], asked.length], [0xA4, 24], 'each address twice');
  fake.icom = (l) => l.emit('error', Object.assign(new Error('no such name.'), { code: 'RSBA1_DNS_FAILED' }));
  assert.match((await t.ask('test-icom-network', { host: 'h' })).error, /numeric IPv4/);
});
test('flrig and Commander: one question; the live radio is left alone', async () => {
  const t = start();
  fake.flrig = { ok: true, version: '2', xcvr: 'IC-705', freqHz: 14074000, mode: 'USB', modes: [] };
  assert.match((await t.ask('test-flrig', { host: 'h' })).message, /flrig 2: IC-705, .* USB/);
  fake.flrig = { ok: false, error: 'nobody' };
  assert.deepStrictEqual(await t.ask('test-flrig'), { success: false, error: 'nobody' });
  fake.commander = { ok: true, noRadio: true };
  assert.match((await t.ask('test-commander', {})).error, /it has no radio/);
  fake.commander = { ok: true, freqHz: 14074000, mode: 'USB' };
  assert.strictEqual((await t.ask('test-commander', {})).success, true);
  assert.ok(fake.log.every((l) => /^(flrig|commander) /.test(l)), fake.log.join());
});
test('Hamlib: the live one stops, the test\'s own answers and is ended, and the live one comes back', async () => {
  const t = start({ hadLive: true, catTarget: { type: 'rigctld' } }), ask = () => { fake.log = []; return t.ask('test-hamlib', { rigId: 1035, serialPort: 'COM3' }); };
  fake.sock = (s, d) => { assert.strictEqual(d, 'f\n'); s.emit('data', Buffer.from('14074000\n')); };
  assert.deepStrictEqual(await ask(), { success: true, frequency: '14074000' });
  assert.deepStrictEqual(fake.log, ['stop live', 'wait COM3 4000', 'start 1035 4533', 'ask 127.0.0.1:4533', 'end', 'connect rigctld restore after test']);
  fake.sock = (s) => s.emit('data', Buffer.from('RPRT -5\n'));
  assert.ok(/RPRT -5/.test((await ask()).error) && fake.log.includes('end'));
  t.errors = 'bad port\n'; t.exit = 1;
  assert.ok((await ask()).success === false && !fake.log.some((l) => /^ask/.test(l)) && fake.log.includes('end'));
  t.noStart = true;
  assert.deepStrictEqual([await ask(), fake.log.includes('end'), fake.log.pop()], [{ success: false, error: 'no rigctld' }, false, 'connect rigctld restore after test']);
  const u = start({ enableWsjtx: true, catTarget: { type: 'rigctld' } });
  fake.sock = (s) => s.emit('data', Buffer.from('14074000\n'));
  assert.ok((await u.ask('test-hamlib', { serialPort: 'COM3' })).wsjtxNote);
  assert.ok(!fake.log.some((l) => /^(wait|connect)/.test(l)), 'none was running: none is started');
});
test('the command table: the Flex first, else the radio, else nothing; the operator\'s own command is saved per model', async () => {
  const rig = { id: 'r', model: 'FT-710' }, settings = { rigs: [rig], activeRigId: 'r' }, t = start(settings), did = [];
  const ask = (n, a) => t.h[n]({}, a);
  assert.deepStrictEqual(ask('get-rig-commands'), { commands: [], modelName: null, protocol: null });
  t.cat = { connected: true, protocol: 'kenwood', getCommandTable: () => ['FA;'], applyCommandOverrides: (o) => did.push({ ...o }) };
  assert.deepStrictEqual(ask('get-rig-commands'), { commands: ['FA;'], modelName: 'FT-710', protocol: 'kenwood' });
  t.flex = { connected: true, getCommandTable: () => ['slice'] };
  assert.deepStrictEqual(ask('get-rig-commands'), { commands: ['slice'], modelName: 'FT-710', protocol: 'smartsdr' });
  ask('save-rig-command-override', { key: 'nb', value: 'NB01;' });
  assert.deepStrictEqual([settings.rigCommandOverrides, did, t.saves], [{ 'FT-710': { nb: 'NB01;' } }, [{ nb: 'NB01;' }], 1]);
  ask('save-rig-command-override', { key: 'nb', value: '' }); ask('save-rig-command-override', { key: 5, value: 'x' });
  assert.deepStrictEqual([settings.rigCommandOverrides, t.saves], [{ 'FT-710': {} }, 2]);
  ask('reset-all-rig-commands');
  assert.deepStrictEqual([settings.rigCommandOverrides, t.saves, fake.log], [{}, 3, ['connect command override change']]);
  t.cat = null; ask('reset-all-rig-commands');
  assert.strictEqual(fake.log.length, 1, 'no radio: nothing to connect again');
});
test('the transmit audio input: only the two answers, only on a radio that asks; the radio in use is connected again', () => {
  const T = require('../lib/tx-audio-input'), model = Object.keys(require('../lib/rig-models').RIG_MODELS).find((m) => T.hasChoice(m));
  const rigs = [{ id: 'a', model }, { id: 'b', model }, { id: 'c', model: 'IC-7300' }], t = start({ rigs, activeRigId: 'a' });
  const ask = (rigId, choice) => t.h['set-tx-audio-input']({}, { rigId, choice }).ok;
  assert.ok(model);
  assert.deepStrictEqual([ask('a', 'other'), ask('c', T.REAR), ask('none', T.REAR), t.saves], [false, false, false, 0]);
  assert.deepStrictEqual([ask('b', T.FRONT), fake.log, ask('a', T.REAR), fake.log], [true, fake.log, true, ['connect transmit audio input saved']]);
  assert.deepStrictEqual([rigs[0].txAudioInput, rigs[1].txAudioInput, t.saves], [T.REAR, T.FRONT, 2]);
});
test('the lists: ports, radios and rotors; Hamlib missing is said with what to install', async () => {
  const t = start();
  assert.deepStrictEqual([await t.h['list-ports'](), await t.h['list-rigs']()], [['COM3'], ['rigctld']]);
  const r = await t.h['rotctld-list-models']();
  assert.ok(r.ok && Array.isArray(r.models) && fake.log.includes('rotctld -l'));
  fake.execError = new Error('ENOENT'); t.noRigs = true;
  assert.deepStrictEqual(await t.h['rotctld-list-models'](), { ok: false, error: 'ENOENT', models: [] });
  assert.deepStrictEqual(await t.h['list-rigs'](), []);
  assert.ok(t.lines.some((l) => /rotor hint/.test(l)) && t.lines.some((l) => /hint/.test(l)));
  fake.execError = null;
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message).slice(0, 900)); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
