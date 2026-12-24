'use strict';
// RADE V2 (FreeDV 3.0.0, 2026-12-22): which codec a FreeDV spot or button
// starts, V2's sideband, the tuning hint, and FreeDV staying on while the
// operator tunes a signal in. V1 and V2 do not decode each other, so the wrong
// one is silence. Rules: lib/freedv-modes.js. The decoder itself:
// test/rade-native-test.js.
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const M = require('../lib/freedv-modes');
const { buildFreedvStatus, shouldSendStatus } = require('../lib/freedv-status');
const { FreedvEngine } = require('../lib/freedv-engine');

let passed = 0;
function t(name, fn) { fn(); passed++; console.log('  ok', name); }
const read = (p) => readSrc(path.join(__dirname, '..', p));

t('a spot starts its own codec', () => {
  const want = {
    'FREEDV-RADEV2': 'RADEV2', 'FREEDV-RADEV1': 'RADEV1', RADEV2: 'RADEV2', radev1: 'RADEV1', 'RADE V1': 'RADEV1', 'RADE V2': 'RADEV2',
    'FREEDV-700D': '700D', 'FREEDV-700E': '700E', 'FREEDV-700C': '700C', 'FREEDV-1600': '1600', 'FREEDV-800XA': '700E',
  };
  for (const [mode, codec] of Object.entries(want)) assert.strictEqual(M.codecFor(mode), codec, mode);
});
t('no codec named (RADE, FreeDV from PSKReporter, nothing) is RADE V2', () => {
  for (const m of ['RADE', 'FREEDV', 'DV', 'FREEDV-RADE', '', null, undefined]) assert.strictEqual(M.codecFor(m), 'RADEV2', String(m));
});
t('every codec offered to ECHOCAT is one codecFor gives back', () => {
  for (const m of M.FREEDV_MODES) assert.strictEqual(M.codecFor(m), m);
});
t('RADE V2 is upper sideband on every band, whatever the setting says', () => {
  for (const freqHz of [1867000, 3622000, 5368500, 7174000, 14236000, 28330000]) {
    for (const force of ['', 'upper', 'lower']) assert.strictEqual(M.upperSideband({ codec: 'RADEV2', force, freqHz }), true, `${freqHz} ${force}`);
  }
});
t('RADE V1 and the older modes keep the band rule and the setting', () => {
  for (const codec of ['RADEV1', '700D', '700E', '1600']) {
    assert.strictEqual(M.upperSideband({ codec, force: '', freqHz: 7177000 }), false, codec);
    assert.strictEqual(M.upperSideband({ codec, force: '', freqHz: 14236000 }), true, codec);
    assert.strictEqual(M.upperSideband({ codec, force: '', freqHz: 5368500 }), true, codec + ' on 60 m');
    assert.strictEqual(M.upperSideband({ codec, force: 'upper', freqHz: 7177000 }), true, codec);
    assert.strictEqual(M.upperSideband({ codec, force: 'lower', freqHz: 14236000 }), false, codec);
  }
});
t('the tuning hint: too high in the audio means tune up', () => {
  assert.strictEqual(M.tuneHint(1), 'up');
  assert.strictEqual(M.tuneHint(-1), 'down');
  for (const v of [0, undefined, null]) assert.strictEqual(M.tuneHint(v), null);
});
t('tuning the signal in keeps FreeDV on; leaving it does not', () => {
  const at = (mode, toHz) => M.staysOnTune({ mode, anchorHz: 7174000, toHz });
  assert.strictEqual(at('', 7174050), true, 'a VFO wheel step names no mode');
  assert.strictEqual(at(undefined, 7171500), true);
  assert.strictEqual(at('', 7190000), false, 'a move away');
  assert.strictEqual(at('', 14236000), false, 'a band button');
  assert.strictEqual(at('LSB', 7174050), false, 'a mode was chosen');
  assert.strictEqual(at('FREEDV-RADEV2', 14236000), true);
  assert.strictEqual(M.staysOnTune({ mode: '', anchorHz: 0, toHz: 7174000 }), false, 'dial unknown');
});

// --- the engine's squelch ---
const heard = (mode, sync, snr) => {
  const e = new FreedvEngine();
  let n = 0;
  e.on('rx-speech', () => { n++; });
  e._mode = mode;
  e._onWorkerMessage({ type: 'rx-stats', sync, snr });
  e._onWorkerMessage({ type: 'rx-speech', samples: new Int16Array(160), rate: 16000 });
  return n === 1;
};
t('RADE is squelched by sync alone; the older modes also by SNR', () => {
  assert.strictEqual(heard('RADEV2', 1, -4.5), true);
  assert.strictEqual(heard('RADEV1', 1, -1), true);
  assert.strictEqual(heard('RADEV2', 0, null), false);
  assert.strictEqual(heard('700D', 1, 1), false);
  assert.strictEqual(heard('700D', 1, 5), true);
});
t('a codec change drops the old codec\'s sync and reaches a worker that is still starting', () => {
  const e = new FreedvEngine();
  const sent = [];
  e._worker = { postMessage: (m) => sent.push(m) };
  e._lastSync = true;
  e.setMode('RADEV2');
  assert.deepStrictEqual(sent, [{ type: 'set-mode', mode: 'RADEV2' }]);
  assert.strictEqual(e.synced, false);
});

// --- freedv-status ---
const both = { classic: true, rade: true };
t('freedv-status offers RADE V2 first, and carries the tuning hint while not synced', () => {
  const st = (o) => buildFreedvStatus({ enabled: true, decoders: both, running: true, mode: 'RADEV2', ...o });
  assert.strictEqual(st({}).modes[0], 'RADEV2');
  assert.ok(st({}).modes.includes('RADEV1'));
  assert.strictEqual(st({ sync: false, mistune: 1 }).tuneHint, 'up');
  assert.strictEqual(st({ sync: false, mistune: -1 }).tuneHint, 'down');
  assert.strictEqual(st({ sync: true, snr: 5, mistune: 1 }).tuneHint, null);
  assert.strictEqual(st({ sync: false, snr: null }).snr, null, 'no SNR is not 0 dB');
  assert.strictEqual(buildFreedvStatus({ enabled: false, decoders: both }).tuneHint, null);
  assert.strictEqual(shouldSendStatus(st({ sync: false }), st({ sync: false, mistune: 1 }), 1000, 999), true, 'a new hint goes out at once');
});

// --- wiring ---
const main = read('main.js');
const fn = (name) => { const i = main.indexOf('function ' + name + '('); assert.ok(i >= 0, name); return main.slice(i, main.indexOf('\n}\n', i)); };
t('a tune moves a running decoder to the station\'s codec and takes the sideband from the one rule', () => {
  const tune = fn('tuneRadio');
  assert.ok(/const freedvCodec = freedvCodecFor\(m\);\n    startFreedvEngine\(freedvCodec,/.test(tune), 'no "only when not running" guard');
  assert.ok(tune.includes('FreedvModes.upperSideband({ codec: freedvCodec, force: settings.freedvForceSideband || \'\', freqHz })'));
  assert.ok(tune.includes('} else if (freedvEngine && !FreedvModes.staysOnTune({ mode: m, anchorHz: _freedvAnchorHz, toHz: freqHz })) {'));
  assert.ok(/startFreedvEngine\(freedvCodec, `for mode \$\{m\}`\);\n    _freedvAnchorHz = freqHz;/.test(tune), 'a FreeDV tune sets the anchor');
  const start = fn('startFreedvEngine');
  assert.ok(start.indexOf('freedvEngine.setMode(codecMode)') < start.indexOf('new FreedvEngine()'));
});
t('the wheel cannot walk away from the station with FreeDV still on', () => {
  let on = true, steps = 0;
  for (let hz = 14236000; on && hz <= 14300000; hz += 1000) { on = M.staysOnTune({ mode: '', anchorHz: 14236000, toHz: hz }); steps++; }
  assert.strictEqual(on, false);
  assert.strictEqual(steps, 5, 'off at the first step past 3 kHz');
  assert.ok(fn('stopFreedvEngine').includes('_freedvAnchorHz = 0;'));
});
// startFreedvHere from main.js, run against a stub radio.
const startHere = ({ freqHz, enabled = true, remote = false }) => {
  const calls = [];
  const ctx = {
    _currentFreqHz: freqHz, _lastTuneFreq: freqHz, _freedvAnchorHz: 0, settings: { enableFreedv: enabled }, freedvCodecFor: M.codecFor,
    isRemoteMode: () => remote, tuneRadio: (khz, mode) => calls.push(['tune', khz, mode]), startFreedvEngine: (codec) => calls.push(['start', codec]),
  };
  const vm = require('vm');
  vm.createContext(ctx);
  vm.runInContext(fn('startFreedvHere') + '\n}', ctx);
  return { ctx, calls, go: (m) => ctx.startFreedvHere(m, 'test') };
};
t('FreeDV started or switched by name moves the radio to that codec\'s sideband', () => {
  const r = startHere({ freqHz: 7177000 });
  r.go('RADEV2');
  assert.deepStrictEqual(r.calls, [['tune', 7177, 'FREEDV-RADEV2'], ['start', 'RADEV2']]);
  assert.strictEqual(r.ctx._lastTuneFreq, 0, 'the repeat-tune limiter lets a mode change through');
  assert.strictEqual(r.ctx._freedvAnchorHz, 7177000);
  const off = startHere({ freqHz: 0 });
  off.go('');
  assert.deepStrictEqual(off.calls, [['start', 'RADEV2']], 'no dial: the decoder alone');
  for (const how of ["remoteServer.on('freedv-start'", "remoteServer.on('freedv-set-mode'", "ipcMain.on('freedv-start'", "ipcMain.on('freedv-set-mode'"]) {
    const at = main.indexOf(how);
    assert.ok(at > 0 && main.slice(at, at + 420).includes('startFreedvHere(mode,'), how);
  }
});
t('the RADE buttons are RADE V2', () => {
  assert.ok(read('renderer/vfo-popout.html').includes("m === 'RADE' ? 'FREEDV-RADEV2' : m"));
  assert.ok(read('renderer/remote.html').includes('data-mode="FREEDV-RADEV2">RADE<'));
});
t('the hint shows in the main window and ECHOCAT Web', () => {
  assert.ok(read('renderer/index.html').includes('id="freedv-tune-hint"'));
  const app = read('renderer/app.js');
  assert.ok(app.includes('showFreedvTuneHint(freedvActive && !data.sync ? data.mistune : 0);'));
  assert.ok(/syncEl\.classList\.add\('hidden'\);\n  showFreedvTuneHint\(0\);/.test(app), 'gone when FreeDV stops');
  assert.ok(read('renderer/remote.js').includes("msg.tuneHint ? 'Tune ' + msg.tuneHint + ' 50 Hz'"));
});

console.log(`\n${passed} passed`);
