'use strict';

const assert = require('node:assert/strict');
const { draw } = require('../lib/alc-meter');

const bar = { style: {} };
const readout = { textContent: '—' };
draw(bar, readout, undefined);
assert.equal(readout.textContent, '—');
assert.equal(bar.style.width, undefined);

for (const [value, width, text, color] of [
  [51, '20%', '20%', '#4ecca3'],
  [153, '60%', '60%', '#ffd740'],
  [204, '80%', '80%', '#f0a500'],
  [300, '100%', '100%', '#e94560'],
  [0, '0%', '0%', '#666'],
]) {
  assert.equal(draw(bar, readout, value), color);
  assert.equal(bar.style.width, width);
  assert.equal(bar.style.background, color);
  assert.equal(readout.textContent, text);
}

console.log('ALC meter renders CAT samples, including a return to zero');

// Exercise the SSTV meter with the same events Electron delivers. The first
// sample must enable the meter before drawing it, even when the value is zero.
const { readSrc, readMainProcess } = require('./_src');
const path = require('node:path');
const vm = require('node:vm');
const read = name => readSrc(path.join(__dirname, '..', name));
const html = read('renderer/sstv-popout.html');
const js = read('renderer/sstv-popout.js');
const main = readMainProcess();
assert.match(html, /id="m-swr"[\s\S]*id="m-pwr"[\s\S]*class="meter hidden" id="m-alc"[\s\S]*id="gear-btn"/);
assert.match(html, /lib\/alc-meter\.js[\s\S]*sstv-popout\.js/);
assert.match(read('preload-sstv-popout.js'), /onCatAlc: .*ipcRenderer\.on\('cat-alc'/);
assert.match(main, /_metersSeenSession\.clear\(\);[\s\S]{0,350}pushSstvRigState\(\);/);

const group = {
  dataset: {}, hidden: true,
  classList: { toggle(name, hidden) { assert.equal(name, 'hidden'); group.hidden = hidden; } },
  querySelector: () => readout,
};
const api = {
  onCatAlc(fn) { this.sample = fn; },
  onSstvRigState(fn) { this.state = fn; },
};
const meter = js.slice(js.indexOf('const alcGroup ='), js.indexOf('let _pwrMax'));
const listener = js.slice(js.indexOf('if (window.api.onSstvRigState)'), js.indexOf('// ---- Status lines over the pictures'));
const rigButton = {};
vm.runInNewContext(meter + listener, {
  window: { api }, AlcMeter: require('../lib/alc-meter'),
  document: { getElementById(id) { return ({ 'm-alc': group, 'alc-bar': bar })[id] || rigButton; } },
  atuBtn: rigButton, tripEl: {}, rigHasAtu: false, updateTxState() {}, fitCanvases() {},
});
const events = [];
const settings = { activeRigId: 'one', catTarget: { type: 'serial' }, rigs: [] };
const ctx = vm.createContext({
  settings, _metersSeenSession: new Set(), METER_KEYS: ['alc'], _activeRigForMeters: () => null,
  _currentAlc: 0, _currentAtuState: false, _swrTripped: false, _swrTripMessage: '',
  _stationSetupTxTest: null, _voiceTxCheck: null, win: null, vfoPopoutWin: null,
  jtcatPopoutWin: null, remoteServer: null, sendVfoState() {}, pushJtcatPopoutRigPower() {},
  sstvPowerState: () => null,
  sstvPopoutWin: { isDestroyed: () => false, webContents: { send(channel, data) {
    events.push(channel);
    if (channel === 'sstv-rig-state') api.state(data);
    if (channel === 'cat-alc') api.sample(data);
  } } },
});
for (const name of ['noteMeterSeen', 'vfoMetersAvailable', 'sendCatAlc', 'pushSstvRigState']) {
  const start = main.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name);
  vm.runInContext(main.slice(start, main.indexOf('\n}', start) + 2), ctx);
}
ctx.pushSstvRigState();
assert.equal(group.hidden, true);
events.length = 0;
ctx.sendCatAlc(0);
assert.deepEqual(events, ['sstv-rig-state', 'cat-alc']);
assert.equal(group.hidden, false);
assert.equal(readout.textContent, '0%');
ctx.sendCatAlc(204);
ctx.pushSstvRigState();
assert.equal(readout.textContent, '80%');
assert.equal(bar.style.width, '80%');
settings.activeRigId = 'two';
ctx.pushSstvRigState();
assert.equal(readout.textContent, '—');
assert.equal(bar.style.width, '0%');
ctx._metersSeenSession.clear();
ctx.pushSstvRigState();
assert.equal(group.hidden, true);
console.log('SSTV reveals ALC on its first reading and clears it on a rig change');
