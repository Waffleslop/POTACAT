#!/usr/bin/env node
'use strict';
// GitHub #244: ECHOCAT Web's Paddle Memory windows are timed from when the
// operator HEARS the element, not from when the keyer chose it.
//
// LZ3AW (TS-480, 25 wpm, Chrome on Android, 1.14.9) tried every Paddle Memory
// setting and heard no change. His log: the sidetone reached the speaker
// 53-60 ms after the keyer chose each element (lead about 17-20 ms plus the
// phone's audio output, 35-41 ms), and "Paddle memory: half." reached the
// keyer. Until this change "Second half only" and "Last quarter only" counted
// from the keyer's choice: at 25 wpm half a dit (24 ms) and three quarters of
// it (36 ms) are over before he hears the dit start, so anything he did in
// reaction to the sound was remembered, as with "On". The maker's manual
// (N6ARA TinyMIDI - BLE User Manual Rev A) says the same thing from the other
// side: the TinyMIDI sends only the paddle contacts (Note 20 / Note 21, or the
// keys [ and ]), the app's keyer makes the elements, and latency limits the
// speed.
//
// Now the window opens at the share of the element AS HEARD: the keyer's
// choice + the lead before its sidetone starts + the device's output latency.
// "On" and "Off" are unchanged, a held paddle is unchanged, and the setting
// can still only forget a press, never add an element.
//
// The web keyer runs here on a FAKE clock as in test/cw-paddle-memory-test.js.
// Run: node test/cw-paddle-memory-heard-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const Memory = require('../lib/cw-paddle-memory');
const Commit = require('../lib/cw-sidetone-commit');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message || e)); }
}

const root = path.join(__dirname, '..');
const src = readSrc(path.join(root, 'renderer', 'remote.js'));
const keyerSrc = src.slice(src.indexOf('  function createLocalCwKeyer(onKey) {'), src.indexOf('  // Phone-side sidetone is driven by the local keyer'));
assert.ok(keyerSrc.length > 1000, 'keyer source found');

function fakeClock() {
  let now = 1000, seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + Math.max(0, ms || 0), fn }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    advanceTo(t) {
      for (;;) {
        let next = null;
        for (const [id, tm] of timers) if (tm.at <= t && (!next || tm.at < next[1].at)) next = [id, tm];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = t;
    },
  };
}

const LEAD_MS = 20;

// outMs: the device's output latency the page reports (undefined: the page
// has no such function, as the keyer source alone).
function rig({ wpm = 25, mode = 'iambicA', memory, lib = Memory, outMs } = {}) {
  const clock = fakeClock();
  const scheduled = [];
  const onKey = (down, ms, info) => {
    if (ms) { scheduled.push({ soundAt: clock.now() + LEAD_MS, ms, el: ms < 2 * Math.round(1200 / wpm) ? '.' : '-' }); return LEAD_MS; }
    if (info && info.retract) {
      const last = scheduled[scheduled.length - 1];
      if (!Commit.canWithdraw(last, clock.now())) return false;
      last.retracted = true;
      return true;
    }
    return undefined;
  };
  const latencyFn = outMs === undefined ? '' : `var cwOutputLatencyMs = function() { return ${Number(outMs)}; };`;
  // eslint-disable-next-line no-new-func
  const make = new Function('setTimeout', 'clearTimeout', 'performance', 'Date', 'onKey', 'CwPaddleMemory', `
    var cwDiagNote = function() {};
    ${latencyFn}
    ${keyerSrc}
    return createLocalCwKeyer(onKey);
  `);
  const D = { now: () => clock.now() };
  const keyer = make(clock.setTimeout, clock.clearTimeout, D, D, onKey, lib || undefined);
  keyer.setWpm(wpm); keyer.setMode(mode);
  if (memory !== undefined) keyer.setMemory(memory);
  const t0 = clock.now();
  return {
    keyer,
    play(steps, tailMs = 800) {
      for (const [at, contact, closed] of steps.slice().sort((x, y) => x[0] - y[0])) {
        clock.advanceTo(t0 + at);
        if (contact === 'dit') keyer.paddleDit(closed); else keyer.paddleDah(closed);
      }
      clock.advanceTo(clock.now() + tailMs);
      return scheduled.filter((e) => !e.retracted).map((e) => e.el).join('');
    },
    timeline() { return scheduled.map((e) => [e.soundAt - t0, e.ms, !!e.retracted]); },
  };
}

console.log('lib/cw-paddle-memory.js: heardSinceMs');

test('time since the operator heard the element start: choice + lead + output latency', () => {
  assert.strictEqual(typeof Memory.heardSinceMs, 'function');
  // chosen at 1000, sounds 20 ms later on the audio clock, 40 ms more in the device
  assert.strictEqual(Memory.heardSinceMs(1100, 1000, 20, 40), 40);
  assert.strictEqual(Memory.heardSinceMs(1030, 1000, 20, 40), -30); // he has not heard it yet
  assert.strictEqual(Memory.heardSinceMs(1100, 1000, undefined, undefined), 100); // nothing known: the keyer's clock
  assert.strictEqual(Memory.heardSinceMs(1100, 1000, -5, NaN), 100);              // nonsense counts as 0
  // a bogus latency is capped: the window can open late, never never
  assert.strictEqual(Memory.heardSinceMs(2000, 1000, 20, 99999), 1000 - Memory.MAX_HEARD_DELAY_MS);
});

test('a press before he hears the element is remembered only by "on"', () => {
  const since = Memory.heardSinceMs(1040, 1000, 20, 40); // -20
  assert.strictEqual(Memory.remembers('on', since, 48), true);
  assert.strictEqual(Memory.remembers('half', since, 48), false);
  assert.strictEqual(Memory.remembers('quarter', since, 48), false);
  assert.strictEqual(Memory.remembers('off', since, 48), false);
});

console.log('the web keyer at 25 wpm, sidetone heard 60 ms after the choice (lead 20 + output 40)');

// Dah chosen at 0 (keyer clock), heard 60-204; the keyer chooses what comes
// next at 192. A dit touch at 110-130 is 50 ms into the dah as he hears it:
// before its half (72 ms) and before its last quarter (108 ms).
test('a dit touch early in the dah as heard (110-130 ms after the choice): "half" and "quarter" forget it ("-"); "on" keeps it', () => {
  const steps = [[0, 'dah', true], [110, 'dit', true], [130, 'dit', false], [150, 'dah', false]];
  assert.strictEqual(rig({ memory: 'on', outMs: 40 }).play(steps), '-.');
  assert.strictEqual(rig({ memory: 'half', outMs: 40 }).play(steps), '-');
  assert.strictEqual(rig({ memory: 'quarter', outMs: 40 }).play(steps), '-');
  assert.strictEqual(rig({ memory: 'off', outMs: 40 }).play(steps), '-');
});

// LZ3AW's case at 25 wpm: a dit chosen at 0, heard 60-108. The keyer chooses
// next at 96. A dah touch at 40-70 comes before he hears the dit at all.
test('a dah touch before the dit is heard (40-70 ms): "half" forgets it ("."); before this change it sent ".-"', () => {
  const steps = [[0, 'dit', true], [20, 'dit', false], [40, 'dah', true], [70, 'dah', false]];
  assert.strictEqual(rig({ memory: 'on', outMs: 40 }).play(steps), '.-');
  assert.strictEqual(rig({ memory: 'half', outMs: 40 }).play(steps), '.');
  assert.strictEqual(rig({ memory: 'quarter', outMs: 40 }).play(steps), '.');
});

test('a touch late in the dah as heard (170-188 ms, 110 ms into it) is remembered by "half" and "quarter" ("-.")', () => {
  const steps = [[0, 'dah', true], [150, 'dah', false], [170, 'dit', true], [188, 'dit', false]];
  for (const m of ['on', 'half', 'quarter']) assert.strictEqual(rig({ memory: m, outMs: 40 }).play(steps), '-.', m);
  assert.strictEqual(rig({ memory: 'off', outMs: 40 }).play(steps), '-');
});

test('a paddle still closed when the keyer chooses is sent in every setting (held, not memory)', () => {
  const steps = [[0, 'dah', true], [30, 'dit', true], [150, 'dah', false], [250, 'dit', false]];
  for (const m of ['on', 'half', 'quarter', 'off']) assert.strictEqual(rig({ memory: m, outMs: 40 }).play(steps), '-.', m);
});

test('a squeezed "C" in iambic A is "-.-." in every setting with the late sidetone', () => {
  const steps = [[0, 'dah', true], [10, 'dit', true], [540, 'dit', false], [540, 'dah', false]];
  for (const m of ['on', 'half', 'quarter', 'off']) assert.strictEqual(rig({ memory: m, outMs: 40 }).play(steps), '-.-.', m);
});

test('"on" keys exactly what the keyer did without the setting, with any output latency (600 random overs)', () => {
  let seed = 2441;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let n = 0; n < 600; n++) {
    const mode = ['iambicA', 'iambicB', 'straight'][n % 3];
    const wpm = [15, 25, 35][Math.floor(n / 3) % 3];
    const steps = [];
    let t = 0;
    const down = { dit: false, dah: false };
    for (let i = 0; i < 16; i++) {
      t += Math.floor(rnd() * 120) + 1;
      const c = rnd() < 0.5 ? 'dit' : 'dah';
      down[c] = !down[c];
      steps.push([t, c, down[c]]);
    }
    steps.push([t + 5, 'dit', false], [t + 6, 'dah', false]);
    const a = rig({ mode, wpm, lib: null });
    const b = rig({ mode, wpm, memory: 'on', outMs: 40 });
    a.play(steps); b.play(steps);
    assert.deepStrictEqual(b.timeline(), a.timeline(), `over ${n} (${mode}, ${wpm} wpm) differs`);
  }
});

// Per press, the heard clock can only make the memory forget: a press it
// keeps was kept on the keyer clock too. (Over a whole over the count can
// differ either way: a forgotten touch lets the keyer go idle, and a later
// real press then starts its own element at once, as on any keyer.)
test('per press, a late setting on the heard clock keeps a press only if the keyer clock kept it', () => {
  for (const v of ['on', 'half', 'quarter', 'off']) {
    for (const elementMs of [24, 48, 144, 240]) {
      for (let keyerSince = 0; keyerSince <= 2 * elementMs; keyerSince += 3) {
        for (const delay of [0, 5, 17, 20, 41, 60, 250, 9999]) {
          const heard = Memory.heardSinceMs(1000 + keyerSince, 1000, delay, 0);
          if (Memory.remembers(v, heard, elementMs)) {
            assert.ok(Memory.remembers(v, keyerSince, elementMs), `${v} ${elementMs} ms, ${keyerSince} ms in, delay ${delay}`);
          }
        }
      }
    }
  }
});

console.log('the page');

test('remote.js gives the keyer the device output latency from the sidetone AudioContext', () => {
  const fnStart = src.indexOf('function cwOutputLatencyMs(');
  assert.ok(fnStart > 0, 'cwOutputLatencyMs defined');
  const fn = src.slice(fnStart, src.indexOf('\n  }', fnStart));
  assert.ok(/cwAudioCtx\.baseLatency/.test(fn) && /cwAudioCtx\.outputLatency/.test(fn));
  assert.ok(/heardSinceMs\(/.test(keyerSrc), 'the keyer measures the memory window on the heard clock');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
