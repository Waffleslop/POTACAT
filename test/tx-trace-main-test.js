#!/usr/bin/env node
'use strict';
// Transmit trace: the main process's own key and unkey functions, run from
// their text in main.js (or main/) against the real RigController, codec and
// SmartSdrClient on a fake radio link. test/_tx-main.js says what is real and
// what stands in. The committed traces are in test/fixtures/tx-traces/main.json.
//
// These are the traces a move of transmit code must leave identical:
// key and unkey through handleRemotePtt for each way of keying, each refusal,
// the stuck-transmit limit, a rig switch while keyed, closing while keyed,
// the end of a Guest Pass, the phone going away while keyed, the phone's
// emergency stop.
// Run: node test/tx-trace-main-test.js
const { respawn, makeMain } = require('./_tx-main');
respawn(__filename);
const { makeRig, makeFlex, advance, settle, suite } = require('./_tx-trace');
const { getModel, GENERIC_CAPS } = require('../lib/rig-models');

const { scenario, end } = suite('main', 'Transmit trace: the main process keys and unkeys');

// A connected CAT radio and the main process around it.
function shack(trace, family, modelName, { catTarget, model, set, settings } = {}) {
  const r = makeRig(family, modelName, { trace, model, target: catTarget });
  r.transport.open();
  advance(20);
  trace.begin();
  const main = makeMain({ trace, rig: r.rig, model: r.model, catTarget: catTarget || { type: family === 'civ' ? 'icom' : family === 'kenwood' ? 'serial' : family, path: 'FAKE' }, set, settings });
  return { ...r, main };
}
const state = (m) => `remoteTxState=${m.scope._remoteTxState} limit=${m.scope._txLimit && m.scope._txLimit.armed ? m.scope._txLimit.armed.kind : 'off'}`;

// ── key and unkey through the dispatcher (the VFO window's PTT: naked-ptt) ──
function pttOver(family, modelName, opts) {
  return (trace) => {
    const { main } = shack(trace, family, modelName, opts);
    trace.step('PTT down');
    const r = main.handleRemotePtt(true, { audio: false });
    trace.add('handleRemotePtt', 'returned ' + r + '; ' + state(main));
    advance(3000);
    trace.step('PTT up');
    main.handleRemotePtt(false, { audio: false });
    advance(1000);
    trace.step('end: ' + state(main));
  };
}
scenario('PTT, Kenwood CAT (TS-590S/SG)', pttOver('kenwood', 'TS-590S/SG'));
scenario('PTT, Yaesu CAT (FT-710)', pttOver('kenwood', 'FT-710'));
scenario('PTT, Icom CI-V (IC-7300)', pttOver('civ', 'IC-7300'));
scenario('PTT, rigctld / Hamlib', pttOver('rigctld', null, { model: GENERIC_CAPS.rigctld, catTarget: { type: 'rigctld', host: '127.0.0.1', port: 4532 } }));
scenario('PTT, flrig', pttOver('flrig', null, { catTarget: { type: 'flrig', host: '127.0.0.1', port: 12345 } }));
scenario('PTT, RTS on the CAT port (IC-706MKIIG)', pttOver('civ', 'IC-706MKIIG', { catTarget: { type: 'icom', path: 'FAKE', ptt: 'rts' } }));
scenario('PTT, DTR on the CAT port (Kenwood CAT)', pttOver('kenwood', 'TS-2000', { catTarget: { type: 'serial', path: 'FAKE', ptt: 'dtr' } }));
scenario('PTT, "the interface keys it" (VOX): CAT sends nothing', pttOver('kenwood', 'TS-2000', { catTarget: { type: 'serial', path: 'FAKE', ptt: 'vox' } }));

// No CAT at all: the sound card's pin, a serial line on the interface's own port, or the radio's VOX.
function noCat(ptt, extra) {
  return (trace) => {
    const main = makeMain({ trace, catTarget: { type: 'none', ptt, ...extra } });
    trace.step('PTT down');
    main.handleRemotePtt(true, { audio: false });
    trace.add('state', state(main));
    advance(3000);
    trace.step('PTT up');
    main.handleRemotePtt(false, { audio: false });
    trace.step('end: ' + state(main));
  };
}
scenario('PTT, no CAT, sound-card pin (CM108)', noCat('cm108', { gpio: 3 }));
scenario('PTT, no CAT, RTS on the PTT port', noCat('serial', { pttPort: 'FAKE2', pttLine: 'rts' }));
scenario('PTT, no CAT, the radio\'s own VOX', noCat('vox'));

// Flex over the SmartSDR API.
scenario('PTT, Flex over the SmartSDR API', (trace) => {
  const { flex } = makeFlex(trace);
  flex._guiMode = 'self'; flex._guiReady = true; flex._ourSliceIndex = 0;
  const main = makeMain({ trace, flex, model: getModel('FLEX-6400/6400M'), catTarget: { type: 'tcp', host: '127.0.0.1', port: 5002 }, set: { smartSdrAudio: null } });
  flex.setActiveSlice = (i) => trace.add('flex', `setActiveSlice(${i})`);
  flex.setTxSlice = (i) => trace.add('flex', `setTxSlice(${i})`);
  trace.step('PTT down');
  main.handleRemotePtt(true, { audio: false });
  trace.add('state', state(main));
  advance(3000);
  trace.step('PTT up');
  main.handleRemotePtt(false, { audio: false });
  trace.step('end: ' + state(main));
});

// Driving a remote shack: nothing local keys.
scenario('PTT while driving a remote shack: handed to the shack', (trace) => {
  const { main } = shack(trace, 'kenwood', 'TS-590S/SG', { set: { isRemoteMode: () => true } });
  main.handleRemotePtt(true, { audio: false });
  main.handleRemotePtt(false, { audio: false });
  trace.step('end: ' + state(main));
});

// ── refusals: a key-down that must send nothing ────────────────────────────
function refused(name, set, opts, settings) {
  scenario(`key-down refused: ${name}`, (trace) => {
    const { main } = shack(trace, 'kenwood', 'TS-590S/SG', { set, settings });
    const r = main.handleRemotePtt(true, opts || { audio: false });
    trace.add('handleRemotePtt', 'returned ' + r + '; ' + state(main));
    advance(1000);
  });
}
refused('the SWR guard has tripped', { _swrTripped: true });
refused('the tuner memory calibration is running', { atuWizardActive: () => true });
refused('outside the operator\'s licence class (Technician, phone on 20 m)', {}, { audio: false }, { licenseClass: 'us_technician' });
refused('the SDR is what is heard on this frequency', { listenSdr: { live: true, auto: true, hz: 14250000 } });
refused('a FreeDV mode is running (voice would go out as analog)', { freedvEngine: { setTxEnabled() {} } }, { audio: true, voice: true });
scenario('key-down refused: a Guest Pass does not allow it; the release still goes', (trace) => {
  const { main } = shack(trace, 'kenwood', 'TS-590S/SG', { set: {
    passEnforcement: { getState: () => 'active', interceptCatCommand: (c) => (c.type === 'tx_enable' ? { allowed: false, reason: 'out_of_band', userVisible: 'Out of band' } : { allowed: true }) },
  } });
  const r = main.handleRemotePtt(true, { audio: false });
  trace.add('handleRemotePtt', 'returned ' + r + '; ' + state(main));
  trace.step('the release is never gated');
  main.handleRemotePtt(false, { audio: false });
  trace.step('end: ' + state(main));
});

scenario('key-down refused: a Guest Pass does not allow it, Flex', (trace) => {
  const { flex } = makeFlex(trace);
  flex._guiMode = 'self'; flex._guiReady = true; flex._ourSliceIndex = 0;
  flex.setActiveSlice = () => {}; flex.setTxSlice = () => {};
  const main = makeMain({ trace, flex, model: getModel('FLEX-6400/6400M'), catTarget: { type: 'tcp', port: 5002 }, set: {
    passEnforcement: { getState: () => 'active', interceptCatCommand: (c) => (c.type === 'tx_enable' ? { allowed: false, reason: 'out_of_band', userVisible: 'Out of band' } : { allowed: true }) },
  } });
  const r = main.handleRemotePtt(true, { audio: false });
  trace.add('handleRemotePtt', 'returned ' + r + '; ' + state(main));
});
// The Guest Pass is asked in the dispatcher, whatever the radio connection is.
scenario('key-down refused: a Guest Pass does not allow it, no CAT (sound-card pin)', (trace) => {
  const main = makeMain({ trace, catTarget: { type: 'none', ptt: 'cm108', gpio: 3 }, set: {
    passEnforcement: { getState: () => 'active', interceptCatCommand: (c) => (c.type === 'tx_enable' ? { allowed: false, reason: 'out_of_band', userVisible: 'Out of band' } : { allowed: true }) },
  } });
  const r = main.handleRemotePtt(true, { audio: false });
  trace.add('handleRemotePtt', 'returned ' + r + '; ' + state(main));
});
// The link gates ask the pass too: for what keys through them and not through the dispatcher.
scenario('key-down refused at the link gates: a Guest Pass does not allow it (CAT, then Flex)', (trace) => {
  const { flex } = makeFlex(trace);
  flex._guiMode = 'self'; flex._guiReady = true; flex._ourSliceIndex = 0;
  const { main } = shack(trace, 'kenwood', 'TS-590S/SG', { set: {
    passEnforcement: { getState: () => 'active', interceptCatCommand: (c) => (c.type === 'tx_enable' ? { allowed: false, reason: 'out_of_band', userVisible: 'Out of band' } : { allowed: true }) },
  } });
  main.scope.smartSdr = flex;
  trace.add('gatedSetTransmit', 'returned ' + main.gatedSetTransmit(true));
  trace.add('gatedSmartSdrTransmit', 'returned ' + main.gatedSmartSdrTransmit(true));
});
// passTxAllowed: what CW text and the paddle from a phone ask before they key.
scenario('passTxAllowed: no pass, no licence class set: allowed', (trace) => {
  const { main } = shack(trace, 'kenwood', 'TS-590S/SG');
  trace.add('passTxAllowed', String(main.passTxAllowed('CW')));
});
scenario('passTxAllowed: CW outside the operator\'s licence class: refused', (trace) => {
  const { main } = shack(trace, 'kenwood', 'TS-590S/SG', { settings: { licenseClass: 'us_technician' }, set: { _currentFreqHz: 14030000, _currentMode: 'CW' } });
  trace.add('passTxAllowed', String(main.passTxAllowed('CW')));
});
scenario('passTxAllowed: a Guest Pass does not allow it: refused', (trace) => {
  const { main } = shack(trace, 'kenwood', 'TS-590S/SG', { set: {
    passEnforcement: { getState: () => 'active', interceptCatCommand: () => ({ allowed: false, reason: 'out_of_band', userVisible: 'Out of band' }) },
  } });
  trace.add('passTxAllowed', String(main.passTxAllowed('CW')));
});

// ── the SWR guard trips while keyed ────────────────────────────────────────
scenario('SWR guard trips while keyed: Kenwood CAT, then the next key-down', (trace) => {
  const { main } = shack(trace, 'kenwood', 'TS-590S/SG');
  trace.step('PTT down');
  main.handleRemotePtt(true, { audio: false });
  advance(1500);
  trace.step('SWR 4.2:1 on three frames: the guard trips');
  main.tripSwrGuard(4.2);
  trace.add('state', state(main) + ' swrTripped=' + main.scope._swrTripped);
  advance(1000);
  trace.step('PTT down again');
  const r = main.handleRemotePtt(true, { audio: false });
  trace.add('handleRemotePtt', 'returned ' + r + '; ' + state(main));
});
scenario('SWR guard trips while keyed: Flex', (trace) => {
  const { flex } = makeFlex(trace);
  flex._guiMode = 'self'; flex._guiReady = true; flex._ourSliceIndex = 0;
  flex.setActiveSlice = () => {}; flex.setTxSlice = () => {};
  const main = makeMain({ trace, flex, model: getModel('FLEX-6400/6400M'), catTarget: { type: 'tcp', port: 5002 } });
  trace.step('PTT down');
  main.handleRemotePtt(true, { audio: false });
  advance(1500);
  trace.step('the guard trips');
  main.tripSwrGuard(4.2);
  trace.add('state', state(main) + ' swrTripped=' + main.scope._swrTripped);
  advance(1000);
});

// ── the stuck-transmit limit ───────────────────────────────────────────────
function stuck(name, build, kind, waitMs) {
  scenario(`stuck-transmit limit: ${name}`, (trace) => {
    const main = build(trace);
    trace.step(`key-down (${kind}), and nothing ever lets go`);
    main.handleRemotePtt(true, kind === 'voice' ? { audio: false } : { audio: true, emission: 'DATA', txKind: kind });
    trace.add('state', state(main));
    advance(waitMs);
    trace.step('end: ' + state(main));
  });
}
const MIN = 60000;
stuck('voice, Kenwood CAT', (t) => shack(t, 'kenwood', 'TS-590S/SG').main, 'voice', 11 * MIN);
stuck('voice, Icom CI-V', (t) => shack(t, 'civ', 'IC-7300').main, 'voice', 11 * MIN);
stuck('voice, rigctld', (t) => shack(t, 'rigctld', null, { model: GENERIC_CAPS.rigctld, catTarget: { type: 'rigctld' } }).main, 'voice', 11 * MIN);
stuck('voice, RTS on the CAT port', (t) => shack(t, 'civ', 'IC-706MKIIG', { catTarget: { type: 'icom', path: 'FAKE', ptt: 'rts' } }).main, 'voice', 11 * MIN);
stuck('voice, no CAT, sound-card pin', (t) => makeMain({ trace: t, catTarget: { type: 'none', ptt: 'cm108', gpio: 3 } }), 'voice', 11 * MIN);
stuck('voice, no CAT, RTS on the PTT port', (t) => makeMain({ trace: t, catTarget: { type: 'none', ptt: 'serial', pttPort: 'FAKE2' } }), 'voice', 11 * MIN);
stuck('FT8, Kenwood CAT', (t) => shack(t, 'kenwood', 'TS-590S/SG').main, 'ft8', 2 * MIN);
stuck('voice, Flex', (t) => {
  const { flex } = makeFlex(t);
  flex._guiMode = 'self'; flex._guiReady = true; flex._ourSliceIndex = 0;
  flex.setActiveSlice = () => {}; flex.setTxSlice = () => {};
  return makeMain({ trace: t, flex, model: getModel('FLEX-6400/6400M'), catTarget: { type: 'tcp', port: 5002 } });
}, 'voice', 11 * MIN);
scenario('stuck-transmit limit: a normal over disarms it', (trace) => {
  const { main } = shack(trace, 'kenwood', 'TS-590S/SG');
  main.handleRemotePtt(true, { audio: false });
  advance(5000);
  main.handleRemotePtt(false, { audio: false });
  trace.add('state', state(main));
  advance(20 * MIN);
  trace.step('end: ' + state(main));
});

// ── a rig switch while keyed ───────────────────────────────────────────────
function rigSwitch(name, build) {
  scenario(`rig switch while keyed: ${name}`, (trace) => {
    const main = build(trace);
    trace.step('PTT down');
    main.handleRemotePtt(true, { audio: false });
    advance(2000);
    trace.step('the operator picks another radio');
    const r = main.releaseTxBeforeRigSwitch('Settings > Radio');
    trace.add('releaseTxBeforeRigSwitch', `released=${r.released} keyed=${JSON.stringify(r.keyed)} failed=${JSON.stringify(r.failed)}`);
    advance(1000);
    trace.step('end: ' + state(main));
  });
}
rigSwitch('Kenwood CAT', (t) => shack(t, 'kenwood', 'TS-590S/SG').main);
rigSwitch('Icom CI-V', (t) => shack(t, 'civ', 'IC-7300').main);
rigSwitch('RTS on the CAT port', (t) => shack(t, 'civ', 'IC-706MKIIG', { catTarget: { type: 'icom', path: 'FAKE', ptt: 'rts' } }).main);
rigSwitch('no CAT, sound-card pin', (t) => makeMain({ trace: t, catTarget: { type: 'none', ptt: 'cm108', gpio: 3 } }));
scenario('rig switch while not keyed: nothing is sent to the old radio', (trace) => {
  const { main } = shack(trace, 'kenwood', 'TS-590S/SG');
  const r = main.releaseTxBeforeRigSwitch('Settings > Radio');
  trace.add('releaseTxBeforeRigSwitch', `released=${r.released}`);
});

// The radio is replaced after start (what a rig switch does to `cat`). Code that was handed the
// radio by value when it started still holds the old one; its key-up would go to a radio that is gone.
scenario('rig switch: the next key-down and key-up go to the new radio', (trace) => {
  const { main } = shack(trace, 'kenwood', 'TS-590S/SG');
  trace.step('PTT down on the first radio');
  main.handleRemotePtt(true, { audio: false });
  advance(2000);
  trace.step('the operator picks another radio');
  main.releaseTxBeforeRigSwitch('Settings > Radio');
  const b = makeRig('civ', 'IC-7300', { trace, name: 'new radio' });
  b.transport.open();
  advance(20);
  main.scope.cat = b.rig;
  main.scope.getActiveRigModel = () => b.model;
  main.scope.settings.catTarget = { type: 'icom', path: 'FAKE2' };
  trace.step('PTT down');
  main.handleRemotePtt(true, { audio: false });
  advance(2000);
  trace.step('PTT up');
  main.handleRemotePtt(false, { audio: false });
  advance(500);
  trace.step('the link gate directly (the external tuner carrier\'s route): down, up');
  trace.add('gatedSetTransmit', 'returned ' + main.gatedSetTransmit(true));
  advance(500);
  main.gatedSetTransmit(false);
  trace.step('end: ' + state(main));
});

// ── closing while keyed (main/tx-at-quit.js, the real file) ────────────────
scenario('closing while keyed: Kenwood CAT', (trace) => {
  const { main } = shack(trace, 'kenwood', 'TS-590S/SG');
  trace.step('PTT down');
  main.handleRemotePtt(true, { audio: false });
  advance(2000);
  trace.step('the operator closes POTACAT');
  const held = main.txAtQuit.hold(() => trace.add('app', 'the close goes on'));
  trace.add('txAtQuit.hold', 'returned ' + held);
  trace.step('a key-down during the close');
  const r = main.handleRemotePtt(true, { audio: false });
  trace.add('handleRemotePtt', 'returned ' + r);
  advance(3000);
  trace.step('end: ' + state(main));
});
// The link gate has its own "closing" check: the external tuner carrier keys through it, not through the dispatcher.
scenario('closing: the link gate refuses a key-down too (the external tuner carrier)', (trace) => {
  const { main } = shack(trace, 'kenwood', 'TS-590S/SG');
  main.handleRemotePtt(true, { audio: false });
  advance(1000);
  trace.step('the operator closes POTACAT');
  main.txAtQuit.hold(() => trace.add('app', 'the close goes on'));
  trace.step('a key-down at the link gate during the close');
  trace.add('gatedSetTransmit', 'returned ' + main.gatedSetTransmit(true));
  advance(3000);
});
scenario('closing while keyed: no CAT, sound-card pin, the window answers', (trace) => {
  const main = makeMain({ trace, catTarget: { type: 'none', ptt: 'cm108', gpio: 3 } });
  trace.step('PTT down');
  main.handleRemotePtt(true, { audio: false });
  main.cm108PttAnswered({ ok: true, state: true });
  advance(2000);
  trace.step('the operator closes POTACAT');
  const held = main.txAtQuit.hold(() => trace.add('app', 'the close goes on'));
  trace.add('txAtQuit.hold', 'returned ' + held);
  advance(200);
  trace.step('the window reports the pin is off');
  main.cm108PttAnswered({ ok: true, state: false });
  advance(3000);
});
scenario('closing while keyed: no CAT, sound-card pin, the window never answers', async (trace) => {
  const main = makeMain({ trace, catTarget: { type: 'none', ptt: 'cm108', gpio: 3 }, set: { HEADLESS: false } });
  main.handleRemotePtt(true, { audio: false });
  main.cm108PttAnswered({ ok: true, state: true });
  advance(2000);
  trace.step('the operator closes POTACAT');
  const held = main.txAtQuit.hold(() => trace.add('app', 'the close goes on'));
  trace.add('txAtQuit.hold', 'returned ' + held);
  for (let i = 0; i < 100; i++) { advance(100); await settle(); }
});
scenario('closing while not keyed: nothing is sent, the close is not held', (trace) => {
  const { main } = shack(trace, 'kenwood', 'TS-590S/SG');
  const held = main.txAtQuit.hold(() => trace.add('app', 'the close goes on'));
  trace.add('txAtQuit.hold', 'returned ' + held);
  advance(3000);
});

// ── what the windows on this computer send (ipcMain handlers, from main.js's text) ──
scenario('window PTT (ipc naked-ptt): down and up, Kenwood CAT', (trace) => {
  const { main } = shack(trace, 'kenwood', 'TS-590S/SG');
  trace.step('the window sends naked-ptt true');
  main.ipc['naked-ptt']({}, true);
  trace.add('state', state(main));
  advance(3000);
  trace.step('the window sends naked-ptt false');
  main.ipc['naked-ptt']({}, false);
  trace.step('end: ' + state(main));
});
scenario('voice macro (ipc voice-macro-ptt): down and up; and a refused one is stopped in its window', (trace) => {
  const { main } = shack(trace, 'kenwood', 'TS-590S/SG');
  const sender = { isDestroyed: () => false, send: (channel) => trace.add('window', 'the macro\'s window <- ' + channel) };
  main.ipc['voice-macro-ptt']({ sender }, true);
  advance(3000);
  main.ipc['voice-macro-ptt']({ sender }, false);
  trace.step('the SWR guard has tripped; the macro is started again');
  main.scope._swrTripped = true;
  main.ipc['voice-macro-ptt']({ sender }, true);
  trace.step('end: ' + state(main));
});
scenario('CW stop from a window (ipc cw-cancel): CW text on a Kenwood', (trace) => {
  const { main, rig } = shack(trace, 'kenwood', 'TS-590S/SG');
  rig.sendCwText('CQ CQ DE N0CALL K');
  advance(700);
  trace.step('the window sends cw-cancel');
  main.ipc['cw-cancel']();
  advance(2000);
});

// ── the end of a Guest Pass ────────────────────────────────────────────────
scenario('Guest Pass ends while the guest is keyed: Kenwood CAT', (trace) => {
  const { main } = shack(trace, 'kenwood', 'TS-590S/SG');
  trace.step('PTT down');
  main.handleRemotePtt(true, { audio: false });
  advance(2000);
  trace.step('the pass ends');
  const stopped = main.passLeaseStopTransmitters('ended');
  trace.add('passLeaseStopTransmitters', 'stopped ' + JSON.stringify(stopped));
  advance(2000);
  trace.step('end: ' + state(main));
});
scenario('Guest Pass ends while the guest is keyed: Flex', (trace) => {
  const { flex } = makeFlex(trace);
  flex._guiMode = 'self'; flex._guiReady = true; flex._ourSliceIndex = 0;
  flex.setActiveSlice = () => {}; flex.setTxSlice = () => {};
  const main = makeMain({ trace, flex, model: getModel('FLEX-6400/6400M'), catTarget: { type: 'tcp', port: 5002 } });
  trace.step('PTT down');
  main.handleRemotePtt(true, { audio: false });
  advance(2000);
  trace.step('the pass ends');
  main.passLeaseStopTransmitters('ended');
  advance(2000);
  trace.step('end: ' + state(main));
});

// ── the phone: key, go away, time out, emergency stop (real RemoteServer, never started) ──
function phone(trace, family = 'kenwood', modelName = 'TS-590S/SG') {
  const { RemoteServer } = require('../lib/remote-server');
  const server = new RemoteServer();
  server.on('error', () => {});
  server.on('log', () => {});
  const s = shack(trace, family, modelName, { set: { remoteServer: server } });
  server.on('ptt', (m) => { trace.add('server', `ptt ${m.state}`); s.main.on.ptt(m); });
  server.on('estop', () => { trace.add('server', 'estop'); s.main.on.estop(); });
  return { ...s, server };
}
scenario('phone PTT down and up', (trace) => {
  const { main, server } = phone(trace);
  trace.step('the phone presses PTT');
  server._handlePtt(true);
  advance(3000);
  trace.step('the phone lets go');
  server._handlePtt(false);
  advance(1000);
  trace.step('end: ' + state(main) + ' server pttActive=' + server._pttActive);
});
scenario('phone disconnects while keyed', (trace) => {
  const { main, server } = phone(trace);
  trace.step('the phone presses PTT');
  server._handlePtt(true);
  advance(3000);
  trace.step('the phone\'s connection is gone');
  server._onClientDisconnected();
  advance(1000);
  trace.step('end: ' + state(main) + ' server pttActive=' + server._pttActive);
});
scenario('phone disconnects while keyed: Icom CI-V', (trace) => {
  const { main, server } = phone(trace, 'civ', 'IC-7300');
  server._handlePtt(true);
  advance(3000);
  trace.step('the phone\'s connection is gone');
  server._onClientDisconnected();
  advance(1000);
  trace.step('end: ' + state(main) + ' server pttActive=' + server._pttActive);
});
scenario('phone holds PTT past the server\'s safety time (180 s)', (trace) => {
  const { main, server } = phone(trace);
  trace.step('the phone presses PTT and never lets go');
  server._handlePtt(true);
  advance(181000);
  trace.step('end: ' + state(main) + ' server pttActive=' + server._pttActive);
});
scenario('the ECHOCAT server stops while the phone is keyed', (trace) => {
  const { main, server } = phone(trace);
  server._handlePtt(true);
  advance(3000);
  trace.step('the server stops');
  server.stop();
  advance(1000);
  trace.step('end: ' + state(main) + ' server pttActive=' + server._pttActive);
});
scenario('phone emergency stop while keyed', (trace) => {
  const { main, server } = phone(trace);
  trace.step('the phone presses PTT');
  server._handlePtt(true);
  advance(3000);
  trace.step('the phone presses the emergency stop (what the server does for an "estop" message)');
  server._pttOwnerWs = null;
  server._handlePtt(false);
  server.emit('estop');
  advance(1000);
  trace.step('end: ' + state(main) + ' server pttActive=' + server._pttActive);
});
scenario('phone PTT release during an FT8 transmission the engine owns: ignored', (trace) => {
  const { main, server } = phone(trace);
  main.scope.ft8Engine = { _txActive: true };
  main.handleRemotePtt(true, { audio: true, emission: 'DATA', txKind: 'ft8' });
  advance(1000);
  trace.step('the phone sends a PTT release');
  server._handlePtt(false);
  advance(1000);
  trace.step('end: ' + state(main));
});

end();
