#!/usr/bin/env node
'use strict';
// #1354: CW text, the CW paddle and key, and a TCI rig's key-down end Idle
// Mode before they key, as PTT does; Idle Mode's own transmissions stop first;
// and the window Idle Mode closes afterwards does not unkey the operator.
// Run: node test/idle-key-down-test.js

const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');

const root = path.join(__dirname, '..');
const main = readSrc(path.join(root, 'main.js'));
const server = readSrc(path.join(root, 'lib', 'remote-server.js'));

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
function body(src, start, end = '\n}\n') {
  const i = src.indexOf(start);
  assert.ok(i >= 0, 'found ' + start);
  const j = src.indexOf(end, i);
  return src.slice(i, j > 0 ? j : i + 8000);
}
/** `first` appears in `src`, and before `then`. */
function before(src, first, then) {
  const a = src.indexOf(first), b = src.indexOf(then);
  assert.ok(a >= 0, 'has ' + first);
  assert.ok(b >= 0, 'has ' + then);
  assert.ok(a < b, first + ' comes before ' + then);
}

// ── the rules (lib/idle-key-down.js) ─────────────────────────────────────────
function rig({ idle = true, onAir = false, ptt = false } = {}) {
  const { createIdleKeyDown, LATE_STOP_MS } = require('../lib/idle-key-down');
  const s = { idle, onAir, ptt, t: 1000, log: [] };
  s.k = createIdleKeyDown({
    idleActive: () => s.idle, idleOnAir: () => s.onAir,
    haltIdleTx: () => { s.log.push('halt'); s.onAir = false; },
    endIdle: () => { assert.strictEqual(s.onAir, false, 'idle still on the air when it ended'); s.log.push('end'); s.idle = false; },
    pttUp: () => s.ptt, now: () => s.t,
  });
  s.LATE = LATE_STOP_MS;
  return s;
}

test('a key-down during idle ends it at once, once; nothing is keyed here', () => {
  const s = rig();
  assert.strictEqual(s.k.beforeKey('cw'), true);
  assert.deepStrictEqual(s.log, ['end']);
  assert.strictEqual(s.k.beforeKey('cw'), false); // the next element
  assert.deepStrictEqual(s.log, ['end']);
});

test('an idle transmission is stopped before idle ends and before the operator keys', () => {
  const s = rig({ onAir: true });
  s.k.beforeKey('cw');
  s.log.push('key');
  assert.deepStrictEqual(s.log, ['halt', 'end', 'key']);
});

test('no idle session: nothing runs, and a later stop releases PTT as before', () => {
  const s = rig({ idle: false, onAir: true });
  assert.strictEqual(s.k.beforeKey('cw'), false);
  assert.deepStrictEqual(s.log, []);
  assert.strictEqual(s.k.mayUnkey(), true);
});

test("the closing window's stop does not unkey the CW it ended for", () => {
  const s = rig();
  s.k.beforeKey('cw');
  s.t += 200;
  assert.strictEqual(s.k.mayUnkey(), false);
  s.ptt = true; // a PTT of ours came up meanwhile: the safety release stands
  assert.strictEqual(s.k.mayUnkey(), true);
  s.ptt = false;
  s.t += s.LATE;
  assert.strictEqual(s.k.mayUnkey(), true);
});

test('a failing teardown never stops the operator keying', () => {
  const { createIdleKeyDown } = require('../lib/idle-key-down');
  const boom = () => { throw new Error('x'); };
  const k = createIdleKeyDown({ idleActive: () => true, idleOnAir: () => true, haltIdleTx: boom, endIdle: boom, pttUp: () => false });
  assert.strictEqual(k.beforeKey('cw'), true);
});

// ── main.js and the server use them ──────────────────────────────────────────
test('CW text ends idle after the licence gate and before any backend keys', () => {
  const b = body(main, 'function sendCwTextToRadio(text, opts) {');
  before(b, "ownTxPrivilegeRefused('CW')", 'idleKeyDown.beforeKey(');
  before(b, 'idleKeyDown.beforeKey(', '_sendCwTextToRadioImpl(text');
});

test('the CW key ends idle after the pass gate and before the first key line moves', () => {
  const b = body(main, '  paddleKeyRig = ({ down }) => {', '\n  };\n');
  before(b, "passTxAllowed('CW')", 'if (down) idleKeyDown.beforeKey(');
  before(b, 'if (down) idleKeyDown.beforeKey(', 'smartSdr.cwPttOn()');
});

test('a paddle press ends idle before the keyer times its first element, on every surface', () => {
  const press = body(main, 'function idleCwPress() {');
  before(press, "passTxAllowed('CW')", 'idleKeyDown.beforeKey(');
  for (const c of ['Dit', 'Dah']) {
    const b = body(main, `ipcMain.on('cw-paddle-${c.toLowerCase()}'`, '\n  });');
    before(b, 'if (pressed && keyer) idleCwPress();', `keyer.paddle${c}(pressed)`);
  }
  before(body(main, 'function keyboardPaddleInput(w, input) {'), 'idleCwPress();', 'keyer.paddleDit(pressed)');
  assert.ok(/rs\.on\('cw-press', idleCwPress\)/.test(main));
  before(body(server, "      case 'paddle':", "      case 'cw-key': {"), "if (msg.state) this.emit('cw-press')", 'this._cwKeyer.paddleDit(!!msg.state)');
  before(body(server, "      case 'cw-key': {", "      case 'cw-diag': {"), "if (msg.down) this.emit('cw-press')", 'this._cwPlayout.push(');
});

test('TCI: the phone voice ends idle before it keys', () => {
  before(body(main, 'function tciRigVoicePtt(state) {'), 'idleKeyDown.beforeKey(', 'tciRig.startVoiceTx(');
});

test('TCI: a JTCAT over in the idle window keeps that window, then ends idle, then keys', () => {
  const b = body(main, 'function tciRigJtcatTx(data, mode) {');
  before(b, 'autoIdleJtcatOpenedPopout = false;', "idleRxOperatorTook('a transmit started')");
  before(b, "idleRxOperatorTook('a transmit started')", 'tciRig.startTx(');
});

test('the JTCAT and SSTV stops ask before they release PTT', () => {
  before(body(main, 'function stopJtcat() {'), 'if (!idleKeyDown.mayUnkey()) {', "forceReleaseIcomNetworkTx('JTCAT stop')");
  assert.ok(/if \(idleKeyDown\.mayUnkey\(\)\) \{ try \{ handleRemotePtt\(false\); \} catch \{\} \}/.test(body(main, '  function stopSstv() {', '\n  }\n')));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
