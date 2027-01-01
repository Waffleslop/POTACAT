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
    settings: { catTarget: o.target || { type: 'serial', path: 'COM-TEST' }, licenseClass: o.licenseClass || '', ssbOverData: !!o.ssbOverData, rigs: [] },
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
    pttConfirmRestore: () => Promise.resolve(),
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
    'let _remoteTxState = false, _passTxBlockedAt = 0, _passTxBlockedWhy = "", _ownTxRefusedLogAt = 0, _ownTxRefusedLast = "", _ownTxRefused = null;',
    'let _yaesuLanTxNoticeAt = 0, _voiceTxCheck = null, _ssbOverDataYaesuWarned = false, _ssbOverDataFmAmWarned = false;',
    'let _ssbModeBeforePtt = null, _ssbFreqBeforePtt = 0, _modeSuppressUntil = 0, _pttKeySeq = 0, _pttKeyPending = null, _pttReleasePending = false;',
    'let _winlinkDataAskedFor = 0, _winlinkSessionSeq = 0, _pttDataHeldLoggedFor = 0, _flexTxRf = null;',
    'const _micJackPttLogged = new Set(); const _fakeIt = { active: false };',
    'const _yaesuLanTx = { owner: null };',
    // The wait for the DATA mode is not part of these cases: the key-down that follows it is.
    'function pttKeyAfterDataMode(since, wait, emission) { return Promise.resolve().then(() => pttKeyLate(emission)); }',
    fnBody('function pttKeyLate('),
    fnBody('function pttAudioActive('),
    fnBody('function effectiveTxFreqHz('),
    fnBody('function passPowerState('),
    fnBody('function passTxBlocked('),
    fnBody('function passTxJustBlocked('),
    fnBody('function ownTxPrivilegeRefused('),
    fnBody('function passTxAllowed('),
    fnBody('function passAllowsTx('),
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

test('the dispatcher asks the Guest Pass once for every radio connection, and each link gate asks too', () => {
  const body = fnBody('function handleRemotePtt(');
  const ask = body.indexOf('if (state && !passAllowsTx(pttEmission || _currentMode, opts.freqHz)) return false;');
  assert.ok(ask > 0, 'the dispatcher asks the pass, at the frequency this key-down transmits on');
  assert.ok(ask < body.indexOf("if (target && target.type === 'none') {"), 'for every kind of connection');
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

test('the VFO window\'s PTT closes the Icom LAN voice it opened when the key-down is refused', () => {
  assert.ok(/handleRemotePtt\(!!state, \{ \.\.\.icomLanVoicePttOpts\(\), voice: true \}\);[^\n]*\n\s*if \(state && !_remoteTxState\) icomNetworkVoiceTx\(false, 'VFO window PTT refused'\);/.test(MAIN));
});

// --- the frequency a key-down is judged at ------------------------------------------
test('a JTCAT slice is judged at its own frequency, once: a Technician keys FT8 on 28.074 with the dial on 14.074', () => {
  const s = shack({ flex: true, target: { type: 'tcp', host: '127.0.0.1', port: 5002 }, pass: null, licenseClass: 'us_technician', freqHz: 14074000, mode: 'DIGU' });
  assert.notStrictEqual(s.ptt(true, { emission: 'DATA', freqHz: 28074000, txKind: 'ft8' }), false, s.logs.join(' | '));
  assert.ok(s.calls.some((c) => c[0] === 'smartSdr.setTransmit' && c[1] === true), 'keyed');
  assert.ok(!s.logs.some((l) => /Refused/.test(l)), s.logs.join(' | '));
});

test('and is refused where that slice is outside the class, whatever the dial says', () => {
  const s = shack({ flex: true, target: { type: 'tcp', host: '127.0.0.1', port: 5002 }, pass: null, licenseClass: 'us_technician', freqHz: 28074000, mode: 'DIGU' });
  assert.strictEqual(s.ptt(true, { emission: 'DATA', freqHz: 14074000, txKind: 'ft8' }), false);
  assert.deepStrictEqual(s.calls, []);
  assert.ok(s.logs.some((l) => /14\.074/.test(l)), s.logs.join(' | '));
});

test('the Guest Pass judges the same frequency the licence check does', () => {
  const pe = livePass();
  const seen = [];
  const real = pe.interceptCatCommand.bind(pe);
  pe.interceptCatCommand = (c) => { seen.push(c.freqHz); return real(c); };
  const s = shack({ pass: pe, freqHz: 14074000, mode: 'USB-D', watts: 20 });
  s.ptt(true, { emission: 'DATA', freqHz: 28074000 });
  assert.strictEqual(seen[0], 28074000, 'the dispatcher asked the pass at the transmit frequency: ' + seen.join(','));
  const s2 = shack({ pass: pe, freqHz: 28074000, mode: 'USB-D', watts: 20 });
  seen.length = 0;
  s2.ptt(true, { emission: 'DATA' });
  assert.strictEqual(seen[0], 28074000, 'with no frequency given it is the dial');
});

// --- tones: FT8, JS8, PSK, JTTY and the rest of JTCAT --------------------------------
test('a refused JTCAT key-down comes back as refused on a radio that keys on audio (VOX, "the interface keys it")', () => {
  // 14.074 MHz data is outside a Technician pass.
  for (const target of [{ type: 'none', ptt: 'vox' }, { type: 'serial', path: 'COM-TEST', ptt: 'vox' }]) {
    const s = shack({ target, pass: livePass(), freqHz: 14074000, mode: 'USB', watts: 20 });
    assert.strictEqual(s.ptt(true, { audio: true, emission: 'DATA', txKind: 'ft8' }), false, JSON.stringify(target));
    assertNotTransmitting(s, 'JTCAT, ' + target.type);
    assert.strictEqual(s.toGuest.length, 1, 'the guest is told why');
  }
});

test('"the interface keys it" on a CAT radio: a key-down the pass allows goes ahead', () => {
  const s = shack({ target: { type: 'serial', path: 'COM-TEST', ptt: 'vox' }, pass: livePass(), freqHz: 28074000, mode: 'USB', watts: 20 });
  assert.notStrictEqual(s.ptt(true, { audio: true, emission: 'DATA', txKind: 'ft8' }), false);
  assert.strictEqual(s.read('_remoteTxState'), true);
});

test('both JTCAT transmit handlers stop at a refused key-down, before any audio is handed on', () => {
  const single = MAIN.slice(MAIN.indexOf("ft8Engine.on('tx-start', (data) => {"), MAIN.indexOf("ft8Engine.on('tx-end', () => {"));
  const k = single.search(/if \(!tciDirectTx && handleRemotePtt\(true, \{[^\n]*\}\) === false\) \{\n[^\n]*\n\s*jtcatRefuseTx\(jtcatPttRefused\(\)\);[^\n]*\n\s*return;/);
  assert.ok(k > 0, 'the single-radio handler');
  for (const audio of ["'jtcat-tx-audio'", 'armJtcatTxFailsafe(', 'k4JtcatTx(k4Over', 'smartSdrAudio.']) {
    const at = single.indexOf(audio, k);
    assert.ok(at > k, audio + ' comes after the refusal check');
    assert.ok(single.slice(single.indexOf('const modeForTx'), k).indexOf(audio) < 0, audio + ' is not reached before it');
  }
  const at = MAIN.indexOf("engine.on('tx-start', (data) => {");
  const multi = MAIN.slice(at, MAIN.indexOf("engine.on('tx-end', () => {", at));
  const m = multi.search(/const keyed = handleRemotePtt\(true, \{ emission: 'DATA', freqHz: [^\n]*\}\);\n\s*if \(keyed === false\) \{\n\s*jtcatPttRefused\(\);[^\n]*\n\s*if \(engine\._txActive\) engine\.txComplete\(\);\n\s*return;/);
  assert.ok(m > 0, 'the multi-slice handler');
  assert.ok(multi.indexOf("'jtcat-tx-audio'") > m && multi.indexOf("'jtcat-tx-audio'", 0) === multi.lastIndexOf("'jtcat-tx-audio'"));
});

test('the JTCAT window and the log get the reason the over was not sent', () => {
  const R = require('../lib/jtcat-ptt-refused');
  assert.strictEqual(R.reason({ passJustBlocked: true, passWhy: 'Out of band: 14.074 MHz' }), 'Guest Pass: Out of band: 14.074 MHz');
  assert.ok(/Guest Pass/.test(R.reason({ passJustBlocked: true })));
  assert.strictEqual(R.reason({ passJustBlocked: false, own: { why: 'outside the class', at: 1000 }, now: 1100 }), 'outside the class');
  assert.strictEqual(R.reason({ passJustBlocked: false, own: { why: 'old', at: 1000 }, now: 9000 }), R.GENERIC);
  assert.strictEqual(R.reason({}), R.GENERIC);
  const sent = [], logs = [];
  const ctx = { JtcatPttRefused: R, Date, sendCatLog: (m) => logs.push(m), passTxJustBlocked: () => true,
    jtcatPopoutWin: { isDestroyed: () => false, webContents: { send: (ch, m) => sent.push([ch, m]) } } };
  vm.createContext(ctx);
  vm.runInContext('let _passTxBlockedWhy = "Out of band: 14.074 MHz", _ownTxRefused = null;\n' + fnBody('function jtcatPttRefused(') + '\nthis.why = jtcatPttRefused();', ctx);
  assert.strictEqual(ctx.why, 'Guest Pass: Out of band: 14.074 MHz');
  assert.strictEqual(JSON.stringify(sent), JSON.stringify([['jtcat-qso-state', { phase: 'error', error: ctx.why }]]));
  assert.ok(logs[0].includes(ctx.why));
  // What the pass said is kept by the same step that tells the guest.
  assert.ok(/_passTxBlockedAt = Date\.now\(\); _passTxBlockedWhy = \(res && res\.userVisible\) \|\| '';/.test(fnBody('function passTxBlocked(')));
});

// --- a key-down that waited for the DATA mode -----------------------------------------
const later = [];
later.push(['a key-down that waited for the DATA mode and is then refused at the link ends "not transmitting"', async () => {
  // A picture is sent in DATA mode: the mode is switched and the radio is keyed once it reports it. RTS
  // keying on a link that cannot move the line: the gate refuses at that point.
  const s = shack({ target: { type: 'serial', path: 'COM-TEST', ptt: 'rts' }, pass: null });
  s.ptt(true, { audio: true, forceDataMode: true, emission: 'SSTV', txKind: 'sstv' });
  assert.ok(s.calls.some((c) => c[0] === 'cat.setModeOnly'), 'the mode was switched first: ' + JSON.stringify(s.calls));
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(s.read('_remoteTxState'), false, 'the state does not say transmitting: ' + JSON.stringify(s.calls) + s.logs.join(' | '));
  assert.strictEqual(s.txStates[s.txStates.length - 1], false, 'and the last state published is receive');
  assert.strictEqual(s.limit[s.limit.length - 1], 'disarm', 'the time limit is not left armed');
  assert.ok(s.calls.filter((c) => c[0] === 'cat.setModeOnly').length >= 2, 'the mode is put back');
}]);
later.push(['a key-down that waited for the DATA mode and is accepted stays keyed', async () => {
  const s = shack({ pass: null });
  s.ptt(true, { audio: true, forceDataMode: true, emission: 'SSTV', txKind: 'sstv' });
  assert.ok(s.calls.some((c) => c[0] === 'cat.setModeOnly'), 'the mode was switched first');
  await new Promise((r) => setImmediate(r));
  assert.ok(s.calls.some((c) => c[0] === 'cat.setTransmit' && c[1] === true));
  assert.strictEqual(s.read('_remoteTxState'), true);
}]);
test('the wait for the DATA mode keys through that same step on both of its paths', () => {
  const body = fnBody('function pttKeyAfterDataMode(');
  assert.strictEqual((body.match(/pttKeyLate\(emission\)/g) || []).length, 2);
  assert.ok(!/gatedSetTransmit\(true/.test(body));
});

(async () => {
  for (const [name, fn] of later) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message || e)); }
  }
  console.log(`\nPTT and the Guest Pass on every radio connection: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})();
