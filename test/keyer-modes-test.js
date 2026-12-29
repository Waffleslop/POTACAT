// The keyer modes of lib/keyer.js (Iambic A, Iambic B, Ultimatic), run on a
// fake clock against the shared paddle timelines in
// test/fixtures/keyer-cases.json. The Iambic A and B columns pin today's
// behaviour so adding Ultimatic (Casey, 2026-12-14) moved neither of them.
// Run: node test/keyer-modes-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const CASES = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'keyer-cases.json'), 'utf8'));
const MODES = ['iambicA', 'iambicB', 'ultimatic'];

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { passed++; console.log(`  ok   ${label}`); }
  else { failed++; console.error(`  FAIL ${label}`); }
}

// A fake clock behind the globals the keyer uses (setTimeout, clearTimeout, Date.now).
function fakeClock() {
  let now = 1000000, seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const id = { n: ++seq }; timers.set(id, { at: now + Math.max(0, ms || 0), n: id.n, fn }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    advanceTo(t) {
      for (;;) {
        let next = null;
        for (const [id, tm] of timers) if (tm.at <= t && (!next || tm.at < next[1].at || (tm.at === next[1].at && tm.n < next[1].n))) next = [id, tm];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = t;
    },
  };
}

const realSetTimeout = global.setTimeout, realClearTimeout = global.clearTimeout, realNow = Date.now;
function run(mode, steps, wpm) {
  const clock = fakeClock();
  global.setTimeout = clock.setTimeout;
  global.clearTimeout = clock.clearTimeout;
  Date.now = clock.now;
  try {
    delete require.cache[require.resolve('../lib/keyer')];
    const { IambicKeyer } = require('../lib/keyer');
    const k = new IambicKeyer({ setTimer: clock.setTimeout, clearTimer: clock.clearTimeout });
    k.setWpm(wpm);
    k.setMode(mode);
    const dit = Math.round(1200 / wpm);
    let downAt = null;
    const out = [];
    let downs = 0;
    k.on('key', ({ down }) => {
      if (down) { downs++; downAt = clock.now(); return; }
      if (downAt === null) return; // a key-up with nothing down (a stop in a space)
      out.push(clock.now() - downAt < 2 * dit ? '.' : '-');
      downAt = null;
    });
    const t0 = clock.now();
    for (const [at, what, val] of steps) {
      clock.advanceTo(t0 + at);
      if (what === 'mode') k.setMode(mode === 'ultimatic' ? 'iambicB' : 'ultimatic');
      else if (what === 'dit') k.paddleDit(val);
      else k.paddleDah(val);
    }
    clock.advanceTo(clock.now() + 2000);
    k.stop();
    assert.strictEqual(downs, out.length, 'every key-down has its key-up');
    return out.join('');
  } finally {
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    Date.now = realNow;
  }
}

console.log('lib/keyer.js against test/fixtures/keyer-cases.json:');
for (const c of CASES.cases) {
  for (const mode of MODES) {
    let got;
    try { got = run(mode, c.steps, CASES.wpm); } catch (e) { got = 'error: ' + e.message; }
    check(got === c.expect[mode], `${mode}: ${c.name} -> "${c.expect[mode]}"${got === c.expect[mode] ? '' : ` (got "${got}")`}`);
  }
}

console.log('Mode names:');
{
  const { IambicKeyer } = require('../lib/keyer');
  const k = new IambicKeyer();
  k.setMode('ultimatic');
  check(k._mode === 'ultimatic', 'setMode takes ultimatic');
  k.setMode('ditPriority');
  check(k._mode === 'ultimatic', 'an unknown mode is ignored (no dit or dah priority variants)');
  check(IambicKeyer.ultimaticNext({ dit: false, dah: false, ditLatch: false, dahLatch: false, last: 'dit' }) === null, 'nothing held, nothing remembered: idle');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
