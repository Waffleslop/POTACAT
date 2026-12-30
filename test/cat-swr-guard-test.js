'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const { readMainProcess } = require('./_src');
const guard = require('../lib/cat-swr-guard');
const { newRigRecord } = require('../lib/rig-record');
const { getModelList } = require('../lib/rig-models');

const rig = (type = 'icom', limit = 2.5) => newRigRecord({
  catTarget: { type }, catSwrGuard: { enabled: true, limit },
});

test('guard is opt-in per rig, independent of Flex and TCI', () => {
  assert.deepEqual(guard.config({ catTarget: { type: 'icom' } }), { enabled: false, limit: 2.5 });
  for (const type of ['none', 'tci', 'dxlab-commander', 'k4-network']) {
    assert.equal(guard.tripReading(rig(type), 200, true), null);
  }
  assert.equal(guard.tripReading({ ...rig('tcp'), flexApiHost: 'radio' }, 200, true), null);
  for (const type of ['serial', 'icom', 'civ-tcp', 'icom-network', 'yaesu-lan', 'rigctld', 'rigctldnet', 'flrig', 'tcp']) {
    assert.deepEqual(guard.tripReading(rig(type), 120, true), { swr: 3, limit: 2.5 });
  }
});

test('all supported limits trip strictly above, including the first wire step', () => {
  for (let i = 15; i <= 50; i++) {
    const radio = rig('serial', i / 10);
    const wire = (i - 10) * 6;
    assert.equal(guard.tripReading(radio, wire, true), null);
    assert.equal(guard.tripReading(radio, wire + 1, true).limit, i / 10);
  }
  for (const sample of [null, '160', undefined, NaN, Infinity, -1, 0, 256]) {
    assert.equal(guard.tripReading(rig(), sample, true), null);
  }
  assert.equal(guard.config(rig('icom', 100)).limit, 2.5);
  assert.match(guard.message(1 + 91 / 60, 2.5), /2.52:1 exceeded the 2.5:1/);
});

test('editor handles saved settings, unsupported links, invalid values and a new rig', () => {
  const row = {}, field = { reportValidity() { this.warned = true; } };
  const box = { addEventListener(_, cb) { this.change = cb; } };
  const elements = { 'rig-cat-swr': row, 'set-cat-swr-guard': box, 'set-cat-swr-limit': field };
  const editor = guard.editor({ getElementById: id => elements[id] });
  editor.show('serialcat', 'TS-2000', getModelList());
  assert.equal(row.hidden, true);
  editor.show('icom');
  editor.load(rig('icom', 2.1));
  assert.equal(field.value, '2.1');
  assert.equal(field.disabled, false);
  field.valueAsNumber = 5.5;
  assert.equal(editor.read(), null);
  assert.ok(field.warned);
  field.valueAsNumber = 2.8;
  assert.deepEqual(editor.read(), { enabled: true, limit: 2.8 });
  editor.show('flex');
  assert.equal(editor.read(), undefined);
  editor.show('hamlib');
  editor.load(null);
  assert.equal(box.checked, false);
  assert.equal(field.value, '2.5');
  assert.equal(field.disabled, true);
  box.checked = true;
  box.change();
  assert.equal(field.disabled, false);
});

// Run the real meter listener, latch, announcements and emergency stop against
// a fake radio and windows. No audio, network or transmitter is involved.
const source = readMainProcess();
function body(name) {
  const at = source.indexOf('function ' + name + '(');
  assert.ok(at >= 0, name);
  return source.slice(at, source.indexOf('\n}', at) + 2);
}
function station() {
  const log = [];
  const record = name => (...args) => log.push([name, ...args]);
  const windowFor = name => ({ isDestroyed: () => false, webContents: { send: record(name) } });
  const cat = Object.assign(new EventEmitter(), {
    connected: true, setTransmit: record('key'), _transport: { setPin: record('line') },
  });
  const ctx = vm.createContext({
    cat, log, CatSwrGuard: guard, settings: { catTarget: { ptt: 'rts' }, audioSource: 'icom-network' },
    _swrTripped: false, _catTripLimit: null, _currentFreqHz: 0, _externalAtuActive: false,
    _remoteTxState: false, _activeRigForMeters: () => rig(), isRemoteMode: () => false,
    noteMeterSeen() {}, aprsWinMeter() {}, sendCatLog: record('log'), js8PushStatus() {},
    win: windowFor('main'), vfoPopoutWin: windowFor('vfo'), jtcatPopoutWin: windowFor('jtcat'),
    sstvPopoutWin: null, js8PopoutWin: null, winlinkPopoutWin: null,
    remoteServer: { running: true, _pttActive: true, sendToClient: record('remote'), forcePttRelease: record('remoteOff') },
    handleRemotePtt: record('ptt'), jtcatHaltTxNow: record('halt'), sstvHaltTxNow: record('sstv'),
    jtcatTuneState: { active: false }, winlinkSessionActive: () => true, winlinkAbortSession: record('mail'),
    winlinkListenTxFault: record('listener'), aprsRfAbort: record('aprs'), mercuryClient: { abort: record('modem') },
    smartSdr: null, forceReleaseIcomNetworkTx: record('lan'), pushSstvRigState() {}, pushVfoSwrState() {},
  });
  vm.runInContext(['checkCatSwr', 'sendCatSwr', 'tripSwrGuard', 'stopStationTx', 'swrGuardAnnounce',
    'swrGuardStatePayload', 'clearSwrTrip', 'swrGuardMax'].map(body).join('\n'), ctx);
  cat.on('swr', ctx.sendCatSwr);
  return ctx;
}

test('ignore receive, external ATU, disconnected or replaced radio, and remote meter replay', () => {
  const s = station();
  s.cat.emit('swr', 140);
  s._remoteTxState = true;
  s._externalAtuActive = true;
  s.cat.emit('swr', 140);
  s._externalAtuActive = false;
  s.cat.connected = false;
  s.cat.emit('swr', 140);
  s.cat.connected = true;
  s.sendCatSwr(140);
  s.sendCatSwr.call(new EventEmitter(), 140);
  assert.equal(s._swrTripped, false);
});

test('remote voice and CAT PTT stop on one high sample, stay latched and explain the trip', () => {
  for (const voice of [true, false]) {
    const s = station();
    s._remoteTxState = voice;
    s.cat._pttCommanded = !voice;
    s.cat.emit('swr', 90);
    assert.equal(s._swrTripped, false);
    s.cat.emit('swr', 120);
    assert.equal(s._swrTripped, true);
    s.cat.emit('swr', 140);
    const state = s.swrGuardStatePayload();
    assert.equal(state.limit, 2.5);
    assert.equal(state.swr, 3);
    assert.match(state.message, /TX halted.*3.0:1.*2.5:1.*Override/);
    for (const name of ['key', 'ptt', 'remoteOff', 'line', 'lan', 'halt', 'sstv', 'modem', 'aprs', 'mail', 'listener']) {
      assert.equal(s.log.filter(e => e[0] === name).length, 1, name);
    }
    assert.ok(s.log.some(([kind, value]) => kind === 'key' && value === false));
    assert.ok(s.log.some(([kind, value]) => kind === 'line' && value.rts === false));
    assert.ok(s.log.some(([kind, data]) => kind === 'remote' && data.reason === state.message));
    assert.ok(s.log.some(([kind, event, data]) => kind === 'main' && event === 'app-notice' && data.message === state.message));
    s.clearSwrTrip('operator override');
    assert.equal(s.swrGuardStatePayload().tripped, false);
    s.cat.emit('swr', 91);
    assert.equal(s._swrTripped, true);
  }
});

test('decoded CI-V, RM and flrig samples trip through the same CAT listener', () => {
  const { CivCodec } = require('../lib/codecs/civ-codec');
  const { KenwoodCodec } = require('../lib/codecs/kenwood-codec');
  const { swrFromRatio } = require('../lib/codecs/flrig-codec');
  const { RIG_MODELS } = require('../lib/rig-models');
  for (const [model, Codec, bytes] of [
    ['IC-7300', CivCodec, Buffer.from('fefee09415120120fd', 'hex')],
    ['TS-590S/SG', KenwoodCodec, Buffer.from('RM10025;')],
    ['FT-710', KenwoodCodec, Buffer.from('RM6200000;')],
    ['K3/K3S', KenwoodCodec, Buffer.from('RM1120;')],
  ]) {
    const s = station();
    s._activeRigForMeters = () => rig(Codec === CivCodec ? 'icom' : 'serial');
    s.cat._pttCommanded = true;
    const codec = new Codec(RIG_MODELS[model], () => {});
    codec.on('swr', value => s.cat.emit('swr', value));
    codec.onData(bytes);
    assert.equal(s._swrTripped, true, model);
  }
  assert.equal(guard.tripReading(rig('flrig'), swrFromRatio('3.4'), true).swr, 3.4);
});

test('another phone press while latched is released before LAN audio or a positive PTT acknowledgement', () => {
  const s = station();
  s._remoteTxState = true;
  s.cat.emit('swr', 120);
  s.log.length = 0;
  Object.assign(s, { _echoTxOutputBlocked: false, noteRemoteTxPress() {}, tciRigTarget: () => false,
    txAtQuit: { closing: false }, _externalAtuActive: false });
  s.remoteServer.on = (event, listener) => { s.press = listener; };
  const at = source.indexOf("remoteServer.on('ptt', ({ state }) => {");
  assert.ok(at > 0);
  vm.runInContext(source.slice(at, source.indexOf('\n  });', at) + 6), s);
  s.press({ state: true });
  assert.equal(s.log[0][0], 'remoteOff');
  assert.equal(s.log[0][1], s._swrTripMessage);
  assert.ok(s.log.some(([kind, data]) => kind === 'remote' && data.type === 'ptt-applied' && data.state === false));
  vm.runInContext(body('gatedSetTransmit'), s);
  assert.equal(s.gatedSetTransmit(true, 'DATA'), false);
  assert.ok(!s.log.some(([kind]) => kind === 'key'));
});
