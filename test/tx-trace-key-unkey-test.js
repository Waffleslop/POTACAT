#!/usr/bin/env node
'use strict';
// Transmit trace: key and unkey, one scenario per rig family, on the real
// RigController and codec (or SmartSdrClient, or lib/tci-tx.js) with a fake
// radio link. What goes to the radio, in order, is compared with the committed
// trace in test/fixtures/tx-traces/key-unkey.json. docs/transmit-paths.md says
// which paths in the app end in each of these.
// Run: node test/tx-trace-key-unkey-test.js
const { makeRig, makeFlex, advance, suite } = require('./_tx-trace');

const { scenario, end } = suite('key-unkey', 'Transmit trace: key and unkey, every rig family');

// One over through the controller's own PTT: connect, key, hold, unkey.
function over(family, modelName, opts) {
  return (trace) => {
    const { rig, transport } = makeRig(family, modelName, { trace, ...opts });
    trace.step('the port opens');
    transport.open();
    advance(20);
    trace.step('key');
    rig.setTransmit(true);
    advance(2000);
    trace.step('unkey');
    rig.setTransmit(false);
    advance(1000);
    trace.step('end: transmitting=' + rig._transmitting + ' pttCommanded=' + rig._pttCommanded);
  };
}

scenario('Kenwood CAT (TS-590S/SG): TX1; then RX;', over('kenwood', 'TS-590S/SG'));
scenario('Kenwood CAT (TS-2000): TX; then RX;', over('kenwood', 'TS-2000'));
scenario('Yaesu CAT (FT-710): TX1; then TX0;', over('kenwood', 'FT-710'));
scenario('Elecraft CAT (K3/K3S)', over('kenwood', 'K3/K3S'));
scenario('QRP Labs CAT (QMX)', over('kenwood', 'QMX'));
scenario('Yaesu five-byte CAT (FT-817/818)', (trace) => {
  // This codec sends one command, then waits for the radio's one-byte answer.
  const { rig, transport } = makeRig('yaesu-legacy', 'FT-817/818', { trace });
  trace.step('the port opens');
  transport.open();
  advance(20);
  transport.reply([0x00]);
  advance(20);
  trace.step('key');
  rig.setTransmit(true);
  advance(20);
  transport.reply([0x00]);
  advance(2000);
  trace.step('unkey');
  rig.setTransmit(false);
  advance(20);
  transport.reply([0x00]);
  advance(1000);
  trace.step('end: transmitting=' + rig._transmitting + ' pttCommanded=' + rig._pttCommanded);
});
scenario('Icom CI-V (IC-7300): 1C 00 01 then 1C 00 00', over('civ', 'IC-7300'));
scenario('Icom CI-V (IC-705)', over('civ', 'IC-705'));
scenario('rigctld / Hamlib (generic): T 1 then T 0', over('rigctld', null, { model: require('../lib/rig-models').GENERIC_CAPS.rigctld }));
scenario('rigctld / Hamlib (TS-590S/SG, data PTT): T 3 then T 0', over('rigctld', 'TS-590S/SG'));
scenario('rigctld / Hamlib (G90)', over('rigctld', 'G90'));
scenario('flrig: rig.set_ptt 1 then 0', over('flrig', null));
scenario('DXLab Commander: CmdTX then CmdRX', over('commander', null));

// RTS or DTR on the CAT port (catTarget.ptt 'rts' | 'dtr'): the modem line keys, no CAT command.
for (const line of ['rts', 'dtr']) {
  scenario(`${line.toUpperCase()} on the CAT port (IC-706MKIIG)`, (trace) => {
    const { rig, transport } = makeRig('civ', 'IC-706MKIIG', { trace });
    trace.step('the port opens');
    transport.open();
    advance(20);
    trace.step('key');
    rig.setTransmitLine(line, true, (err) => trace.add('done', err ? 'error ' + err.message : 'ok'));
    advance(2000);
    trace.step('unkey');
    rig.setTransmitLine(line, false, (err) => trace.add('done', err ? 'error ' + err.message : 'ok'));
    advance(500);
    trace.step('end: transmitting=' + rig._transmitting + ' pttCommanded=' + rig._pttCommanded);
  });
}

// The link drops while keyed and comes back: the first thing sent is receive.
scenario('Kenwood CAT: the link drops while keyed, and comes back', (trace) => {
  const { rig, transport } = makeRig('kenwood', 'TS-590S/SG', { trace });
  transport.open();
  advance(20);
  trace.step('key');
  rig.setTransmit(true);
  advance(500);
  trace.step('the cable comes out');
  transport.drop();
  advance(100);
  trace.step('unkey asked while the link is down (nothing can be sent)');
  rig.setTransmit(false);
  advance(2000);
  trace.step('the link is back');
  transport.open();
  advance(500);
  trace.step('end: transmitting=' + rig._transmitting + ' pttCommanded=' + rig._pttCommanded);
});
scenario('Icom CI-V: the link drops while keyed, and comes back', (trace) => {
  const { rig, transport } = makeRig('civ', 'IC-7300', { trace });
  transport.open();
  advance(20);
  trace.step('key');
  rig.setTransmit(true);
  advance(500);
  trace.step('the cable comes out');
  transport.drop();
  advance(2000);
  trace.step('the link is back');
  transport.open();
  advance(500);
  trace.step('end: transmitting=' + rig._transmitting + ' pttCommanded=' + rig._pttCommanded);
});

// Flex over the SmartSDR API: voice PTT is `xmit`, CW has its own key and PTT.
scenario('Flex SmartSDR API: xmit 1 then xmit 0', (trace) => {
  const { flex } = makeFlex(trace);
  trace.step('key');
  flex.setTransmit(true);
  advance(2000);
  trace.step('unkey');
  flex.setTransmit(false);
});
scenario('Flex SmartSDR API: not connected, nothing is sent', (trace) => {
  const { flex } = makeFlex(trace);
  flex.connected = false;
  flex.setTransmit(true);
  flex.setTransmit(false);
});

// TCI (lib/tci-tx.js): keyed by a trx command, audio paced by the server's
// TX_CHRONO frames, released by a trx command the server must confirm.
function tci(trace) {
  const TciTx = require('../lib/tci-tx');
  const state = { ready: true, thetis: false, transmitting: false, rxDial: 14074000, txFrequency: 0, txDialB: 0, split: false, tciMode: 'DIGU', driveKnown: true, drivePct: 20 };
  const tx = TciTx.createTciTransmitter({
    state: () => ({ ...state }),
    sendKey: (cmd) => { trace.add('tci', JSON.stringify(cmd)); return true; },
    sendBinary: (frame) => { trace.add('tci', `audio frame, ${(frame.length - 64) / 4} samples`); return true; },
    recover: () => trace.add('tci', 'RECOVER: the release goes out on a second session'),
    log: (l) => trace.add('log', l),
    driveCapPct: () => 0,
  });
  const chrono = (count) => {
    const f = Buffer.alloc(64);
    f.writeUInt32LE(TciTx.AUDIO_RATE, 4);
    f.writeUInt32LE(count, 20);
    f.writeUInt32LE(3, 24); // TX_CHRONO
    return f;
  };
  return { TciTx, state, tx, chrono };
}
scenario('TCI: a digital over is keyed, paced by the server, and released', (trace) => {
  const { TciTx, state, tx, chrono } = tci(trace);
  trace.step('key: 4096 samples of audio');
  const refused = tx.startTx(new Float32Array(4096).fill(0.1), (result) => trace.add('done', result));
  trace.add('startTx', refused ? 'refused: ' + refused : 'keyed');
  advance(100);
  trace.step('the server reports transmit and asks for audio twice');
  state.transmitting = true;
  tx.onBinary(chrono(2048), true);
  advance(170);
  tx.onBinary(chrono(2048), true);
  trace.step('the audio is out: the tail, then the release');
  advance(400);
  trace.step('the server confirms receive');
  state.transmitting = false;
  tx.onTrx(false);
  advance(1000);
  trace.step('end: active=' + tx.active + ' busy=' + tx.busy + ' release command is ' + JSON.stringify(TciTx.RELEASE));
});
scenario('TCI: voice PTT down and up', (trace) => {
  const { state, tx } = tci(trace);
  state.tciMode = 'USB';
  trace.step('key');
  const refused = tx.startVoiceTx(180000, (result) => trace.add('done', result));
  trace.add('startVoiceTx', refused ? 'refused: ' + refused : 'keyed');
  advance(300);
  trace.step('unkey');
  tx.stopVoiceTx('PTT released');
  advance(100);
  state.transmitting = false;
  tx.onTrx(false);
  advance(1000);
  trace.step('end: active=' + tx.active + ' busy=' + tx.busy);
});
scenario('TCI: the server never confirms the release', (trace) => {
  const { tx } = tci(trace);
  trace.step('key, then stop');
  tx.startTx(new Float32Array(4096).fill(0.1), (result) => trace.add('done', result));
  advance(100);
  tx.stopAll('cancelled');
  trace.step('no answer from the server');
  advance(1000);
  trace.step('end: active=' + tx.active + ' busy=' + tx.busy);
});
scenario('TCI: the server sends no audio requests after the key-down', (trace) => {
  const { tx } = tci(trace);
  trace.step('key');
  tx.startTx(new Float32Array(4096).fill(0.1), (result) => trace.add('done', result));
  advance(2000);
  trace.step('end: active=' + tx.active + ' busy=' + tx.busy);
});
scenario('TCI: the socket closes while keyed', (trace) => {
  const { tx } = tci(trace);
  trace.step('key');
  tx.startTx(new Float32Array(4096).fill(0.1), (result) => trace.add('done', result));
  advance(100);
  trace.step('the socket closes');
  tx.onClose();
  advance(1000);
  trace.step('end: active=' + tx.active + ' busy=' + tx.busy);
});

end();
