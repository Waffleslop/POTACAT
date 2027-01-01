const { readSrc } = require('./_src');
// #1290: "Snap VFO tuning to selected step size", off by default. On, a step
// up or down goes to the next multiple of the step in that direction; off,
// every route tunes exactly as before. Typed frequencies, spots and scope
// clicks never go through the snap.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const K = require('../lib/vfo-step-keys');

let failed = 0;
function test(name, fn) {
  try { fn(); console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n    ' + e.message); }
}
const read = (...p) => readSrc(path.join(__dirname, '..', ...p)).replace(/\r\n/g, '\n');
const STEPS = [10, 50, 100, 500, 1000, 5000, 10000, 25000];

test('off the grid: the next multiple of the step, in the direction tuned', () => {
  assert.strictEqual(K.stepFreqHz(14150300, 1000, 1, true), 14151000);
  assert.strictEqual(K.stepFreqHz(14150300, 1000, -1, true), 14150000);
  assert.strictEqual(K.stepFreqHz(14112451, 500, 1, true), 14112500);
  assert.strictEqual(K.stepFreqHz(14112451, 500, -1, true), 14112000);
  assert.strictEqual(K.stepFreqHz(14150999, 1000, 1, true), 14151000);
  assert.strictEqual(K.stepFreqHz(14150001, 1000, -1, true), 14150000);
  assert.strictEqual(K.stepFreqHz(146520000, 25000, 1, true), 146525000);
});
test('already on the grid: one full step, the same as with snap off', () => {
  for (const s of STEPS) {
    const on = 14150000;
    for (const dir of [1, -1]) {
      assert.strictEqual(K.stepFreqHz(on, s, dir, true), on + dir * s);
      assert.strictEqual(K.stepFreqHz(on, s, dir, true), K.stepFreqHz(on, s, dir, false));
    }
  }
});
test('every step always moves, by at most one step, and lands on the grid', () => {
  for (const s of STEPS) for (let f = 7030000; f < 7030000 + 26000; f += 137) {
    const up = K.stepFreqHz(f, s, 1, true), down = K.stepFreqHz(f, s, -1, true);
    assert.ok(up > f && up <= f + s && up % s === 0, `${f} up ${s} -> ${up}`);
    assert.ok(down < f && down >= f - s && down % s === 0, `${f} down ${s} -> ${down}`);
  }
});
test('band edges: a step down stops on the edge first, and a step past it is as today', () => {
  assert.strictEqual(K.stepFreqHz(14000300, 1000, -1, true), 14000000);
  assert.strictEqual(K.stepFreqHz(14349700, 1000, 1, true), 14350000);
  assert.strictEqual(K.stepFreqHz(14350000, 1000, 1, true), 14351000);
  assert.strictEqual(K.stepFreqHz(14000000, 1000, -1, true), 13999000);
});
test('bottom of the dial: never below 0, and no dial known tunes nothing', () => {
  assert.strictEqual(K.stepFreqHz(500, 1000, -1, true), 0);
  assert.strictEqual(K.stepFreqHz(0, 1000, 1, true), 0);
});
test('several steps at once (Shift + wheel, a fast dial) count from the grid', () => {
  assert.strictEqual(K.moveHz(14150300, 10000, 1000, true), 14160000);
  assert.strictEqual(K.moveHz(14150300, -10000, 1000, true), 14141000);
  assert.strictEqual(K.moveHz(14150000, -10000, 1000, true), 14140000);
});
test('snap off: the arithmetic every route used before', () => {
  for (const s of STEPS) for (const f of [14150300, 7030010, 14112451, 146520000]) for (const n of [1, -1, 10, -10]) {
    assert.strictEqual(K.moveHz(f, n * s, s, false), f + n * s);
    assert.strictEqual(K.moveKhz(f / 1000, n * s / 1000, s / 1000, false), Math.round((f / 1000 + n * s / 1000) * 100) / 100);
  }
  assert.strictEqual(K.stepFreqHz(14150300, 1000, 1), 14151300);
  assert.strictEqual(K.moveHz(14150300, 1000, 1000, undefined), 14151300, 'unset is off');
});
test('kHz dials (ECHOCAT Web) snap to the same grid, without float dust', () => {
  assert.strictEqual(K.moveKhz(14150.3, 1, 1, true), 14151);
  assert.strictEqual(K.moveKhz(14150.3, -1, 1, true), 14150);
  assert.strictEqual(K.moveKhz(14112.451, 0.1, 0.1, true), 14112.5);
  assert.strictEqual(K.moveKhz(7030.01, 0.01, 0.01, true), 7030.02);
  assert.strictEqual(K.moveKhz(14150.3, 3, 1, true), 14153);
});

const vfo = read('renderer', 'vfo-popout.html'), scope = read('renderer', 'scope-popout.js');
const web = read('renderer', 'remote.js'), main = read('main.js'), server = read('lib', 'remote-server.js');

test('every step-tuning route passes the switch', () => {
  assert.ok(/moveHz\(currentFreqHz, stepHz, STEPS\[stepIdx\]\.hz, tuneSnap\)/.test(vfo), 'VFO window knob');
  assert.ok(/stepFreqHz\(currentFreqHz, STEPS\[stepIdx\]\.hz, dir, tuneSnap\)/.test(vfo), 'VFO window wheel, buttons, arrow keys');
  assert.strictEqual((scope.match(/moveHz\(centerHz, .*tuneStepHz, tuneSnap\)/g) || []).length, 2, 'Band Scope wheel and arrow keys');
  assert.ok(read('renderer', 'scope-popout.html').includes('../lib/vfo-step-keys.js'), 'the Band Scope loads the module');
  assert.strictEqual((web.match(/moveKhz\([^\n]*, step, tuneSnap\)/g) || []).length, 4, 'Web: step up, step down, small dial, big dial');
  assert.ok(/stepFreqHz\([^\n]*, dir, tuneSnap\)/.test(web), 'Web wheel and arrow keys');
  assert.ok(/moveHz\(scopeDialHz\(\), step, scopeTuneStepHz, tuneSnap\)/.test(web), 'Web scope wheel');
});
test('typed frequencies, spots and clicks do not', () => {
  const body = (src, head) => { const i = src.indexOf(head); assert.ok(i >= 0, head); return src.slice(i, src.indexOf('\n}', i)); };
  assert.ok(!/tuneSnap/.test(body(vfo, 'function tuneFromPopout(')) && !/tuneSnap/.test(body(vfo, 'function tuneJumpFromPopout(')));
  assert.ok(!/tuneSnap/.test(body(scope, 'function tuneToFraction(')) && !/tuneSnap/.test(body(scope, 'function tuneDial(')) && !/tuneSnap/.test(body(scope, 'function tuneSpot(')));
  const dpTune = web.slice(web.indexOf('function dpTune('), web.indexOf('\n  }', web.indexOf('function dpTune(')));
  assert.ok(!/tuneSnap/.test(dpTune));
});
test('one switch, off by default, shared like the step; a guest cannot move it', () => {
  assert.ok(/'tuneSnap',/.test(main.slice(main.indexOf('const GLOBAL_KEYS'), main.indexOf(']);', main.indexOf('const GLOBAL_KEYS')))));
  assert.ok(/ipcMain\.handle\('tune-snap-get', \(\) => settings\.tuneSnap === true\)/.test(main), 'unset reads as off');
  assert.ok(/let tuneSnap = false;/.test(vfo) && /let tuneSnap = false;/.test(scope) && /let tuneSnap = false;/.test(web));
  assert.ok(/id="s-tune-snap"/.test(vfo) && /id="echo-tune-snap"/.test(read('renderer', 'remote.html')));
  assert.ok(/case 'set-tune-snap':\n\s+if \(this\._guestLocked\(ws\)\) \{ this\.emit\('tune-step-refused'\); break; \}/.test(server));
});

if (failed) { console.log(failed + ' failed'); process.exit(1); }
console.log('all passed');
