'use strict';
/**
 * Runs the main process's own transmit functions against a fake radio
 * (refactoring plan phase E; docs/transmit-paths.md).
 *
 * main.js cannot be loaded in a test: it starts Electron. So there are two
 * ways code gets here, and the difference matters:
 *
 * 1. A function that is still IN main.js (handleRemotePtt, gatedSetTransmit,
 *    the stuck-transmit limit, ...) is found by name with the parser inside
 *    Node, and its own text is run. All such functions share one scope, as
 *    they do in main.js.
 *
 * 2. A function that has MOVED to a file under main/ is never run from text.
 *    The harness runs main.js's own top-level line that starts the piece
 *    (`const { x } = require('./main/piece')({ ... })`) and loads the real
 *    file. The piece gets exactly what main.js hands it, and nothing else.
 *    A piece handed `cat` by value at start holds the radio of that moment
 *    (none): its key-up then goes nowhere, and the traces fail. That is the
 *    fault a move is most likely to make (test/tx-trace-harness-test.js
 *    proves the harness sees it).
 *
 * The main process is built the way it starts: every top-level `let` of
 * main.js (cat, smartSdr, settings, the windows, ...) has no value yet when
 * the pieces are started. The scenario's radio is put in afterwards.
 *
 * Everything the code reaches for is one of three things, all listed here:
 *   - a real lib/ module (found from main.js's own `const X = require('./lib/..')`),
 *   - the real radio objects on a fake link (test/_tx-trace.js),
 *   - a named stand-in: a state value, or a recorder that writes one line to
 *     the trace when main.js calls it.
 * A name that is none of these FAILS the scenario with "not provided", even
 * when the app's own try/catch swallows the throw. Nothing is guessed.
 *
 * Needs `node --expose-internals` (the parser); trace tests restart themselves
 * with it (respawn below).
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { readFileOnly } = require('./_src');

const ROOT = path.join(__dirname, '..');
// Where main.js and main/ are read from. Only test/tx-trace-harness-test.js sets
// this, to run the harness against a copy with a function moved out. lib/ is always the real one.
const SRC = process.env.POTACAT_TX_MAIN_ROOT ? path.resolve(process.env.POTACAT_TX_MAIN_ROOT) : ROOT;
if (SRC !== ROOT && process.env.POTACAT_TX_TRACE_WRITE === '1') throw new Error('traces are never recorded from a copy of main.js');

/** Restart the test file with --expose-internals when it was started without. */
function respawn(file) {
  if (process.execArgv.includes('--expose-internals')) return;
  const r = require('child_process').spawnSync(process.execPath, ['--expose-internals', file, ...process.argv.slice(2)], { stdio: 'inherit' });
  process.exit(r.status == null ? 1 : r.status);
}

// ── find the code ─────────────────────────────────────────────────────────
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
function patternNames(p, out = []) {
  if (!p) return out;
  if (p.type === 'Identifier') out.push(p.name);
  else if (p.type === 'ObjectPattern') for (const x of p.properties) patternNames(x.type === 'RestElement' ? x.argument : x.value, out);
  else if (p.type === 'ArrayPattern') for (const x of p.elements) patternNames(x, out);
  else if (p.type === 'AssignmentPattern') patternNames(p.left, out);
  else if (p.type === 'RestElement') patternNames(p.argument, out);
  return out;
}
/**
 * One pass over main.js (that file alone): every named function, every
 * remoteServer.on / ipcMain.on handler, every top-level const line, and the
 * names of the top-level `let`s.
 */
let index = null;
function mainIndex() {
  if (index) return index;
  const { parse } = require('../scripts/js-names');
  const text = readFileOnly(path.join(SRC, 'main.js'));
  const ast = parse(text);
  index = { text, found: new Map(), consts: new Map(), lets: new Set() };
  const put = (key, n) => { if (!index.found.has(key)) index.found.set(key, []); index.found.get(key).push(text.slice(n.start, n.end)); };
  const listener = (n, object) => n.callee.type === 'MemberExpression' && n.callee.object.type === 'Identifier' && n.callee.object.name === object
    && (n.callee.property.name === 'on' || n.callee.property.name === 'handle') && n.arguments[0] && typeof n.arguments[0].value === 'string' && n.arguments[1];
  walk(ast, (n) => {
    if (n.type === 'FunctionDeclaration' && n.id) put('function ' + n.id.name, n);
    else if (n.type === 'CallExpression' && listener(n, 'remoteServer')) put('server ' + n.arguments[0].value, n.arguments[1]);
    else if (n.type === 'CallExpression' && listener(n, 'ipcMain')) put('ipc ' + n.arguments[0].value, n.arguments[1]);
  });
  for (const st of ast.body) {
    if (st.type !== 'VariableDeclaration') continue;
    for (const d of st.declarations) {
      for (const name of patternNames(d.id)) {
        if (st.kind === 'let' || st.kind === 'var') index.lets.add(name);
        else index.consts.set(name, { start: st.start, text: text.slice(st.start, st.end), from: d.init && d.init.type === 'Identifier' ? d.init.name : null });
      }
    }
  }
  return index;
}
function findOne(key, what) {
  const hits = mainIndex().found.get(key) || [];
  if (hits.length !== 1) throw new Error(`${what}: found ${hits.length} times in main.js; the trace harness needs it exactly once`);
  return hits[0];
}
/** Every handler main.js attaches with `remoteServer.on('<event>', handler)`, as one function that runs them in main.js's order (an EventEmitter does the same). */
function serverHandlerText(event) {
  const hits = mainIndex().found.get('server ' + event) || [];
  if (!hits.length) throw new Error(`remoteServer.on('${event}'): not found in main.js`);
  return `(...a) => { for (const h of [${hits.map((h) => `(${h})`).join(', ')}]) h(...a); }`;
}
/** The handler in `ipcMain.on('<channel>', handler)`. */
function ipcHandlerText(channel) { return findOne('ipc ' + channel, `ipcMain.on('${channel}')`); }
/**
 * Where a name comes from. A function in main.js: its text. Otherwise the
 * top-level line of main.js that starts a main/ piece and takes the name from
 * what the piece returns (directly, or through one more const).
 * @returns {{ fn?: string, lines?: {start:number,text:string}[] }}
 */
function origin(name) {
  const ix = mainIndex();
  const fns = ix.found.get('function ' + name) || [];
  if (fns.length === 1) return { fn: fns[0] };
  if (fns.length > 1) throw new Error(`function ${name}: found ${fns.length} times in main.js; the trace harness needs it exactly once`);
  const lines = [];
  for (let n = name, hops = 0; n && hops < 4; hops++) {
    const c = ix.consts.get(n);
    if (!c) break;
    lines.push(c);
    if (/require\('\.\/main\//.test(c.text)) return { lines };
    n = c.from;
  }
  throw new Error(`"${name}" is traced, and it is no longer a function in main.js nor handed out by a piece that a top-level line of main.js starts `
    + `(\`const { ${name} } = require('./main/<file>')({ ... })\`). A move must keep the name and start the piece that way to stay covered: docs/transmit-paths.md section 6.`);
}
/** main.js's own `const Name = require('./lib/x')`: the real module. */
function realLib(name) {
  const m = new RegExp(`(?:^|\\n)\\s*const ${name} = require\\('\\./(lib/[\\w./-]+)'\\)`).exec(mainIndex().text);
  return m ? require(path.join(ROOT, m[1])) : undefined;
}

// ── what is run for real, and what stands in ──────────────────────────────
/** Run for real: from main.js's own text, or from the main/ file they moved to (see the top of this file). */
const REAL_FUNCTIONS = [
  'handleRemotePtt', 'jtcatUnkeyAtTxEnd', 'k4JtcatPrepare', 'gatedSetTransmit', 'gatedSmartSdrTransmit',
  'txLimit', 'txLimitNote', 'txLimitTrip', 'stopStationTx', 'pttRouteLabel',
  'releaseTxBeforeRigSwitch', 'passLeaseStopTransmitters', 'tripSwrGuard', 'swrGuardMax', 'sstvHaltTxNow', 'cancelAllCwSends',
  'passTxAllowed', 'passAllowsTx', 'ownTxPrivilegeRefused', 'passTxBlocked', 'passTxJustBlocked',
  '_isEffectivelyTransmitting', 'activeRigAudioJack', 'txAudioInputRefusal',
  'stopVoiceMacroIn', 'yaesuLanTxRefusal', 'yaesuLanVoiceRoute', 'pttAudioActive', 'effectiveTxFreqHz', 'passPowerState', 'detectRigType',
];
const REAL_HANDLERS = ['ptt', 'estop'];
/** ipcMain handlers run from main.js's text: what the windows on this computer send. */
const REAL_IPC = ['naked-ptt', 'voice-macro-ptt', 'cw-cancel'];
/** Taken from the piece main/tx-at-quit.js, started by main.js's own line. */
const FROM_PIECES = ['txAtQuit', 'cm108Ptt', 'cm108PttAnswered'];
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
    _swrTripped: false, _catTripLimit: null, _swrGuardHits: 0, _swrTrippedBand: '', _swrTripMessage: '', _swrTripSwr: 0, _swrAtuFailed: false, _swrClearOkRun: 0,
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
    icomNetworkVoiceRoute: () => false, yaesuLanVoiceOnAir: () => false, isRemoteLinked: () => false,
    _loggerCatLan: { pending: false, refused() {}, took() {} },
    k4VoiceTx: { press: (_source, _state, key) => key() }, k4PhoneVoiceRefused: () => false, // the K4 link's voice: test/k4-voice-tx-test.js
    k4Macro: { noteDevice() {}, stop: () => false }, // test/k4-macro-test.js
    voicePttRoute: () => 'local', icomNetworkVoiceTx: () => false, yaesuLanVoicePtt: () => false, icomLanVoicePttOpts: () => ({}),
    pttModeReport: () => null,
    sstvQuietGateGet: () => ({ stop(guest) { trace.add('call', `sstvQuietGate.stop(${guest === undefined ? '' : JSON.stringify(guest)})`); } }),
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
      if (!missing.includes(k)) { missing.push(k); trace.problems.push(`"${k}" is not provided to the trace harness: main.js now uses it on this path. Add it to test/_tx-main.js as a real module, a state value or a recorded stand-in, then read the trace again.`); }
      throw new ReferenceError(`"${k}" is not provided to the trace harness: main.js now uses it on this path. Add it to test/_tx-main.js as a real module, a state value or a recorded stand-in, then read the trace again.`);
    },
    set(t, k, v) { t[k] = v; return true; },
  });

  // `require` as main.js's own lines see it: a main/ piece is the real file, with Electron's dialog replaced.
  scope.require = (id) => {
    const piece = /^\.\/main\/([\w-]+)(?:\.js)?$/.exec(id);
    if (piece) {
      const own = path.join(SRC, 'main', piece[1] + '.js');
      const file = fs.existsSync(own) ? own : path.join(ROOT, 'main', piece[1] + '.js');
      const load = Module._load;
      Module._load = function (rid, ...rest) { return rid === 'electron' ? { dialog: { showMessageBox: async (box) => { if (dialogTrace) dialogTrace.add('dialog', JSON.stringify(box.message)); } } } : load.call(this, rid, ...rest); };
      try { return require(file); } finally { Module._load = load; }
    }
    if (/^\.\/lib\//.test(id)) return require(path.join(ROOT, id));
    throw new Error(`require('${id}') is not provided to the trace harness`);
  };

  if (!bodyText) {
    const fns = [], lines = new Map();
    for (const name of [...REAL_FUNCTIONS, ...FROM_PIECES]) {
      const o2 = origin(name);
      if (o2.fn) fns.push(o2.fn);
      else for (const l of o2.lines) lines.set(l.start, l.text);
    }
    const handlers = (list, textOf) => list.map((e) => `${JSON.stringify(e)}: (${textOf(e)})`).join(', ');
    bodyText = [
      ...fns,
      ...[...lines.keys()].sort((a, b) => a - b).map((k) => lines.get(k)), // the pieces start in main.js's order
      `return { ${[...REAL_FUNCTIONS, ...FROM_PIECES].join(', ')}, on: { ${handlers(REAL_HANDLERS, serverHandlerText)} }, ipc: { ${handlers(REAL_IPC, ipcHandlerText)} } };`,
    ].join('\n');
  }
  // As at start: no top-level `let` of main.js has its value while the pieces are started.
  const later = {};
  for (const k of Object.keys(scope)) if (mainIndex().lets.has(k)) { later[k] = scope[k]; scope[k] = undefined; }
  // eslint-disable-next-line no-new-func
  const build = new Function('__scope', `with (__scope) { return (function () { 'use strict';\n${bodyText}\n})(); }`);
  const api = build(proxy);
  Object.assign(scope, later);
  return { ...api, scope, missing };
}

module.exports = { respawn, makeMain, origin, serverHandlerText, ipcHandlerText, realLib, mainIndex, REAL_FUNCTIONS, REAL_HANDLERS, REAL_IPC, RECORDED, QUIET, SRC };
