#!/usr/bin/env node
'use strict';
/**
 * PTT is checked against the Guest Pass on every kind of radio connection:
 * a radio with CAT, a Flex over the SmartSDR API, and a radio with no CAT
 * (keyed by the sound card's pin, by a serial line, or by its own VOX).
 * The dispatcher (handleRemotePtt) asks the pass once, before the key-down
 * sets anything up, and each link's own gate stays as the second check.
 *
 * A radio with no CAT cannot report its mode, frequency or power, so the rule
 * in lib/pass-enforcement.js applies: while a pass is live it does not
 * transmit. With no pass, or with the pass paused (the owner has the radio),
 * it keys as before.
 *
 * A refused key-down leaves the state "not transmitting": no time limit is
 * armed and the transmit state that opens the phone's audio to the radio is
 * never published.
 *
 * The dispatcher and the gates are run here as they stand in main.js, against
 * a fake radio and the real lib/pass-enforcement.js. Nothing real is keyed.
 *
 * Run: node test/ptt-pass-all-links-test.js
 */
const assert = require('assert');
const path = require('path');
const vm = require('vm');
const { readSrc } = require('./_src');
const PassEnforcementLib = require('../lib/pass-enforcement');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message || e)); }
}

const root = path.join(__dirname, '..');
const MAIN = readSrc(path.join(root, 'main.js'));

function fnBody(header) {
  const i = MAIN.indexOf('\n' + header);
  assert.ok(i >= 0, 'missing: ' + header);
  let depth = 0;
  for (let k = MAIN.indexOf(') {', i) + 2; k < MAIN.length; k++) {
    if (MAIN[k] === '{') depth++;
    else if (MAIN[k] === '}') { depth--; if (depth === 0) return MAIN.slice(i + 1, k + 1); }
  }
  throw new Error('unbalanced: ' + header);
}

function livePass(over = {}) {
  const pe = new PassEnforcementLib.PassEnforcement({ revalidateMs: 0, log: () => {} });
  pe._state = 'active';
  pe._pass = { code: 'TEST', guest_callsign: 'N0CALL', privilege_class: 'us_technician', privilege_class_short: 'tech', max_power_w: 25, ...over };
  pe._expiresAtMs = Date.now() + 3600_000;
  return pe;
}

/**
 * The dispatcher and its gates from main.js, in a sandbox. `o.target` is
 * settings.catTarget; `o.pass` a PassEnforcement or null; `o.flex` puts a
 * connected SmartSDR API in place of the CAT link.
 */
function shack(o = {}) {
  const calls = [];        // what reached the radio or a keying line
  const logs = [];
  const toGuest = [];      // messages to Guest Pass sessions
  const txStates = [];     // every published transmit state
  const limit = [];        // the stuck-transmit limit: 'arm' / 'disarm'
  const rec = (name) => (...a) => { calls.push([name, ...a]); };
  const cat = o.flex || (o.target && o.target.type === 'none') ? null : {
    connected: true, _transmitting: false,
    setTransmit: (s) => calls.push(['cat.setTransmit', s]),
    setModeOnly: (m) => calls.push(['cat.setModeOnly', m]),
    tune: (f, m) => calls.push(['cat.tune', f, m]),
    ...(o.cat || {}),
  };
  const smartSdr = o.flex ? {
    connected: true, canTune: true, mode: 'self',
    setActiveSlice: () => {}, setTxSlice: () => {},
    setTransmit: (s) => calls.push(['smartSdr.setTransmit', s]),
  } : null;
  const powerReadable = !!(o.flex || (cat && cat.connected));
  if (o.pass) o.pass._rigPowerReadable = () => powerReadable;
  const ctx = {
    calls, logs, toGuest, txStates, limit,
    console: { warn() {}, error() {}, log() {} },
    Date, Math, Number, String, setTimeout: () => 0, clearTimeout: () => {},
    settings: { catTarget: o.target || { type: 'serial', path: 'COM-TEST' }, licenseClass: '', ssbOverData: !!o.ssbOverData, rigs: [] },
    cat, smartSdr, passEnforcement: o.pass || null, PassEnforcementLib,
    Privileges: require('../lib/privileges'),
    FreedvPtt: require('../lib/freedv-ptt'),
    VoiceDataMode: require('../lib/voice-data-mode'),
    RigAudioJack: require('../lib/rig-audio-jack'),
    PttModeSwap: require('../lib/ptt-mode-swap'),
    YaesuLanTx: { ANY_HOLDER: 'any' },
    txAtQuit: { closing: false },
    listenSdr: { live: false, auto: false },
    win: null, vfoPopoutWin: null, jtcatPopoutWin: null, remoteAudioWin: null,
    remoteServer: {
      running: true, hasClient: () => true,
      sendToClient: () => {},
      sendToPassSessions: (m) => toGuest.push(m),
    },
    freedvEngine: null, ft8Engine: null, tciRig: null,
    autoIdleWinlinkActive: false, _phoneScanRun: null,
    // state the functions read and write
    _swrTripped: false, _externalAtuActive: false,
    _currentMode: o.mode || 'USB', _currentFreqHz: o.freqHz != null ? o.freqHz : 14250000,
    _currentSplit: false, _currentFreqOther: 0,
    _lastPowerReadback: o.watts ? { watts: o.watts, at: Date.now() } : null,
    // recorders and stand-ins for what the dispatcher calls on the way
    sendCatLog: (m) => logs.push(m),
    pushActivityState: () => {}, noteOwnerActivity: () => {}, idleRxOperatorTook: () => {},
    isRemoteMode: () => false, tciRigTarget: () => false, atuWizardActive: () => false,
    txAudioInputRefusal: () => null, askTxAudioInput: () => {},
    yaesuLanTxRefusal: () => null,
    passAskRadioPower: () => {}, passNoPowerOwnerNote: () => { calls.push(['owner told: no power report']); },
    detectRigType: () => (o.flex ? 'flex' : 'kenwood'),
    getActiveRigModel: () => null,
    getActiveRigModelName: () => '',
    activeRigAudioJack: () => ({ jack: 'data', voiceSwitch: false, rig: null }),
    pttModeReport: () => ({ data: false }),
    flexPttSliceIndex: () => 0, assertFlexTxDaxForTx: rec('flex dax on'), restoreFlexTxDax: () => {}, logFlexTxRfSummary: () => {},
    voiceTxCheckEnd: () => {}, sstvTxPowerBegin: rec('sstv power'), sstvTxPowerEnd: () => {},
    fakeItRestoreDial: () => {}, txMetersRestOnRx: () => {},
    cm108Ptt: (s) => { calls.push(['cm108Ptt', s]); return true; },
    nocatSerialPtt: (s) => { calls.push(['nocatSerialPtt', s]); },
    txLimitNote: (s) => limit.push(s ? 'arm' : 'disarm'),
    _broadcastEffectiveTxState: () => { txStates.push(ctx.read('_remoteTxState')); },
  };
  vm.createContext(ctx);
  vm.runInContext([
    'let _remoteTxState = false, _passTxBlockedAt = 0, _ownTxRefusedLogAt = 0, _ownTxRefusedLast = "", _ownTxRefused = null;',
    'let _yaesuLanTxNoticeAt = 0, _voiceTxCheck = null, _ssbOverDataYaesuWarned = false, _ssbOverDataFmAmWarned = false;',
    'let _ssbModeBeforePtt = null, _ssbFreqBeforePtt = 0, _modeSuppressUntil = 0, _pttKeySeq = 0, _pttKeyPending = null, _pttReleasePending = false;',
    'let _winlinkDataAskedFor = 0, _winlinkSessionSeq = 0, _pttDataHeldLoggedFor = 0, _flexTxRf = null;',
    'const _micJackPttLogged = new Set(); const _fakeIt = { active: false };',
    'const _yaesuLanTx = { owner: null };',
    // The DATA-mode confirm is not part of these cases: key at once, through the gate.
    'function pttKeyAfterDataMode(since, wait, emission) { return Promise.resolve(gatedSetTransmit(true, emission)); }',
    fnBody('function pttAudioActive('),
    fnBody('function effectiveTxFreqHz('),
    fnBody('function passPowerState('),
    fnBody('function passTxBlocked('),
    fnBody('function passTxJustBlocked('),
    fnBody('function ownTxPrivilegeRefused('),
    fnBody('function passTxAllowed('),
    fnBody('function gatedSetTransmit('),
    fnBody('function gatedSmartSdrTransmit('),
    fnBody('function handleRemotePtt('),
    'this.ptt = handleRemotePtt; this.read = (n) => eval(n); this.passTxJustBlocked = passTxJustBlocked;',
  ].join('\n'), ctx);
  return ctx;
}

const keyedLine = { cm108: 'cm108Ptt', serial: 'nocatSerialPtt' };
const NO_CAT = [
  ['the sound card\'s PTT pin', { type: 'none', ptt: 'cm108' }],
  ['a serial PTT line', { type: 'none', ptt: 'serial', pttPort: 'COM-TEST' }],
  ['the radio\'s own VOX', { type: 'none', ptt: 'vox' }],
];

function assertNotTransmitting(s, what) {
  assert.strictEqual(s.read('_remoteTxState'), false, what + ': the state says transmitting');
  assert.ok(!s.limit.includes('arm'), what + ': the stuck-transmit limit was armed');
  assert.ok(!s.txStates.includes(true), what + ': a transmit state was published (it opens the phone\'s audio to the radio)');
}

// --- a radio with no CAT -------------------------------------------------------
for (const [name, target] of NO_CAT) {
  test(`no CAT, ${name}: with a live Guest Pass the key-down is refused and nothing is keyed`, () => {
    // 28.400 MHz phone is inside a Technician pass: the refusal is the rule for
    // a radio that cannot report its power, not the frequency.
    const s = shack({ target, pass: livePass(), freqHz: 28400000 });
    assert.strictEqual(s.ptt(true, { voice: true }), false, 'the dispatcher says refused');
    assert.deepStrictEqual(s.calls.filter((c) => /Ptt$/.test(c[0])), [], 'no keying line moved');
    assertNotTransmitting(s, name);
    // The guest is told, in the words every other refused PTT gets.
    assert.strictEqual(s.toGuest.length, 1);
    assert.strictEqual(s.toGuest[0].type, 'tune-blocked');
    assert.strictEqual(s.toGuest[0].reason, 'This rig does not expose TX power over CAT. TX is disabled during the pass session.');
    assert.ok(s.passTxJustBlocked(), 'the phone\'s PTT handler answers ptt-applied false');
    assert.ok(s.calls.some((c) => c[0] === 'owner told: no power report'), 'the owner is told why');
  });

  test(`no CAT, ${name}: a release always goes through during a live pass`, () => {
    const s = shack({ target, pass: livePass() });
    s.ptt(false);
    if (keyedLine[target.ptt]) assert.deepStrictEqual(s.calls.filter((c) => /Ptt$/.test(c[0])), [[keyedLine[target.ptt], false]]);
    assert.deepStrictEqual(s.limit, ['disarm']);
    assert.strictEqual(s.toGuest.length, 0);
  });

  test(`no CAT, ${name}: with the pass paused (the owner has the radio) it keys`, () => {
    const p = livePass(); p._state = 'paused';
    const s = shack({ target, pass: p });
    assert.notStrictEqual(s.ptt(true, { voice: true }), false);
    if (keyedLine[target.ptt]) assert.deepStrictEqual(s.calls.filter((c) => /Ptt$/.test(c[0])), [[keyedLine[target.ptt], true]]);
    assert.strictEqual(s.read('_remoteTxState'), true);
    assert.deepStrictEqual(s.limit, ['arm']);
    assert.deepStrictEqual(s.txStates, [true], 'the phone\'s voice is passed to the radio');
  });

  test(`no CAT, ${name}: with no pass at all it keys and un-keys as before`, () => {
    for (const p of [null, Object.assign(livePass(), { _state: 'idle', _pass: null })]) {
      const s = shack({ target, pass: p });
      assert.notStrictEqual(s.ptt(true, { voice: true }), false);
      assert.strictEqual(s.read('_remoteTxState'), true);
      s.ptt(false);
      assert.strictEqual(s.read('_remoteTxState'), false);
      if (keyedLine[target.ptt]) assert.deepStrictEqual(s.calls.filter((c) => /Ptt$/.test(c[0])), [[keyedLine[target.ptt], true], [keyedLine[target.ptt], false]]);
      assert.deepStrictEqual(s.limit, ['arm', 'disarm']);
      assert.deepStrictEqual(s.txStates, [true, false]);
      assert.strictEqual(s.toGuest.length, 0);
    }
  });
}

test('no CAT: a pass that has just ended refuses too, until it settles', () => {
  const p = livePass(); p._state = 'ended';
  const s = shack({ target: { type: 'none', ptt: 'cm108' }, pass: p });
  assert.strictEqual(s.ptt(true, { voice: true }), false);
  assertNotTransmitting(s, 'ended');
});

// --- a radio with CAT ----------------------------------------------------------
test('CAT: a key-down the pass refuses keys nothing, changes no mode, and the state stays "not transmitting"', () => {
  // Phone on 14.250 MHz is outside a Technician pass. SSB-over-DATA is on, so
  // an accepted key-down would switch the mode first.
  const s = shack({ pass: livePass(), ssbOverData: true, watts: 20 });
  assert.strictEqual(s.ptt(true, { audio: true, voice: true }), false);
  assert.deepStrictEqual(s.calls, [], 'nothing went to the radio: ' + JSON.stringify(s.calls));
  assertNotTransmitting(s, 'CAT');
  assert.strictEqual(s.toGuest.length, 1, 'the guest is told once');
  assert.ok(/^Out of band: 14\.25/.test(s.toGuest[0].reason), s.toGuest[0].reason);
});

test('CAT: a key-down the pass allows keys, and the state says transmitting', () => {
  const s = shack({ pass: livePass(), freqHz: 28400000, watts: 20 });
  assert.notStrictEqual(s.ptt(true, { voice: true }), false);
  assert.deepStrictEqual(s.calls, [['cat.setTransmit', true]]);
  assert.strictEqual(s.read('_remoteTxState'), true);
  assert.deepStrictEqual(s.limit, ['arm']);
  s.ptt(false);
  assert.deepStrictEqual(s.calls[1], ['cat.setTransmit', false]);
  assert.strictEqual(s.read('_remoteTxState'), false);
});

test('CAT: over the pass\'s power cap is refused the same way', () => {
  const s = shack({ pass: livePass({ max_power_w: 5 }), freqHz: 28400000, watts: 50 });
  assert.strictEqual(s.ptt(true, { voice: true }), false);
  assert.deepStrictEqual(s.calls, []);
  assertNotTransmitting(s, 'over the cap');
});

test('CAT: no pass, the owner keys as before', () => {
  const s = shack({ pass: null });
  assert.notStrictEqual(s.ptt(true, { voice: true }), false);
  assert.deepStrictEqual(s.calls, [['cat.setTransmit', true]]);
  assert.strictEqual(s.read('_remoteTxState'), true);
});

// --- a Flex over the SmartSDR API -------------------------------------------------
test('Flex: a key-down the pass refuses keys nothing and the state stays "not transmitting"', () => {
  const s = shack({ flex: true, target: { type: 'tcp', host: '127.0.0.1', port: 5002 }, pass: livePass(), watts: 20 });
  assert.strictEqual(s.ptt(true, { voice: true }), false);
  assert.deepStrictEqual(s.calls, [], 'no transmit command and no TX audio source change: ' + JSON.stringify(s.calls));
  assertNotTransmitting(s, 'Flex');
  assert.strictEqual(s.toGuest.length, 1);
});

test('Flex: a key-down the pass allows keys', () => {
  const s = shack({ flex: true, target: { type: 'tcp', host: '127.0.0.1', port: 5002 }, pass: livePass(), freqHz: 28400000, watts: 20 });
  assert.notStrictEqual(s.ptt(true, { voice: true }), false);
  assert.ok(s.calls.some((c) => c[0] === 'smartSdr.setTransmit' && c[1] === true));
  assert.strictEqual(s.read('_remoteTxState'), true);
  assert.deepStrictEqual(s.limit, ['arm']);
});

// --- the link's own gate, as the second check -------------------------------------
test('a key-down the link gate refuses leaves the state "not transmitting" and is released', () => {
  // RTS on the CAT port, on a link that cannot move the line: the gate refuses.
  const s = shack({ target: { type: 'serial', path: 'COM-TEST', ptt: 'rts' }, pass: null });
  assert.strictEqual(s.ptt(true, { voice: true }), false);
  assert.ok(!s.calls.some((c) => c[0] === 'cat.setTransmit' && c[1] === true), 'not keyed over CAT either');
  assertNotTransmitting(s, 'link gate');
  assert.deepStrictEqual(s.limit, ['disarm'], 'the release ran once, so nothing this key-down set up is left behind');
});

test('the pass is asked by the dispatcher before the no-CAT branch, and the link gates still ask', () => {
  const body = fnBody('function handleRemotePtt(');
  const ask = body.indexOf('if (state && !passTxAllowed(pttEmission || _currentMode)) return false;');
  assert.ok(ask > 0, 'the dispatcher asks the pass');
  assert.ok(ask < body.indexOf("if (target && target.type === 'none') {"), 'before the no-CAT branch');
  assert.ok(ask < body.indexOf('cat.setModeOnly('), 'before any mode change');
  assert.ok(ask > body.indexOf('if (state && ownTxPrivilegeRefused('), 'after the owner\'s own licence check');
  for (const fn of ['function gatedSetTransmit(', 'function gatedSmartSdrTransmit(']) {
    assert.ok(/passEnforcement\.interceptCatCommand\(\{ type: 'tx_enable'/.test(fnBody(fn)), fn);
  }
});

test('the phone\'s PTT handler closes the Icom LAN voice it opened when the key-down is refused', () => {
  const at = MAIN.indexOf("remoteServer.on('ptt', ({ state }) => {");
  const body = MAIN.slice(at, MAIN.indexOf("remoteServer.on('scan-control'", at));
  assert.ok(/handleRemotePtt\(state, \{ \.\.\.icomLanVoicePttOpts\(\), voice: true \}\);\n\s*if \(state && !_remoteTxState\) icomNetworkVoiceTx\(false, /.test(body));
});

console.log(`\nPTT and the Guest Pass on every radio connection: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
