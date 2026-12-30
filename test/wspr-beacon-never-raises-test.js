#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// #1448: an FT-710 at 5 W, TX Pwr and Reported at 5 W, and each WSPR frame went
// out at 20 W: a level saved for the beacon earlier raised the radio, and no
// control showed it. Main's own functions, the real codec's bytes.
// Run: node test/wspr-beacon-never-raises-test.js
const assert = require('assert');
const path = require('path');
const vm = require('vm');
const { KenwoodCodec } = require('../lib/codecs/kenwood-codec');
const { getModel } = require('../lib/rig-models');

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
}
const main = readSrc(path.join(__dirname, '..', 'main.js'));
const cut = (a, b) => { const i = main.indexOf(a), j = main.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return main.slice(i, j); };

/** A shack with an FT-710: `radio` is what the radio is set to. */
function shack({ radio, saved, armed = true, canSet = true }) {
  const model = getModel('FT-710');
  const s = { radio, wire: [], logs: [], states: [] };
  const codec = new KenwoodCodec(model, (d) => { const m = /^PC(\d+);/.exec(String(d)); if (m) { s.radio = Number(m[1]); s.wire.push(s.radio); } });
  const ctx = {
    Number, Date, Math, JSON, String, console,
    settings: { activeRigId: 'r1', rigs: [], ...(saved ? { wsprBeaconWatts: { watts: saved, rigId: 'r1' } } : {}) },
    smartSdr: null, ft8Engine: { _mode: 'WSPR', _txActive: false },
    cat: canSet ? { connected: true } : null,
    detectRigType: () => 'yaesu', getActiveRigModel: () => model,
    WsprPowerMemory: require('../lib/wspr-power-memory'), WsprBeaconPower: require('../lib/wspr-beacon-power'), WsprDbm: require('../lib/wspr/dbm'),
    jtcatWsprScheduler: { enabled: armed, txPct: 20, dbm: null, setDbm(d) { this.dbm = d; } },
    wsprBandhop: { beaconWillTransmit: () => armed },
    gatedSetTxPower: (w) => { codec.setTxPower(w); return true; },
    sendCatLog: (l) => s.logs.push(l), saveSettings: () => {}, isRemoteMode: () => false,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    jtcatPopoutWin: { isDestroyed: () => false, webContents: { send: (_c, p) => s.states.push(p) } }, remoteServer: null,
    wsprBeaconRunMin: () => 0,
  };
  vm.createContext(ctx);
  vm.runInContext(`var _currentTxPower = ${radio}, _currentPower = ${radio};
    function broadcastRigState() { if (ft8Engine && ft8Engine._mode === 'WSPR') wsprBeaconPowerSync(); }
    ${cut('function wsprDbmAuto()', '\n}\n')}\n}
    ${cut('function wsprReportedDbm()', '\n}\n')}\n}
    ${cut('function wsprPowerLink()', 'function wsprFrameRfEnd()')}
    ${cut('function wsprBeaconStateExtra()', 'function wsprBeaconTick()')}`, ctx);
  s.ctx = ctx;
  s.run = (code) => vm.runInContext(code, ctx);
  /** The radio's readback, as sendCatPower takes it. */
  s.readback = () => s.run(`_currentTxPower = ${s.radio}; broadcastRigState(); wsprReconcilePreCapPower(${s.radio});`);
  /** The operator moves TX Pwr (the set-tx-power path). */
  s.operator = (w) => { ctx.gatedSetTxPower(w); s.run(`_currentTxPower = ${w}; if (!wsprBeaconArmed()) wsprForgetPreCapPower(); else wsprNoteOperatorPower(${w}, 'desktop'); broadcastRigState();`); };
  /** One beacon frame; returns what the radio was at while it transmitted. */
  s.frame = (during) => {
    s.run('_wsprFrameRf = { commanded: false }; ft8Engine._txActive = true; _wsprFrameRf.commanded = wsprSetFramePower().commanded;');
    if (during) during();
    const at = s.radio;
    s.run("{ const set = _wsprFrameRf.commanded; _wsprFrameRf = null; ft8Engine._txActive = false; if (set && settings.wsprPreCapPower) wsprRestorePreCapPower('frame done', { immediate: true }); }");
    return at;
  };
  s.shown = () => s.run('wsprBeaconStateExtra()');
  return s;
}

console.log('The report: 20 W saved for the beacon, the radio at 5 W');
t('the frame goes out at 5 W and nothing is sent to the radio', () => {
  const s = shack({ radio: 5, saved: 20 });
  assert.strictEqual(s.frame(), 5);
  assert.strictEqual(s.frame(), 5);
  assert.deepStrictEqual(s.wire, []);
});
t('every surface is told 5 W, and that the 20 W is not used', () => {
  const st = shack({ radio: 5, saved: 20, armed: false }).shown();
  assert.strictEqual(st.powerText, 'at 5 W');
  assert.match(st.powerNote, /The 20 W you set for the beacon earlier is not used/);
  assert.strictEqual(st.beaconWatts, 5);
  assert.strictEqual(st.dBm, 37, 'Auto reports 5 W');
});
t('turning TX Pwr up while armed is the way to beacon at more', () => {
  const s = shack({ radio: 5, saved: 20 });
  s.operator(20);
  assert.strictEqual(s.frame(), 20);
  assert.strictEqual(s.radio, 20);
  assert.strictEqual(s.shown().powerNote, '');
});
t('the radio turned down on its own knob while armed: the next frame stays down, and the screen follows', () => {
  const s = shack({ radio: 20, saved: 20 });
  s.radio = 5; s.readback();
  assert.strictEqual(s.states[s.states.length - 1].powerText, 'at 5 W');
  assert.strictEqual(s.ctx.jtcatWsprScheduler.dbm, 37);
  assert.strictEqual(s.frame(), 5);
});

console.log('What worked before still does');
t('a beacon level below the radio\'s: set for the frame, put back after', () => {
  const s = shack({ radio: 100, saved: 5 });
  assert.strictEqual(s.frame(), 5);
  assert.strictEqual(s.radio, 100);
  assert.strictEqual(s.frame(), 5);
  assert.strictEqual(s.radio, 100);
  assert.strictEqual(s.shown().powerText, 'at 5 W');
});
t('TX Pwr moved up during a frame is kept: the old level does not come back over it (#268)', () => {
  const s = shack({ radio: 50, saved: 10 });
  assert.strictEqual(s.frame(() => s.operator(60)), 60);
  assert.strictEqual(s.radio, 60);
  assert.strictEqual(s.frame(), 60);
});
t('TX Pwr moved down during a frame is the beacon\'s; the radio\'s own level comes back', () => {
  const s = shack({ radio: 50, saved: 10 });
  assert.strictEqual(s.frame(() => s.operator(5)), 5);
  assert.strictEqual(s.radio, 50);
  assert.strictEqual(s.frame(), 5);
});
t('a restore that never reached the radio: the next frame does not run above the operator\'s level', () => {
  const s = shack({ radio: 20, saved: 20 });
  s.run("settings.wsprPreCapPower = { watts: 5, beaconW: 20, rigId: 'r1', at: 0 }");
  assert.strictEqual(s.frame(), 5);
  assert.strictEqual(s.radio, 5);
});
t('the radio\'s power not known: left alone, and said', () => {
  const s = shack({ radio: 5, saved: 20 });
  s.run('_currentTxPower = 0');
  assert.strictEqual(s.frame(), 5);
  assert.deepStrictEqual(s.wire, []);
  assert.match(s.shown().powerNote, /has not read this radio's power/);
  assert.strictEqual(s.shown().beaconWatts, 0);
  s.operator(10);
  assert.strictEqual(s.frame(), 10, 'chosen now, with the beacon on');
});
t('TX Pwr moved to 0 W while armed: the saved level does not come back', () => {
  const s = shack({ radio: 20, saved: 20 });
  s.run("settings.wsprPreCapPower = { watts: 50, beaconW: 20, rigId: 'r1', at: 0 }");
  s.run("_currentTxPower = 0; wsprNoteOperatorPower(0, 'desktop'); broadcastRigState();");
  s.wire.length = 0;
  s.frame();
  assert.deepStrictEqual(s.wire, []);
});
t('0 W set during a frame: the radio stays down, now and at the next frame', () => {
  const s = shack({ radio: 50, saved: 20 });
  s.frame(() => s.operator(0));
  const at = s.radio;
  assert.ok(at <= 5, `the radio's own minimum, not ${at} W`);
  assert.ok(s.frame() <= 5);
  assert.strictEqual(s.radio, at);
});
t('a phone that connects later is never told the wrong on or off', () => {
  assert.ok(!/hasClient\(\)\) remoteServer\.broadcastJtcatWsprBeaconState/.test(main), 'every state is kept, on, off and per slot');
});
t('another rig: the last one\'s power is not taken for its own', () => {
  assert.match(main, /async function connectCat\(\) \{[\s\S]{0,500}\n  if \(_powerRigId !== settings\.activeRigId\) \{ _powerRigId = settings\.activeRigId; _currentTxPower = 0; \}/);
});
t('a phone that connects later gets the state as it is now', () => {
  const s = shack({ radio: 20, saved: 5 });
  const kept = [];
  s.ctx.remoteServer = { hasClient: () => false, broadcastJtcatWsprBeaconState: (p) => kept.push(p) };
  s.radio = 4; s.readback();
  assert.strictEqual(kept[kept.length - 1].powerText, 'at 4 W');
});
t('nothing saved, and no power control: the radio is left alone', () => {
  assert.deepStrictEqual(shack({ radio: 20 }).frame(), 20);
  const s = shack({ radio: 20, saved: 5, canSet: false });
  assert.strictEqual(s.frame(), 20);
  assert.strictEqual(s.shown().powerText, "at the radio's own power");
  assert.strictEqual(s.shown().dBm, 43, 'Auto reports the 20 W it runs at, not the 5 W POTACAT cannot set');
});
t('the state goes out only when something in it changed', () => {
  const s = shack({ radio: 5 });
  s.readback(); s.readback(); s.readback();
  assert.strictEqual(s.states.length, 1);
});

console.log('On screen');
t('the JTCAT window and ECHOCAT Web show it, and the arm line says it', () => {
  assert.match(readSrc(path.join(__dirname, '..', 'renderer', 'jtcat-popout.js')), /showPower\(document\.getElementById\('jp-wspr-power'\), st\)/);
  assert.match(readSrc(path.join(__dirname, '..', 'renderer', 'jtcat-popout.html')), /id="jp-wspr-power"/);
  assert.match(readSrc(path.join(__dirname, '..', 'renderer', 'remote.js')), /showPower\(document\.getElementById\('wspr-power'\), msg\)/);
  assert.match(readSrc(path.join(__dirname, '..', 'renderer', 'remote.html')), /id="wspr-power"/);
  const el = {};
  require('../lib/wspr/dbm').showPower(el, { powerText: 'at 5 W', powerNote: 'Why.' });
  assert.strictEqual(el.textContent, 'at 5 W. Why.');
  const B = require('../lib/wspr-beacon-power');
  assert.match(B.armLine(B.planFrame({ enteredW: 20, radioW: 5 }), { entered: true, canSet: true }), /own power setting \(5 W now\).*The 20 W set for the beacon earlier is above that and is not used/);
  assert.match(B.armLine(B.planFrame({ enteredW: 5, radioW: 50 }), { entered: true, canSet: true }), /each frame sets the radio to 5 W/);
});

console.log(`\nWSPR beacon never raises the radio: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
