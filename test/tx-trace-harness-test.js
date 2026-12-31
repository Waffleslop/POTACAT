#!/usr/bin/env node
'use strict';
// The trace harness, tested on itself (docs/transmit-paths.md section 6).
//
// The fault a move out of main.js is most likely to make: the moved piece is
// handed the radio by value when it starts. It then holds no radio (or, after
// a rig switch, the old one) and its key-up goes nowhere. This test makes that
// move in a copy of main.js and requires the trace tests to FAIL on it, and to
// pass on the same move done right (the radio handed as a getter).
//
// Also: a scenario that throws is a failure with its error, counted once; a
// name the harness does not provide fails the scenario even when the app's own
// try/catch swallows the throw; a traced function that vanishes is an error
// that says what a move must do.
// Run: node test/tx-trace-harness-test.js
const { respawn, origin, mainIndex } = require('./_tx-main');
respawn(__filename);
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { undeclared } = require('../scripts/js-names');

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  ok  ' + name); } else { fail++; console.log('  FAIL ' + name + (detail ? '\n' + String(detail).split('\n').slice(-25).map((l) => '       ' + l).join('\n') : '')); }
}
const MAIN_TEST = path.join(__dirname, 'tx-trace-main-test.js');
function run(args, env = {}) {
  const e = { ...process.env, ...env };
  delete e.POTACAT_TX_TRACE_WRITE;
  const r = spawnSync(process.execPath, ['--expose-internals', ...args], { encoding: 'utf8', env: e });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

// ── a copy of main.js with gatedSetTransmit moved to main/moved-gate.js ────
const MOVED = 'gatedSetTransmit';
const fnText = origin(MOVED).fn;
const { text: mainText, lets } = mainIndex();
const needs = [...undeclared(fnText).keys()].filter((n) => !(n in globalThis)).sort();
function copyWith(handover) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-tx-harness-'));
  fs.mkdirSync(path.join(dir, 'main'));
  // The piece: the function's own text, reading everything from what it was handed.
  fs.writeFileSync(path.join(dir, 'main', 'moved-gate.js'),
    `module.exports = function start(d) {\n  with (d) {\n    return { ${MOVED}: (function () {\n${fnText}\nreturn ${MOVED};\n    })() };\n  }\n};\n`);
  const line = `const { ${MOVED} } = require('./main/moved-gate')({ ${needs.map(handover).join(', ')} });`;
  if (mainText.split(fnText).length !== 2) throw new Error('the function text is not in main.js exactly once');
  fs.writeFileSync(path.join(dir, 'main.js'), mainText.replace(fnText, () => line));
  return dir;
}
const live = (n) => `get ${n}() { return ${n}; }` + (lets.has(n) ? `, set ${n}(v) { ${n} = v; }` : '');
const dirs = [];

console.log('The trace harness on a moved function');
check(`${MOVED} reads the radio from main.js ("cat" is one of the ${needs.length} names it needs)`, needs.includes('cat') && lets.has('cat'));

// 1. Moved right: everything handed live. The traces are identical.
{
  const dir = copyWith(live); dirs.push(dir);
  const r = run([MAIN_TEST, 'rig switch'], { POTACAT_TX_MAIN_ROOT: dir });
  check('moved with the radio handed live (a getter): the rig-switch traces still pass', r.code === 0 && /[1-9]\d* passed, 0 failed/.test(r.out), r.out);
  const k = run([MAIN_TEST, 'PTT, '], { POTACAT_TX_MAIN_ROOT: dir });
  check('... and so do the key and unkey traces', k.code === 0 && /[1-9]\d* passed, 0 failed/.test(k.out), k.out);
}
// 2. Moved wrong: `cat` handed by value at start. Key-ups go nowhere; the traces must fail.
{
  const dir = copyWith((n) => (n === 'cat' ? 'cat' : live(n))); dirs.push(dir);
  const r = run([MAIN_TEST, 'rig switch'], { POTACAT_TX_MAIN_ROOT: dir });
  check('moved with the radio handed by value: the rig-switch traces FAIL', r.code !== 0 && /FAIL rig switch: the next key-down and key-up go to the new radio/.test(r.out), r.out);
  const k = run([MAIN_TEST, 'PTT, Kenwood'], { POTACAT_TX_MAIN_ROOT: dir });
  check('... and so does a plain key and unkey (the piece never saw a radio)', k.code !== 0 && /FAIL PTT, Kenwood CAT/.test(k.out), k.out);
}
// 3. Gone: the function removed and nothing hands it out.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-tx-harness-')); dirs.push(dir);
  fs.writeFileSync(path.join(dir, 'main.js'), mainText.replace(fnText, () => ''));
  const r = run([MAIN_TEST, 'PTT, Kenwood'], { POTACAT_TX_MAIN_ROOT: dir });
  check('a traced function that is gone stops the test and says what a move must do', r.code !== 0 && /A move must keep the name/.test(r.out), r.out);
}
// 4. Traces are never recorded from a copy.
{
  const e = { ...process.env, POTACAT_TX_MAIN_ROOT: dirs[0], POTACAT_TX_TRACE_WRITE: '1' };
  const r = spawnSync(process.execPath, ['--expose-internals', MAIN_TEST, 'PTT, Kenwood'], { encoding: 'utf8', env: e });
  check('recording from a copy of main.js is refused', r.status !== 0 && /never recorded from a copy/.test((r.stdout || '') + (r.stderr || '')));
}
for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });

// ── the runner's own rules ─────────────────────────────────────────────────
const here = JSON.stringify(__dirname.replace(/\\/g, '/'));
const NAME = 'PTT, Kenwood CAT (TS-590S/SG)';
{
  const r = run(['-e', `const { suite } = require(${here} + '/_tx-trace'); const { scenario, end } = suite('main', 't', { only: ${JSON.stringify(NAME)} });
    scenario(${JSON.stringify(NAME)}, () => { throw new Error('boom-in-scenario'); }); end();`]);
  check('a scenario that throws is one failure, with its error', r.code !== 0 && /the scenario threw: Error: boom-in-scenario/.test(r.out) && /t: 0 passed, 1 failed/.test(r.out) && !/was not produced/.test(r.out), r.out);
}
{
  // The app catches the throw (as `try { handleRemotePtt(false) } catch {}` does all over main.js); the scenario still fails.
  const r = run(['-e', `const { suite, makeRig, advance } = require(${here} + '/_tx-trace'); const { makeMain } = require(${here} + '/_tx-main');
    const { scenario, end } = suite('main', 't', { only: ${JSON.stringify(NAME)} });
    scenario(${JSON.stringify(NAME)}, (trace) => {
      const r = makeRig('kenwood', 'TS-590S/SG', { trace }); r.transport.open(); advance(20); trace.begin();
      const main = makeMain({ trace, rig: r.rig, model: r.model });
      delete main.scope._swrTripped;
      try { main.handleRemotePtt(true, { audio: false }); advance(3000); main.handleRemotePtt(false, { audio: false }); } catch { /* swallowed, as the app would */ }
    }); end();`]);
  check('a name the harness does not provide fails the scenario even when the throw is swallowed', r.code !== 0 && /"_swrTripped" is not provided to the trace harness/.test(r.out) && /0 passed, 1 failed/.test(r.out), r.out);
}

console.log(`\nThe trace harness on a moved function: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
