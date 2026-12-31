'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const { readMainProcess } = require('./_src');
const guard = require('../lib/cat-swr-guard');
const { newRigRecord } = require('../lib/rig-record');
const { getModelList, RIG_MODELS } = require('../lib/rig-models');
const { KenwoodCodec } = require('../lib/codecs/kenwood-codec');
const meter = require('../lib/swr-display');

const rig = (type = 'icom', limit = 2.5) => newRigRecord({
  catTarget: { type }, catSwrGuard: { enabled: true, limit },
});
const FT710 = RIG_MODELS['FT-710'];
/** Two of the same reading, two seconds apart, on a fresh watch. */
const twice = (r, wire, more = {}) => {
  const w = guard.createWatch();
  const at = (now) => w.reading({ rig: r, max: guard.maxLimit(r, FT710), wire, keyed: true, now, ...more });
  assert.equal(at(1000), null, 'one reading never trips');
  return at(3000);
};

test('guard is opt-in per rig, independent of Flex and TCI', () => {
  assert.deepEqual(guard.config({ catTarget: { type: 'icom' } }, 5), { enabled: false, limit: 2.5 });
  for (const type of ['none', 'tci', 'dxlab-commander', 'k4-network']) assert.equal(twice(rig(type), 200), null);
  assert.equal(twice({ ...rig('tcp'), flexApiHost: 'radio' }, 200), null);
  for (const type of ['serial', 'icom', 'civ-tcp', 'icom-network', 'yaesu-lan', 'rigctld', 'rigctldnet', 'flrig', 'tcp']) {
    assert.deepEqual(twice(rig(type), 120), { swr: 3, limit: 2.5 }, type);
  }
});

test('all supported limits trip strictly above, including the first wire step', () => {
  for (let i = 15; i <= 50; i++) {
    const radio = rig('serial', i / 10);
    const wire = (i - 10) * 6;
    assert.equal(twice(radio, wire), null);
    assert.equal(twice(radio, wire + 1).limit, i / 10);
  }
  for (const sample of [null, '160', undefined, NaN, Infinity, -1, 0, 256]) assert.equal(twice(rig(), sample), null);
  assert.equal(guard.config(rig('icom', 100), 5).limit, 2.5);
  assert.match(guard.message(1 + 91 / 60, 2.5), /2.52:1 exceeded the 2.5:1/);
});

test('two in a row: a good reading, a tune, another band or a long wait starts again; receive is not a reading', () => {
  const w = guard.createWatch();
  const at = (now, wire, more = {}) => w.reading({ rig: rig(), max: 5, wire, keyed: true, band: '20m', now, ...more });
  assert.equal(at(0, 200), null);
  assert.equal(at(2000, 30), null);          // under the limit
  assert.equal(at(4000, 200), null);
  assert.equal(at(5000, 200, { tuning: true }), null);
  assert.equal(at(6000, 200), null);
  assert.equal(at(8000, 200, { band: '40m' }), null);
  assert.equal(at(50000, 200, { band: '40m' }), null);
  assert.equal(at(51000, 0, { band: '40m', keyed: false }), null); // the rest value on receive
  assert.deepEqual(at(54000, 200, { band: '40m' }), { swr: 1 + 200 / 60, limit: 2.5 }, 'the next short over counts on');
});

test('CW: a reading between elements is not a good reading', () => {
  const w = guard.createWatch();
  const at = (now, wire, cw) => w.reading({ rig: rig(), max: 5, wire, keyed: true, cw, now });
  assert.equal(at(0, 200, true), null);
  assert.equal(at(2000, 0, true), null);
  assert.equal(at(4000, 1, true), null);
  assert.ok(at(6000, 200, true));
  assert.equal(at(8000, 200, false), null);
  assert.equal(at(10000, 0, false), null, 'with a steady carrier 0 is a perfect match');
  assert.equal(at(12000, 200, false), null);
});

test('only limits the radio\'s meter can pass are offered: each codec at full scale', () => {
  for (const [name, model] of Object.entries(RIG_MODELS)) {
    if (model.protocol !== 'kenwood') continue;
    const max = guard.modelMaxLimit(model);
    if (!max) continue;
    const codec = new KenwoodCodec(model, () => {});
    let top = 0;
    codec.on('swr', (v) => { top = Math.max(top, meter.ratio(v, true)); });
    const yaesu = model.brand === 'Yaesu';
    const full = yaesu ? 255 : (model.rmFull || 30);
    codec.onData(Buffer.from(yaesu ? `RM${codec._rmSwr}${full};` : `RM1${String(full).padStart(4, '0')};`));
    assert.ok(top > max, `${name}: full scale reads ${top}, limit up to ${max}`);
    // A measured table ends where the measuring did (TS-480: 3:1); past that is a guess.
    if (!model.rmSwrCal) assert.ok(max === 5 || top - max < 0.2, `${name}: the limit goes as high as the meter does`);
  }
  const max = (n) => guard.modelMaxLimit(RIG_MODELS[n]);
  assert.deepEqual(['TS-480', 'TS-590S/SG', 'FT-710', 'FT-891', 'IC-7300'].map(max), [2.9, 2.9, 5, 5, 5]);
  // No SWR reading, or one that is not SWR (the TS-890S and TS-990S answer ALC there).
  for (const n of ['TS-2000', 'TS-890S', 'TS-990S', 'K3/K3S', 'KX2/KX3', 'QMX', 'FT-857', '(tr)uSDX']) assert.equal(max(n), 0, n);
  const high = { ...rig('serial', 4) };
  assert.deepEqual(guard.config(high, 2.9), { enabled: true, limit: 2.9 }, 'a saved limit out of reach comes down');
  assert.equal(guard.config(high, 0).enabled, false);
});

test('TS-890S and TS-990S: no cutoff through Hamlib or flrig either, however the radio is known', () => {
  const max = (type, more = {}, codec) => guard.maxLimit({ ...rig(type), ...more }, FT710, codec);
  for (const type of ['rigctld', 'rigctldnet', 'flrig']) {
    assert.equal(max(type), 5, type);
    for (const model of ['TS-890S', 'TS-990S']) assert.equal(max(type, { model }), 0, `${type} ${model}`);
    assert.equal(max(type, { model: 'TS-590S/SG' }), 5);
  }
  for (const id of [2039, 2041]) {
    assert.equal(max('rigctld', { catTarget: { type: 'rigctld', rigId: id } }), 0, 'picked in the Hamlib list');
    assert.equal(max('rigctldnet', {}, { _hamlibRigId: id }), 0, 'said by a Hamlib elsewhere');
  }
  assert.equal(max('rigctldnet', {}, { _hamlibRigId: 2037 }), 5);
  for (const _xcvr of ['TS-890S', 'TS990S', 'TS-990']) assert.equal(max('flrig', {}, { _xcvr }), 0, _xcvr);
  assert.equal(max('flrig', {}, { _xcvr: 'TS-590SG' }), 5);

  const row = {}, box = { addEventListener() {} }, list = { value: '', addEventListener(_, cb) { this.change = cb; } };
  const elements = { 'rig-cat-swr': row, 'set-cat-swr-guard': box, 'set-cat-swr-limit': {}, 'cat-swr-range': {}, 'set-rig-model': list };
  const editor = guard.editor({ getElementById: id => elements[id] });
  editor.load({ catTarget: { type: 'rigctld', rigId: 2041 } });
  editor.show('hamlib', '', getModelList());
  assert.equal(row.hidden, true, 'a saved radio, before the Hamlib list has loaded');
  list.value = '3073'; list.change();
  assert.equal(row.hidden, false);
  list.value = '2039';
  assert.equal(editor.read(), undefined, 'the list filled in without a change event');
  editor.show('flrig', 'TS-890S', getModelList());
  assert.equal(row.hidden, true);
  editor.show('flrig', '', getModelList());
  assert.equal(row.hidden, false, 'the Hamlib number counts only for Hamlib');
});

test('the cutoff is on but the radio gives no SWR to trust: said once, when the link has named it', () => {
  // main.js's own notice and its two calls, on a pretend radio
  const line = source.match(/const catSwrWatch = [^\n]*/)[0];
  const onRead = source.match(/noteBandLastFreq\(hz\); (catSwrWatch\.check\([^;]*;)/)[1];
  const onSave = source.match(/clearSwrTrip\('CAT SWR guard disabled'\); (if \(!activeRigChanged\) catSwrWatch\.check\([^;]*;)/)[1];
  const shown = [], logged = [];
  const cat = { connected: true, _codec: { _xcvr: null } };
  let radio = { ...rig('flrig'), id: 'a' };
  const ctx = vm.createContext({ CatSwrGuard: guard, cat, getActiveRigModel: () => FT710, sendCatLog: (m) => logged.push(m),
    win: { isDestroyed: () => false, webContents: { send: (ev, d) => shown.push([ev, d.message]) } }, _activeRigForMeters: () => radio });
  vm.runInContext(line.replace('const ', 'var '), ctx);
  const read = () => vm.runInContext(onRead, ctx);
  const save = (activeRigChanged = false) => { ctx.rigNow = radio; ctx.activeRigChanged = activeRigChanged; vm.runInContext(onSave, ctx); };
  read(); save();
  assert.equal(shown.length, 0, 'the link has not named the radio');
  cat._codec._xcvr = 'TS-890S';
  read(); read(); save();
  const text = 'High SWR cutoff is off for this radio: POTACAT cannot trust its SWR reading over this connection.';
  assert.deepEqual(shown, [['app-notice', text]]);
  assert.deepEqual(logged, ['[SWR] ' + text]);
  radio = { ...radio, catSwrGuard: { enabled: false, limit: 2.5 } }; save(); read();
  assert.equal(shown.length, 1, 'off: nothing to say');
  radio = { ...radio, catSwrGuard: { enabled: true, limit: 2.5 } }; save();
  assert.equal(shown.length, 2, 'turned on again in the rig editor');
  radio = { ...rig('flrig'), id: 'e' }; save(true);
  assert.equal(shown.length, 2, 'another rig chosen: the link is still the old radio\'s');
  radio = { ...rig('rigctldnet'), id: 'b' }; cat._codec = { _hamlibRigId: 2039 }; read();
  assert.equal(shown.length, 3, 'a network Hamlib');
  radio = { ...rig('flrig'), id: 'c' }; cat._codec = { _xcvr: 'IC-7300' }; read();
  radio = { ...rig('tcp'), flexApiHost: 'radio', id: 'd' }; read();
  assert.equal(shown.length, 3, 'a trusted radio, and a Flex, which has its own guard');
});

test('the rig editor says what is and is not covered', () => {
  const html = require('fs').readFileSync(require('path').join(__dirname, '../renderer/index.html'), 'utf8');
  const help = html.slice(html.indexOf('id="cat-swr-help"'), html.indexOf('id="cat-swr-range"'));
  assert.match(help, /Tune tone in JTCAT/);
  assert.match(help, /paddle is covered only with a CW Key Port/);
});

test('editor handles saved settings, unsupported links, invalid values and a new rig', () => {
  const row = {}, range = {}, field = { reportValidity() { this.warned = true; } };
  const box = { addEventListener(_, cb) { this.change = cb; } };
  const elements = { 'rig-cat-swr': row, 'set-cat-swr-guard': box, 'set-cat-swr-limit': field, 'cat-swr-range': range };
  const editor = guard.editor({ getElementById: id => elements[id] });
  editor.show('serialcat', 'TS-2000', getModelList());
  assert.equal(row.hidden, true);
  editor.load(rig('serial', 4));
  editor.show('serialcat', 'TS-480', getModelList());
  assert.equal(row.hidden, false);
  assert.equal(field.max, '2.9');
  assert.equal(field.value, '2.9');
  assert.match(range.textContent, /1.5 to 2.9/);
  field.valueAsNumber = 3;
  assert.equal(editor.read(), null, 'over what the meter reads');
  field.warned = false;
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
    _remoteTxState: false, _cwTxLockoutUntilMs: 0, _cwOwnKeyingNow: () => false, _cwSwrSaidAt: 0, freqToBand: () => '20m',
    catSwrWatch: guard.createWatch(), getActiveRigModel: () => FT710, cancelAllCwSends: record('cw'), stopCwSidetoneCopy() {},
    _activeRigForMeters: () => rig(), isRemoteMode: () => false,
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
    'swrGuardStatePayload', 'clearSwrTrip', 'swrGuardMax', 'cwRefusedBySwr'].map(body).join('\n'), ctx);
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
  for (let i = 0; i < 2; i++) { s.sendCatSwr(140); s.sendCatSwr.call(new EventEmitter(), 140); }
  assert.equal(s._swrTripped, false);
});

test('remote voice and CAT PTT stop on two high samples in a row, stay latched and explain the trip', () => {
  for (const voice of [true, false]) {
    const s = station();
    s._remoteTxState = voice;
    s.cat._pttCommanded = !voice;
    s.cat.emit('swr', 90);
    assert.equal(s._swrTripped, false);
    s.cat.emit('swr', 120);
    assert.equal(s._swrTripped, false, 'one is not enough');
    s.cat.emit('swr', 120);
    assert.equal(s._swrTripped, true);
    s.cat.emit('swr', 140);
    const state = s.swrGuardStatePayload();
    assert.equal(state.limit, 2.5);
    assert.equal(state.swr, 3);
    assert.match(state.message, /TX halted.*3.0:1.*2.5:1.*Override/);
    for (const name of ['cw', 'key', 'ptt', 'remoteOff', 'line', 'lan', 'halt', 'sstv', 'modem', 'aprs', 'mail', 'listener']) {
      assert.equal(s.log.filter(e => e[0] === name).length, 1, name);
    }
    assert.ok(s.log.some(([kind, value]) => kind === 'key' && value === false));
    assert.ok(s.log.some(([kind, value]) => kind === 'line' && value.rts === false));
    assert.ok(s.log.some(([kind, data]) => kind === 'remote' && data.reason === state.message));
    assert.ok(s.log.some(([kind, event, data]) => kind === 'main' && event === 'app-notice' && data.message === state.message));
    s.clearSwrTrip('operator override');
    assert.equal(s.swrGuardStatePayload().tripped, false);
    s.cat.emit('swr', 91);
    s.cat.emit('swr', 91);
    assert.equal(s._swrTripped, true);
  }
});

test('decoded CI-V, RM and flrig samples trip through the same CAT listener', () => {
  const { CivCodec } = require('../lib/codecs/civ-codec');
  const { swrFromRatio } = require('../lib/codecs/flrig-codec');
  for (const [model, Codec, bytes] of [
    ['IC-7300', CivCodec, Buffer.from('fefee09415120120fd', 'hex')],
    ['TS-590S/SG', KenwoodCodec, Buffer.from('RM10025;')],
    ['FT-710', KenwoodCodec, Buffer.from('RM6200000;')],
    ['TS-480', KenwoodCodec, Buffer.from('RM10007;')],
  ]) {
    const s = station();
    s._activeRigForMeters = () => rig(Codec === CivCodec ? 'icom' : 'serial');
    s.cat._pttCommanded = true;
    const codec = new Codec(RIG_MODELS[model], () => {});
    codec.on('swr', value => s.cat.emit('swr', value));
    s.getActiveRigModel = () => RIG_MODELS[model];
    codec.onData(bytes);
    codec.onData(bytes);
    assert.equal(s._swrTripped, true, model);
  }
  assert.equal(twice(rig('flrig'), swrFromRatio('3.4')).swr, 3.4);
});

test('another phone press while latched is released before LAN audio or a positive PTT acknowledgement', () => {
  const s = station();
  s._remoteTxState = true;
  s.cat.emit('swr', 120);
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

test('CW text and paddle keying: the readings count, the trip stops the CW, and more CW is refused', () => {
  for (const paddle of [false, true]) {
    const s = station();
    if (paddle) s._cwOwnKeyingNow = () => true; else s._cwTxLockoutUntilMs = Date.now() + 60000;
    s.cat.emit('swr', 120);
    s.cat.emit('swr', 0);
    s.cat.emit('swr', 120);
    assert.equal(s._swrTripped, true);
    assert.equal(s.log.filter((e) => e[0] === 'cw').length, 1);
    s.log.length = 0;
    assert.equal(s.cwRefusedBySwr(), true);
    assert.equal(s.cwRefusedBySwr(), true);
    assert.equal(s.log.filter((e) => e[0] === 'remote').length, 1, 'said once, not at every paddle edge');
    s.clearSwrTrip('band change');
    assert.equal(s.cwRefusedBySwr(), false);
  }
  assert.match(body('sendCwTextToRadio'), /if \(text && cwRefusedBySwr\(\)\) return;/);
  assert.match(body('buildPaddleKeyRig'), /if \(down && cwRefusedBySwr\(\)\) return;/);
  assert.ok(body('sendCwTextToRadio').indexOf('cwRefusedBySwr') < body('sendCwTextToRadio').indexOf('_sendCwTextToRadioImpl'));
});
