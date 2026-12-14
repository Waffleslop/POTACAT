#!/usr/bin/env node
'use strict';
// ECHOCAT Web's own keyer (renderer/remote.js createLocalCwKeyer) against the
// shared paddle timelines in test/fixtures/keyer-cases.json, the same cases
// lib/keyer.js passes (test/keyer-modes-test.js): the sidetone a web page
// plays and what the shack keys must agree, so both copies choose the same
// elements in Iambic A, Iambic B and Ultimatic. Also the shack side of
// Ultimatic: cw-config acks it as itself, an unknown mode still falls back
// to Iambic B, and the U button shows only where the shack advertises
// cw-mode-ultimatic (Casey, 2026-12-14).
// Run: node test/web-keyer-modes-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { readSrc } = require('./_src');

const CASES = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'keyer-cases.json'), 'utf8'));
const MODES = ['iambicA', 'iambicB', 'ultimatic'];

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { passed++; console.log(`  ok   ${label}`); }
  else { failed++; console.error(`  FAIL ${label}`); }
}

const src = readSrc(path.join(__dirname, '..', 'renderer', 'remote.js'));
const keyerSrc = src.slice(src.indexOf('  function createLocalCwKeyer(onKey) {'), src.indexOf('  // Phone-side sidetone is driven by the local keyer'));
assert.ok(keyerSrc.length > 1000, 'web keyer source found');

function fakeClock() {
  let now = 1000000, seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + Math.max(0, ms || 0), fn }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    advanceTo(t) {
      for (;;) {
        let next = null;
        for (const [id, tm] of timers) if (tm.at <= t && (!next || tm.at < next[1].at || (tm.at === next[1].at && id < next[0]))) next = [id, tm];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = t;
    },
  };
}

// The keyer's choices, as lib/keyer.js would key them: each element sounds
// the moment it is chosen (no lead), so nothing is ever withdrawn.
function run(mode, steps, wpm) {
  const clock = fakeClock();
  const out = [];
  const onKey = (down, ms, info) => {
    if (down && ms) { out.push(ms < 2 * Math.round(1200 / wpm) ? '.' : '-'); return 0; }
    if (info && info.retract) return false;
    return undefined;
  };
  // eslint-disable-next-line no-new-func
  const make = new Function('setTimeout', 'clearTimeout', 'performance', 'Date', 'onKey', `${keyerSrc}\n return createLocalCwKeyer(onKey);`);
  const k = make(clock.setTimeout, clock.clearTimeout, { now: clock.now }, { now: clock.now }, onKey);
  k.setWpm(wpm);
  k.setMode(mode);
  const t0 = clock.now();
  for (const [at, what, val] of steps) {
    clock.advanceTo(t0 + at);
    if (what === 'mode') k.setMode(mode === 'ultimatic' ? 'iambicB' : 'ultimatic');
    else if (what === 'dit') k.paddleDit(val);
    else k.paddleDah(val);
  }
  clock.advanceTo(clock.now() + 2000);
  return out.join('');
}

console.log('ECHOCAT Web keyer against test/fixtures/keyer-cases.json:');
for (const c of CASES.cases) {
  for (const mode of MODES) {
    let got;
    try { got = run(mode, c.steps, CASES.wpm); } catch (e) { got = 'error: ' + e.message; }
    check(got === c.expect[mode], `${mode}: ${c.name} -> "${c.expect[mode]}"${got === c.expect[mode] ? '' : ` (got "${got}")`}`);
  }
}

console.log('The shack accepts the mode:');
{
  const rs = readSrc(path.join(__dirname, '..', 'lib', 'remote-server.js'));
  const at = rs.indexOf("case 'cw-config': {");
  const body = rs.slice(at + "case 'cw-config': {".length, rs.indexOf("case 'cw-stop':", at));
  const end = body.lastIndexOf('}');
  // eslint-disable-next-line no-new-func
  const handle = new Function('msg', 'ws', `do {${body.slice(0, end)}} while (false);`);
  const ack = (mode) => {
    const self = { sent: null, modeSet: null, emitted: null,
      _cwKeyer: { setWpm() {}, setMode(m) { self.modeSet = m; } },
      _sendTo(ws, m) { self.sent = m; }, emit(t, m) { self.emitted = m; } };
    handle.call(self, { type: 'cw-config', wpm: 22, mode }, {});
    return self;
  };
  const u = ack('ultimatic');
  check(u.sent && u.sent.type === 'cw-config-ack' && u.sent.mode === 'ultimatic' && u.modeSet === 'ultimatic', 'cw-config ultimatic is acked as ultimatic and set on the shack keyer');
  check(ack('ditPriority').sent.mode === 'iambicB', 'an unknown mode still falls back to iambicB');
  check(/'cw-key-stream',[\s\S]{0,200}'cw-mode-ultimatic'/.test(rs), 'hello advertises cw-mode-ultimatic');
  check(/\['iambicA', 'iambicB', 'ultimatic', 'straight'\]\.includes\(obj\.cwKeyerMode\)/.test(rs), 'the desktop setting ultimatic reaches the shack keyer for raw paddle contacts');
}

console.log('The page:');
{
  const html = readSrc(path.join(__dirname, '..', 'renderer', 'remote.html'));
  check(/<button[^>]*class="cw-mode-btn hidden"[^>]*data-mode="ultimatic"[^>]*id="cw-mode-u"[^>]*>U<\/button>/.test(html), 'a U button, hidden until the shack says it knows Ultimatic');
  check(/cwModeU\.classList\.toggle\('hidden', ws\._serverCapabilities\.indexOf\('cw-mode-ultimatic'\) < 0\)/.test(src), 'it shows on cw-mode-ultimatic');
  const diag = require('../lib/cw-keyer-timing-diag');
  check(/ultimatic/.test(diag.formatLine({ mode: 'ultimatic', elements: 3 })), 'the timing log line names the mode');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
