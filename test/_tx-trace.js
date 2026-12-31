'use strict';
/**
 * Transmit trace harness (refactoring plan phase E; docs/transmit-paths.md).
 *
 * A trace test loads the real modules, puts a fake radio where the port or
 * socket would be, drives one scenario, and compares the ordered list of what
 * would have gone to the radio with a committed list (test/fixtures/tx-traces).
 * A move of transmit code is right when every trace is identical before and
 * after it. Nothing here opens a port, a socket or a sound device.
 *
 * Time is a fake clock (node:test mock timers), so a trace is the same on a
 * slow PC and a fast one, and a 3 minute time limit takes no time to test.
 * Each line of a trace reads:   +<ms since the scenario began> <where> <what>
 *
 * To record a trace again after a change that is MEANT to change what the
 * radio is sent:   POTACAT_TX_TRACE_WRITE=1 node test/<the test>.js
 * then read the diff of the fixture file line by line before committing it.
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { mock } = require('node:test');

const FIXTURES = path.join(__dirname, 'fixtures', 'tx-traces');
const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);

// ── the clock ─────────────────────────────────────────────────────────────
let clockOn = false;
function startClock() {
  if (clockOn) mock.timers.reset();
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'setImmediate', 'Date'], now: T0 });
  clockOn = true;
}
/** Let `ms` of fake time pass, one millisecond at a time so timers armed by timers keep their order. */
function advance(ms) {
  for (let i = 0; i < ms; i++) mock.timers.tick(1);
}
function stopClock() {
  if (clockOn) mock.timers.reset();
  clockOn = false;
}

// ── the trace ─────────────────────────────────────────────────────────────
function show(data) {
  if (Buffer.isBuffer(data) || data instanceof Uint8Array) return 'hex ' + Buffer.from(data).toString('hex').replace(/(..)(?=.)/g, '$1 ');
  // flrig's XML-RPC: the method and its values, without the envelope.
  const rpc = typeof data === 'string' && /<methodName>([^<]+)<\/methodName>/.exec(data);
  if (rpc) return `xmlrpc ${rpc[1]}(${[...data.matchAll(/<(i4|int|double|string|boolean)>([^<]*)<\/\1>/g)].map((m) => m[2]).join(', ')})`;
  // Every byte visible: a Flex sends 0x7F for a space in CW text.
  return JSON.stringify(data).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}
class Trace {
  constructor() { this.lines = []; this.t0 = Date.now(); this.problems = []; }
  /** A fresh scenario on a fresh clock. */
  begin() { this.lines = []; this.t0 = Date.now(); return this; }
  add(where, what) { this.lines.push(`+${Date.now() - this.t0} ${where} ${what}`); }
  /** Mark a step of the scenario, so the trace reads as a story. */
  step(text) { this.lines.push(`-- ${text}`); }
}

// ── the fake radio link ───────────────────────────────────────────────────
/**
 * Stands where lib/transport.js SerialTransport / TcpTransport stand: the
 * codec's write callback and RigController's own writes and modem-line sets
 * land here and are recorded. `open()` is the port opening; `drop()` is the
 * cable coming out.
 */
class FakeTransport extends EventEmitter {
  constructor(trace, { pins = true, target = { type: 'serial', path: 'FAKE' }, name = '' } = {}) {
    super();
    this.trace = trace;
    this.wire = name ? `wire(${name})` : 'wire';
    this.pins = name ? `pins(${name})` : 'pins';
    this._target = target;
    this.connected = false;
    this.pinError = null;
    if (!pins) this.setPin = undefined;
  }
  connect() { this.open(); }
  open() { this.connected = true; this.emit('connect'); }
  drop() { this.connected = false; this.emit('close'); }
  disconnect() { this.connected = false; }
  write(data) { this.trace.add(this.wire, show(data)); return true; }
  setPin(pins, cb) {
    this.trace.add(this.pins, JSON.stringify(pins));
    if (cb) cb(this.pinError);
  }
  /** A reply from the radio. */
  reply(data) { this.emit('data', typeof data === 'string' ? Buffer.from(data, 'ascii') : Buffer.from(data)); }
}

/**
 * A real RigController on a fake link, built the way main.js connectCat builds
 * it: model from lib/rig-models.js, the family's codec writing to the
 * transport. The poll loop is switched off: a trace holds what the scenario
 * sent, not the meter questions between.
 */
const FAMILIES = {
  // family: [codec module, export name, how main.js picks the model]
  kenwood: () => ({ Codec: require('../lib/codecs/kenwood-codec').KenwoodCodec }),
  civ: () => ({ Codec: require('../lib/codecs/civ-codec').CivCodec }),
  rigctld: () => ({ Codec: require('../lib/codecs/rigctld-codec').RigctldCodec }),
  flrig: () => ({ Codec: require('../lib/codecs/flrig-codec').FlrigCodec }),
  'yaesu-legacy': () => ({ Codec: require('../lib/codecs/yaesu-legacy-codec').YaesuLegacyCodec }),
  commander: () => ({ Codec: require('../lib/codecs/commander-codec').CommanderCodec }),
};
function makeRig(family, modelName, { trace = new Trace(), pins = true, codecOpts, model: givenModel, target, name } = {}) {
  const { RigController } = require('../lib/rig-controller');
  const { getModel, getTuneQuirks } = require('../lib/rig-models');
  let model = givenModel || (modelName ? getModel(modelName) : null);
  if (!model && family === 'flrig') model = require('../lib/codecs/flrig-codec').flrigModel(null);
  if (!model && family === 'commander') model = require('../lib/codecs/commander-codec').commanderModel(null);
  if (!model) throw new Error(`no rig model "${modelName}" in lib/rig-models.js`);
  model = { ...model };
  model.tune = getTuneQuirks(model);
  const transport = new FakeTransport(trace, { pins, target, name });
  const { Codec } = FAMILIES[family]();
  const codec = new Codec(model, (data) => transport.write(data), codecOpts);
  const rig = new RigController(model, transport, codec);
  rig._startPolling = () => {};
  rig.on('log', () => {});
  rig.on('error', () => {});
  return { rig, codec, transport, trace, model };
}

/** A real SmartSdrClient whose socket is a recorder (lib/smartsdr.js _send writes "C<seq>|<cmd>\n"). */
function makeFlex(trace = new Trace()) {
  const { SmartSdrClient } = require('../lib/smartsdr');
  const flex = new SmartSdrClient();
  flex.on('error', () => {});
  flex._sock = { write: (s) => { trace.add('flex', show(String(s).replace(/^C\d+\|/, 'C#|').replace(/time=0x[0-9A-F]{4}/, 'time=#'))); return true; }, destroy() {}, end() {} };
  flex.connected = true;
  return { flex, trace };
}

// ── compare with the committed trace ──────────────────────────────────────
const loaded = new Map();
function fixtureFile(file) { return path.join(FIXTURES, file + '.json'); }
function load(file) {
  if (!loaded.has(file)) {
    let obj = {};
    try { obj = JSON.parse(fs.readFileSync(fixtureFile(file), 'utf8')); } catch { /* first recording */ }
    loaded.set(file, { obj, seen: new Set(), dirty: false });
  }
  return loaded.get(file);
}
const WRITE = process.env.POTACAT_TX_TRACE_WRITE === '1';

/**
 * Compare `lines` with the committed trace `name` in fixtures/tx-traces/<file>.json.
 * Returns '' when identical, else the difference in words.
 */
function compare(file, name, lines) {
  const f = load(file);
  f.seen.add(name);
  const want = f.obj[name];
  if (WRITE) {
    if (JSON.stringify(want) !== JSON.stringify(lines)) { f.obj[name] = lines.slice(); f.dirty = true; }
    return '';
  }
  if (!want) return `no committed trace "${name}" in ${path.basename(fixtureFile(file))} (record it with POTACAT_TX_TRACE_WRITE=1, then read it)`;
  const n = Math.max(want.length, lines.length);
  for (let i = 0; i < n; i++) {
    if (want[i] !== lines[i]) {
      return [
        `trace "${name}" differs at line ${i + 1}:`,
        `  committed: ${want[i] === undefined ? '(nothing: the committed trace ends here)' : want[i]}`,
        `  now:       ${lines[i] === undefined ? '(nothing: the trace ends here)' : lines[i]}`,
        '  the whole trace now:',
        ...lines.map((l) => '    ' + l),
      ].join('\n');
    }
  }
  return '';
}

/** At the end of a test file: save in write mode; otherwise fail on a committed trace no scenario produced. */
function finish(file) {
  const f = load(file);
  if (WRITE) {
    if (f.dirty || [...Object.keys(f.obj)].some((k) => !f.seen.has(k))) {
      const out = {};
      for (const k of Object.keys(f.obj)) if (f.seen.has(k)) out[k] = f.obj[k];
      fs.mkdirSync(FIXTURES, { recursive: true });
      fs.writeFileSync(fixtureFile(file), JSON.stringify(out, null, 2) + '\n');
      console.log(`  wrote ${path.relative(path.join(__dirname, '..'), fixtureFile(file))}`);
    }
    return [];
  }
  return Object.keys(f.obj).filter((k) => !f.seen.has(k));
}

/** Let promise callbacks that are due run (the fake clock does not run them). */
async function settle() { for (let i = 0; i < 20; i++) await Promise.resolve(); }

/**
 * The small runner every trace test uses: scenario(name, fn) runs fn on a
 * fresh clock with a fresh Trace and compares what it recorded. fn may be
 * async. Scenarios run one after another when end() is called.
 */
function suite(file, title, opts = {}) {
  let pass = 0, fail = 0;
  const queue = [];
  // node test/<file>.js <words>: only the scenarios whose name holds the words.
  const only = (opts.only || process.argv.slice(2).join(' ')).toLowerCase();
  function scenario(name, fn) {
    if (only && !name.toLowerCase().includes(only)) return;
    queue.push({ name, fn });
  }
  async function end() {
    console.log(title);
    const names = new Set();
    for (const { name, fn } of queue) {
      startClock();
      const trace = new Trace();
      let why = '';
      // The real modules print as they work ("[SmartSDR] Voice PTT on"); a test run is not the place for it.
      const say = { log: console.log, warn: console.warn, info: console.info };
      console.log = console.warn = console.info = () => {};
      try {
        if (names.has(name)) throw new Error('two scenarios have this name');
        names.add(name);
        await fn(trace);
        await settle();
        // Something the scenario reached for was missing, and the app's own try/catch hid the throw.
        if (trace.problems.length) throw new Error(trace.problems.join('\n'));
        why = compare(file, name, trace.lines);
      } catch (e) {
        // A scenario that throws FAILS, with its error. Its committed trace stays as it is
        // (not rewritten in write mode, not reported a second time as "not produced").
        load(file).seen.add(name);
        why = 'the scenario threw: ' + ((e && e.stack) || String(e));
      }
      Object.assign(console, say);
      stopClock();
      if (why) { fail++; console.log('  FAIL ' + name + '\n' + why.split('\n').map((l) => '       ' + l).join('\n')); }
      else { pass++; console.log('  ok  ' + name); }
    }
    const orphans = only ? [] : finish(file);
    for (const o of orphans) { fail++; console.log(`  FAIL committed trace "${o}" was not produced by any scenario (a scenario was removed or renamed)`); }
    console.log(`\n${title}: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
  return { scenario, end };
}

module.exports = { Trace, FakeTransport, makeRig, makeFlex, startClock, stopClock, advance, compare, finish, suite, settle, show, T0, FIXTURES };
