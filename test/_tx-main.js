'use strict';
/**
 * Runs the main process's own transmit functions against a fake radio
 * (refactoring plan phase E; docs/transmit-paths.md).
 *
 * main.js cannot be loaded in a test: it starts Electron. The functions that
 * decide what is keyed and what is let go (handleRemotePtt, gatedSetTransmit,
 * the stuck-transmit limit, the rig-switch release, ...) are found BY NAME in
 * main.js or any main/*.js file with the parser inside Node, and their own
 * text is run here. Everything they reach for is one of three things, all
 * listed in this file:
 *   - a real lib/ module (found from main.js's own `const X = require('./lib/..')`),
 *   - the real radio objects on a fake link (test/_tx-trace.js),
 *   - a named stand-in: a state value, or a recorder that writes one line to
 *     the trace when main.js calls it.
 * A name on a traced path that is none of these stops the scenario with
 * "not provided": the function changed what it reaches for, and whoever
 * changed it decides what the stand-in is. Nothing is guessed.
 *
 * A function may move to another file and the traces still run, as long as it
 * keeps its name. That is the point: the trace must be identical after a move.
 *
 * Needs `node --expose-internals` (the parser); trace tests restart themselves
 * with it (respawn below).
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { readFileOnly } = require('./_src');

const ROOT = path.join(__dirname, '..');

/** Restart the test file with --expose-internals when it was started without. */
function respawn(file) {
  if (process.execArgv.includes('--expose-internals')) return;
  const r = require('child_process').spawnSync(process.execPath, ['--expose-internals', file, ...process.argv.slice(2)], { stdio: 'inherit' });
  process.exit(r.status == null ? 1 : r.status);
}

// ── find the code ─────────────────────────────────────────────────────────
let sources = null;
function mainSources() {
  if (sources) return sources;
  const { parse } = require('../scripts/js-names');
  const files = ['main.js'];
  const dir = path.join(ROOT, 'main');
  if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir).sort()) if (f.endsWith('.js')) files.push('main/' + f);
  sources = files.map((f) => {
    const text = readFileOnly(path.join(ROOT, f));
    return { file: f, text, ast: parse(text) };
  });
  return sources;
}
function walk(node, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const k of Object.keys(node)) {
    if (k === 'loc') continue;
    const v = node[k];
    if (Array.isArray(v)) for (const x of v) walk(x, visit);
    else if (v && typeof v.type === 'string') walk(v, visit);
  }
}
// One pass over the main process: every named function, every
// remoteServer.on('<event>', handler), every `const <name> = ...`.
let index = null;
function mainIndex() {
  if (index) return index;
  index = new Map();
  const put = (key, file, text, n) => { if (!index.has(key)) index.set(key, []); index.get(key).push({ file, text: text.slice(n.start, n.end) }); };
  for (const s of mainSources()) {
    walk(s.ast, (n) => {
      if (n.type === 'FunctionDeclaration' && n.id) put('function ' + n.id.name, s.file, s.text, n);
      else if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && n.callee.object.type === 'Identifier'
        && n.callee.object.name === 'remoteServer' && n.callee.property.name === 'on' && n.arguments[0] && typeof n.arguments[0].value === 'string' && n.arguments[1]) {
        put('on ' + n.arguments[0].value, s.file, s.text, n.arguments[1]);
      } else if (n.type === 'VariableDeclaration' && n.declarations.length === 1) {
        const d = n.declarations[0];
        if (d.id.type === 'Identifier') put('const ' + d.id.name, s.file, s.text, n);
        else if (d.init && d.init.type === 'Identifier') put('parts of ' + d.init.name, s.file, s.text, n);
      }
    });
  }
  return index;
}
function findOne(key, what) {
  const hits = mainIndex().get(key) || [];
  if (hits.length !== 1) throw new Error(`${what}: found ${hits.length} times in main.js and main/ (${hits.map((h) => h.file).join(', ') || 'nowhere'}); the trace harness needs it exactly once`);
  return hits[0].text;
}
/** The text of `function name(...) {...}`, wherever it lives. */
function functionText(name) { return findOne('function ' + name, `function ${name}`); }
/** The handler in `remoteServer.on('<event>', handler)`. */
function serverHandlerText(event) { return findOne('on ' + event, `remoteServer.on('${event}')`); }
/** The statement `const <name> = ...;` (a wiring line). */
function constText(name) { return findOne('const ' + name, `const ${name}`); }
/** The line that takes txAtQuit and the sound-card pin out of closeRelease. */
function closeReleaseParts() { return findOne('parts of closeRelease', 'const { ... } = closeRelease'); }
/** main.js's own `const Name = require('./lib/x')`: the real module. */
function realLib(name) {
  for (const s of mainSources()) {
    const m = new RegExp(`(?:^|\\n)\\s*const ${name} = require\\('\\.\\.?/(lib/[\\w./-]+)'\\)`).exec(s.text);
    if (m) return require(path.join(ROOT, m[1]));
  }
  return undefined;
}

// ── what is run for real, and what stands in ──────────────────────────────
/** Run from main's own text. */
const REAL_FUNCTIONS = [
  'handleRemotePtt', 'gatedSetTransmit', 'gatedSmartSdrTransmit',
  'txLimit', 'txLimitNote', 'txLimitTrip', 'pttRouteLabel',
  'releaseTxBeforeRigSwitch', 'passLeaseStopTransmitters', 'tripSwrGuard', 'swrGuardMax', 'sstvHaltTxNow', 'cancelAllCwSends',
  'passTxAllowed', 'ownTxPrivilegeRefused', 'passTxBlocked', 'passTxJustBlocked',
  '_isEffectivelyTransmitting', 'activeRigAudioJack', 'txAudioInputRefusal',
  'yaesuLanTxRefusal', 'yaesuLanVoiceRoute', 'pttAudioActive', 'effectiveTxFreqHz', 'passPowerState', 'detectRigType',
];
const REAL_HANDLERS = ['ptt', 'estop'];
/** Real lib/ modules main.js holds under these names. */
const REAL_LIBS = ['FreedvPtt', 'ListenSource', 'PttModeSwap', 'RigAudioJack', 'RigFamily', 'VoiceDataMode', 'YaesuLanTx', 'TxLimitLib',
  'RigSwitchTxRelease', 'PassEnforcementLib', 'Privileges', 'ScanRun', 'TxAudioInput', 'SwrGuard'];

/**
 * What main.js calls on the way to keying or unkeying that is not run here.
 * Each writes `call <name>(<arguments>)` to the trace, in order with the radio
 * commands, so a release route that is dropped or moved shows as a difference.
 * The value is what the stand-in returns.
 */
const RECORDED = {
  nocatSerialPtt: undefined,       // RTS/DTR on the interface's own port, no CAT
  keyRemoteShack: true,            // driving a remote shack
  tciRigPtt: false,                // a TCI rig: handleRemotePtt hands over
  forceReleaseIcomNetworkTx: undefined,
  releaseAllYaesuLanTx: undefined,
  endYaesuLanTx: undefined,
  jtcatHaltTxNow: [],
  stopJtcatTune: undefined,
  stopFullAutoCq: undefined,
  setJtcatHuntMode: undefined,
  setWsprBeacon: undefined,
  aprsRfAbort: undefined,
  winlinkAbortSession: undefined,
  winlinkListenTxFault: undefined,
  k4SstvTxCancel: undefined,
  sstvQuietCancel: undefined,
  abortCwPersistentText: undefined,
  dropCwKeyLine: undefined,
  stopCwSidetoneCopy: undefined,
  pttKeyAfterDataMode: Promise.resolve(true),
  pttConfirmRestore: Promise.resolve({ ok: true }),
  tciRigVoicePtt: '',
};
/** Called on these paths, with nothing to do with what the radio is sent: quiet. */
const QUIET = ['sendCatLog', 'pushActivityState', 'noteOwnerActivity', 'idleRxOperatorTook', 'voiceTxCheckEnd', 'txMetersRestOnRx',
  'sstvTxPowerBegin', 'sstvTxPowerEnd', 'fakeItRestoreDial', 'logFlexTxRfSummary', '_resetK4TxBuf', '_broadcastEffectiveTxState',
  'askTxAudioInput', 'passAskRadioPower', 'passNoPowerOwnerNote', 'noteRemoteTxPress', 'assertFlexTxDaxForTx', 'restoreFlexTxDax',
  'txNoteOwnRelease', 'broadcastRemoteRadioStatus', 'swrGuardAnnounce', 'pushSstvRigState', 'pushVfoSwrState'];
/** Messages to a window that stop a transmission's audio or key a pin: recorded. Every other window message is quiet. */
const WINDOW_CHANNELS = new Set(['stop-voice-macro', 'cm108-ptt', 'sstv-abort-tx', 'jtcat-tx-abort']);

function fakeWindow(trace, name) {
  return {
    isDestroyed: () => false,
    isMinimized: () => false,
    restore() {},
    webContents: { send: (channel, arg) => { if (WINDOW_CHANNELS.has(channel)) trace.add('window', `${name} <- ${channel}${arg === undefined ? '' : ' ' + JSON.stringify(arg)}`); } },
  };
}
function fakeServer(trace) {
  return {
    running: true,
    _pttActive: false,
    hasClient: () => true,
    sendToClient() {},
    sendToPassSessions() {},
    broadcastSstvTxStatus() {},
    forcePttRelease(message) { this._pttActive = false; trace.add('call', `remoteServer.forcePttRelease(${message === undefined ? '' : JSON.stringify(message)})`); },
  };
}

/**
 * The main process as far as transmit goes, for one scenario.
 * @param {object} o
 * @param {object} o.trace     the scenario's Trace
 * @param {object} [o.rig]     a RigController from makeRig (becomes `cat`)
 * @param {object} [o.flex]    a SmartSdrClient from makeFlex (becomes `smartSdr`)
 * @param {object} [o.model]   the active rig's model (lib/rig-models.js)
 * @param {object} [o.catTarget]  settings.catTarget
 * @param {object} [o.set]     any other name to set or replace
 */
let bodyText = '';
let dialogTrace = null; // main/tx-at-quit.js is loaded once: its warning goes to the scenario running now
function makeMain(o) {
  const trace = o.trace;
  dialogTrace = trace;
  const catTarget = o.catTarget || { type: 'serial', path: 'FAKE' };
  const scope = Object.create(null);
  const missing = [];

  for (const n of REAL_LIBS) {
    const lib = realLib(n);
    if (!lib) throw new Error(`main.js no longer holds lib module "${n}" under that name: update REAL_LIBS in test/_tx-main.js`);
    scope[n] = lib;
  }
  for (const [n, ret] of Object.entries(RECORDED)) {
    scope[n] = (...args) => { trace.add('call', `${n}(${args.map((a) => JSON.stringify(a)).join(', ')})`); return ret; };
  }
  for (const n of QUIET) scope[n] = () => {};

  Object.assign(scope, {
    // The radio.
    cat: o.rig || null,
    smartSdr: o.flex || null,
    smartSdrAudio: null,
    settings: { catTarget, rigs: [{ id: 'rig1', model: (o.model && o.model.name) || '', catTarget }], activeRigId: 'rig1', audioSource: '', ssbOverData: false, licenseClass: '', ...(o.settings || {}) },
    getActiveRigModel: () => o.model || null,
    getActiveRigModelName: () => (o.model && o.model.name) || '',
    getFlexSliceIndex: () => 0,
    flexPttSliceIndex: () => 0,
    // The windows and the ECHOCAT server.
    win: fakeWindow(trace, 'main window'),
    vfoPopoutWin: null, jtcatPopoutWin: null, sstvPopoutWin: null, remoteAudioWin: null,
    remoteServer: fakeServer(trace),
    // State, as main.js starts it.
    _currentMode: 'USB', _currentFreqHz: 14250000, _currentFreqOther: 0, _currentSplit: false, _lastPowerReadback: null,
    _remoteTxState: false, _pttReleasePending: false, _pttKeySeq: 0, _pttKeyPending: null, _pttLineError: null,
    _swrTripped: false, _swrGuardHits: 0, _swrTrippedBand: '', _swrTripMessage: '', _swrTripSwr: 0, _swrAtuFailed: false, _swrClearOkRun: 0,
    _atuSweepSinceTrip: false, _swrAutoTuneFailedBand: '', _swrLastAutoTune: 0, freqToBand: () => '20m', winlinkSessionActive: () => false,
    _externalAtuActive: false, _cwTxLockoutUntilMs: 0, _cwTxLockoutTimer: null,
    _ssbModeBeforePtt: null, _ssbFreqBeforePtt: 0, _ssbOverDataYaesuWarned: false, _ssbOverDataFmAmWarned: false,
    _modeSuppressUntil: 0, _voiceTxCheck: null, _flexTxRf: null, _micJackPttLogged: new Set(),
    _pttDataHeldLoggedFor: -1, _winlinkDataAskedFor: -1, _winlinkSessionSeq: 0, _yaesuLanTxNoticeAt: 0,
    _fakeIt: { active: false }, _phoneScanRun: null, _txLimit: null, _passTxBlockedAt: 0,
    _ownTxRefused: null, _ownTxRefusedLast: '', _ownTxRefusedLogAt: 0, _echoTxOutputBlocked: false,
    _lastCwSendText: '', _lastCwSendAt: 0, _cwPythonProc: null, _activeRigModelBase: null,
    listenSdr: { live: false, auto: false, hz: 0 },
    jtcatTuneState: { active: false }, jtcatFullAutoCq: false, jtcatAutoCqMode: 'off', jtcatWsprBeaconTimer: null,
    autoIdleWinlinkActive: false,
    // Nothing else is running unless the scenario says so.
    passEnforcement: null, freedvEngine: null, ft8Engine: null, mercuryClient: null, keyer: null, winKeyer: null, tciRig: null,
    isRemoteMode: () => false, tciRigTarget: () => null, atuWizardActive: () => false,
    jtcatAnyTxActive: () => false, wsprBeaconArmed: () => false,
    voicePttRoute: () => 'local', icomNetworkVoiceTx: () => false, yaesuLanVoicePtt: () => false, icomLanVoicePttOpts: () => ({}),
    pttModeReport: () => null,
    cwMacroVars: { stopDeviceCwText() { trace.add('call', 'cwMacroVars.stopDeviceCwText()'); } },
    customCatReader: { afterPress() {} },
    HEADLESS: true,
    console: { log() {}, warn() {}, error: (...a) => trace.add('console.error', a.map(String).join(' ')) },
  });
  scope._yaesuLanTx = new scope.YaesuLanTx.YaesuLanTxGate();
  Object.assign(scope, o.set || {});

  const proxy = new Proxy(scope, {
    has: (_t, k) => typeof k === 'string' && k !== '__build',
    get(t, k) {
      if (typeof k !== 'string') return undefined;
      if (k in t) return t[k];
      if (k in globalThis) return globalThis[k];
      if (!missing.includes(k)) missing.push(k);
      throw new ReferenceError(`"${k}" is not provided to the trace harness: main.js now uses it on this path. Add it to test/_tx-main.js as a real module, a state value or a recorded stand-in, then read the trace again.`);
    },
    set(t, k, v) { t[k] = v; return true; },
  });

  // `require` as the wiring line for main/tx-at-quit.js sees it: the real file, with Electron's dialog replaced.
  scope.require = (id) => {
    if (id === './main/tx-at-quit') {
      const load = Module._load;
      Module._load = function (rid, ...rest) { return rid === 'electron' ? { dialog: { showMessageBox: async (box) => { if (dialogTrace) dialogTrace.add('dialog', JSON.stringify(box.message)); } } } : load.call(this, rid, ...rest); };
      try { return require(path.join(ROOT, 'main', 'tx-at-quit.js')); } finally { Module._load = load; }
    }
    throw new Error(`require('${id}') is not provided to the trace harness`);
  };

  const body = bodyText || (bodyText = [
    ...REAL_FUNCTIONS.map(functionText),
    constText('closeRelease'),
    closeReleaseParts(),
    `return { ${REAL_FUNCTIONS.join(', ')}, txAtQuit, cm108Ptt, cm108PttAnswered, on: { ${REAL_HANDLERS.map((e) => `${JSON.stringify(e)}: (${serverHandlerText(e)})`).join(', ')} } };`,
  ].join('\n'));
  // eslint-disable-next-line no-new-func
  const build = new Function('__scope', `with (__scope) { return (function () { 'use strict';\n${body}\n})(); }`);
  const api = build(proxy);
  return { ...api, scope, missing };
}

module.exports = { respawn, makeMain, functionText, serverHandlerText, constText, realLib, REAL_FUNCTIONS, REAL_HANDLERS, RECORDED, QUIET };
