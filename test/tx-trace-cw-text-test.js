#!/usr/bin/env node
'use strict';
// Transmit trace: CW text start and stop, per rig family, on the real
// RigController and codec (or SmartSdrClient) with a fake radio link. The
// committed traces are in test/fixtures/tx-traces/cw-text.json.
// A radio that keys itself from the text (Kenwood KY, Icom 17, Yaesu keyer
// memory) is sent no key-down by POTACAT; the stop is what must reach it.
// Run: node test/tx-trace-cw-text-test.js
const { makeRig, makeFlex, advance, suite } = require('./_tx-trace');

const { scenario, end } = suite('cw-text', 'Transmit trace: CW text start and stop');

// A message sent and left to finish by itself.
function sendAndFinish(family, modelName, text, waitMs, opts) {
  return (trace) => {
    const { rig, transport } = makeRig(family, modelName, { trace, ...opts });
    transport.open();
    advance(20);
    trace.step(`send "${text}"`);
    const r = rig.sendCwText(text);
    if (r === false) trace.add('sendCwText', 'refused');
    advance(waitMs);
    trace.step('end: transmitting=' + rig._transmitting);
  };
}
// A message stopped half way (the Stop button, Escape, the phone's stop).
function sendAndStop(family, modelName, text, opts) {
  return (trace) => {
    const { rig, transport } = makeRig(family, modelName, { trace, ...opts });
    transport.open();
    advance(20);
    trace.step(`send "${text}"`);
    rig.sendCwText(text);
    advance(700);
    trace.step('stop');
    rig.stopCwText();
    advance(15000);
    trace.step('end: transmitting=' + rig._transmitting);
  };
}

const CQ = 'CQ CQ DE N0CALL K';

scenario('Kenwood KY (TS-590S/SG): send, runs out', sendAndFinish('kenwood', 'TS-590S/SG', CQ, 15000));
scenario('Kenwood KY (TS-590S/SG): send, stop', sendAndStop('kenwood', 'TS-590S/SG', CQ));
scenario('Elecraft KY (K3/K3S): send, stop', sendAndStop('kenwood', 'K3/K3S', CQ));
scenario('QRP Labs KY (QMX): send, stop', sendAndStop('kenwood', 'QMX', CQ));
scenario('Yaesu KY through break-in (FT-450): send, runs out', sendAndFinish('kenwood', 'FT-450', CQ, 30000));
scenario('Yaesu KY through break-in (FT-450): send, stop', sendAndStop('kenwood', 'FT-450', CQ));
scenario('TX1 + KY + TX0 (X6100): send, runs out', sendAndFinish('kenwood', 'X6100', CQ, 15000));
scenario('TX1 + KY + TX0 (X6100): send, stop', sendAndStop('kenwood', 'X6100', CQ));
scenario('Yaesu keyer memory (FT-710): send, runs out', sendAndFinish('kenwood', 'FT-710', CQ, 30000));
scenario('Yaesu keyer memory (FT-710): send, stop', sendAndStop('kenwood', 'FT-710', CQ));
scenario('Yaesu keyer memory with a stop command (FTX-1 Field): send, stop', sendAndStop('kenwood', 'FTX-1 Field', CQ));
scenario('Yaesu keyer memory (FT-991/991A): send, stop', sendAndStop('kenwood', 'FT-991/991A', CQ));
scenario('Icom CI-V 17 (IC-7300): send, runs out', sendAndFinish('civ', 'IC-7300', CQ, 15000));
scenario('Icom CI-V 17 (IC-7300): send, stop', sendAndStop('civ', 'IC-7300', CQ));
scenario('rigctld send_morse (generic): send, stop', sendAndStop('rigctld', null, CQ, { model: require('../lib/rig-models').GENERIC_CAPS.rigctld }));
scenario('flrig: CW text is refused, nothing keys', sendAndFinish('flrig', null, CQ, 2000));
scenario('DXLab Commander: send, stop', sendAndStop('commander', null, CQ));

// Key-as-I-type: each letter is appended; the stop still ends it.
scenario('Kenwood KY (TS-590S/SG): typed live, then stop', (trace) => {
  const { rig, transport } = makeRig('kenwood', 'TS-590S/SG', { trace });
  transport.open();
  advance(20);
  for (const ch of ['C', 'Q', ' ']) { trace.step(`type "${ch}"`); rig.sendCwText(ch, { live: true }); advance(150); }
  trace.step('stop');
  rig.stopCwText();
  advance(5000);
  trace.step('end: transmitting=' + rig._transmitting);
});

// Flex: SmartSDR's own text keyer (cwx), stopped with key-up and CW PTT off.
scenario('Flex SmartSDR cwx: send, stop', (trace) => {
  const { flex } = makeFlex(trace);
  trace.step(`send "${CQ}" (a space goes out as byte 7F)`);
  flex.sendCwText(CQ);
  advance(700);
  trace.step('stop');
  flex.cwStop();
  advance(3000);
});
// Flex paddle: CW PTT on, key down, key up; the PTT lets go by itself after the hold-off.
scenario('Flex SmartSDR paddle: one dit, then silence', (trace) => {
  const { flex } = makeFlex(trace);
  trace.step('key down');
  flex.cwPttOn();
  flex.cwKey(true);
  advance(60);
  trace.step('key up');
  flex.cwKey(false);
  advance(5000);
  trace.step('end: cwPttActive=' + flex._cwPttActive);
});
// Stop while the paddle's CW PTT is held: the stop must let go of the PTT too, not only the key.
scenario('Flex SmartSDR paddle: stop while the key is down and CW PTT is held', (trace) => {
  const { flex } = makeFlex(trace);
  trace.step('key down');
  flex.cwPttOn();
  flex.cwKey(true);
  advance(60);
  trace.step('stop (cwPttActive=' + flex._cwPttActive + ')');
  flex.cwStop();
  trace.add('state', 'cwPttActive=' + flex._cwPttActive);
  advance(5000);
});

end();
