#!/usr/bin/env node
'use strict';
// #2220: once the operator turns TX off, nothing in JTCAT transmits by itself
// until the operator turns it on (lib/jtcat-tx-hold.js). The real engines and
// manager here; the same rule through main.js is in test/jtcat-run-callers-test.js.
const assert = require('assert');
const { JtcatManager } = require('../lib/jtcat-manager');
const JtcatTxState = require('../lib/jtcat-tx-state');
const { createTxHold, cqModifier } = require('../lib/jtcat-tx-hold');

const pending = [];
let pass = 0, fail = 0;
const test = (name, fn) => pending.push([name, fn]);

const MIN = 60000, ME = 'W5XY';
function fakeEngine() {
  return { _txEnabled: false, _txActive: false, msg: '', setTxMessage(m) { this.msg = m; } };
}
// A shack: two QSO slots, Run and Hunt, and what the hold asks it to do.
function shack(engines) {
  const s = { t: 1e6, qsos: { popout: null, remote: null }, hunt: false, run: '', did: [], logs: [], notices: [], line: [] };
  s.engines = engines || [fakeEngine()];
  s.hold = createTxHold({
    engines: () => s.engines, engineOf: (q) => q.engine || s.engines[0],
    qso: (surface) => s.qsos[surface], put: (surface, q) => { s.qsos[surface] = q; },
    hunting: () => s.hunt, runOwner: () => s.run, windowMs: () => MIN,
    resumeRun: (o) => s.did.push('run ' + o),
    freshCq: async (m) => { s.did.push('cq ' + m); return { phase: 'cq', fresh: true }; },
    lifted: () => s.did.push('lifted'), changed: () => s.did.push('changed'),
    huntStatus: { txOff: () => s.line.push('off'), txOn: () => s.line.push('on') },
    notice: (m) => s.notices.push(m), log: (m) => s.logs.push(m),
  }, () => s.t);
  for (const e of s.engines) s.hold.guard(e);
  return s;
}
const did = (s) => s.did.filter((d) => d !== 'changed' && d !== 'lifted');
const contact = (call, more) => ({ mode: 'reply', phase: 'r+report', call, myCall: ME, txMsg: `${call} ${ME} R-10`, ...more });

test('every kind of engine refuses to be enabled while the hold is on, also one built after TX off', () => {
  const s = shack([]);
  const manager = new JtcatManager();
  manager.setTxHold(s.hold);
  let told = 0;
  manager.on('tx-enabled', () => told++);
  try {
    for (const mode of ['FT8', 'FT4', 'MSK144', 'PSK31', 'JTTY', 'JS8']) {
      const before = manager.startSlice({ sliceId: 'default', mode, myCall: ME, myGrid: 'EM12' });
      s.engines = [before];
      before._txEnabled = true;
      assert.strictEqual(!!before._txEnabled, true, mode + ': TX never turned off works as before');
      s.hold.txSwitch(false);
      assert.strictEqual(!!before._txEnabled, false, mode);
      const rebuilt = manager.startSlice({ sliceId: 'default', mode, myCall: ME, myGrid: 'EM12' });
      s.engines = [rebuilt];
      rebuilt._txEnabled = true; // what an automatic path does
      assert.strictEqual(!!rebuilt._txEnabled, false, mode + ': rebuilt');
      s.hold.txSwitch(true);
      assert.strictEqual(!!rebuilt._txEnabled, true, mode + ': TX on');
    }
    assert.ok(told > 0, 'the TX button is still told');
  } finally { manager.stopAll(); }
});

test('the JS8 engine keeps its own rule: TX off drops what was not sent, and a reply sets nothing going', () => {
  const s = shack([]);
  const manager = new JtcatManager();
  manager.setTxHold(s.hold);
  try {
    const e = manager.startSlice({ sliceId: 'default', mode: 'JS8', myCall: ME, myGrid: 'EM12' });
    s.engines = [e];
    assert.ok(e.setTxText('HB EM12') > 0);
    e._txEnabled = true;
    s.hold.txSwitch(false);
    assert.strictEqual(e.txQueueLength, 0);
    assert.strictEqual(e.tryImmediateTx(), false);
    assert.strictEqual(e._txEnabled, false);
  } finally { manager.stopAll(); }
});

test('the button watcher of lib/jtcat-tx-state.js works under the gate', () => {
  const s = shack([]), e = fakeEngine();
  let told = 0;
  JtcatTxState.watch(e, () => told++);
  s.hold.guard(e);
  s.engines = [e];
  e._txEnabled = true; s.hold.txSwitch(false); e._txEnabled = true;
  assert.strictEqual(told, 2, 'on, off; the refused one is not a change');
});

test('TX off reaches every slice, and never touches a message on the air', () => {
  const s = shack([fakeEngine(), fakeEngine()]);
  for (const e of s.engines) { e._txEnabled = true; e.msg = 'CQ'; }
  s.engines[1]._txActive = true;
  s.run = 'popout';
  s.qsos.popout = { phase: 'cq', call: null, txMsg: 'CQ' };
  s.hold.txSwitch(false);
  s.hold.tick([]);
  assert.deepStrictEqual(s.engines.map((e) => [e._txEnabled, e._txActive, e.msg]), [[false, false, 'CQ'], [false, true, 'CQ']]);
  assert.ok(s.qsos.popout);
  s.engines[1]._txActive = false;
  s.hold.tick([]);
  assert.strictEqual(s.qsos.popout, null, 'after it: Run\'s CQ is not left to go out later');
  assert.deepStrictEqual(s.engines.map((e) => e.msg), ['', '']);
});

test('a contact that ends during the last message: its text is emptied once the message is over', () => {
  const s = shack();
  const e = s.engines[0];
  s.run = 'popout';
  s.qsos.popout = contact('K1ABC', { phase: 'done' });
  e._txActive = true; e.msg = 'K1ABC W5XY RR73';
  s.hold.txSwitch(false);
  assert.strictEqual(s.hold.waits('popout'), true);
  assert.strictEqual(s.qsos.popout, null);
  assert.strictEqual(e.msg, 'K1ABC W5XY RR73');
  e._txActive = false;
  s.hold.tick([]);
  assert.strictEqual(e.msg, '');
});

test('Run waits, says so once, and goes on when TX is turned on', () => {
  const s = shack();
  s.run = 'remote';
  assert.strictEqual(s.hold.waits('remote'), false, 'TX on');
  s.hold.txSwitch(false);
  assert.strictEqual(s.hold.waits('remote'), true);
  assert.strictEqual(s.hold.waits('remote'), true);
  assert.deepStrictEqual(s.notices, ['TX is off. Run waits until you turn TX on.']);
  s.t += 30 * MIN;
  s.hold.txSwitch(true);
  assert.deepStrictEqual(did(s), ['run remote']);
  assert.strictEqual(s.hold.waits('remote'), false);
});

test('Hunt: its own line says it, off and on', () => {
  const s = shack();
  s.hunt = true; s.run = 'popout'; // its fallback Run
  s.hold.txSwitch(false);
  s.hold.waits('popout');
  assert.deepStrictEqual([s.line, s.notices], [['off'], []]);
  s.hold.operatorStarts();
  assert.deepStrictEqual(s.line, ['off', 'on']);
});

test('TX on: a contact is gone on with only if they called us, or TX went off, within a minute', () => {
  for (const [lastHeard, kept, phase] of [[null, false], [`${ME} K1ABC R-07`, true], [`<${ME}> K1ABC`, true], ['CQ POTA K1ABC FN42', false],
    ['CQ POTA K1ABC FN42', true, 'reply'], ['W9ZZZ K1ABC -03', false], ['W9ZZZ K1ABC -03', false, 'reply'],
    [`W9ZZZ RR73; ${ME} <K1ABC> -04`, true], ['W9ZZZ RR73; K9ZZZ <K1ABC> -04', false], [`K1ABC ${ME} R-10`, false]]) {
    const s = shack();
    s.qsos.popout = contact('K1ABC', phase ? { phase } : {});
    s.engines[0].msg = s.qsos.popout.txMsg;
    s.hold.txSwitch(false);
    s.t += 5 * MIN;
    s.hold.tick(lastHeard ? [{ text: lastHeard }] : []);
    s.t += MIN - 1;
    s.hold.txSwitch(true);
    assert.strictEqual(!!s.qsos.popout, kept, String(lastHeard));
    assert.strictEqual(s.engines[0].msg, kept ? `K1ABC ${ME} R-10` : '', String(lastHeard));
    assert.strictEqual(s.engines[0]._txEnabled, true, 'TX is on either way');
    assert.strictEqual(s.notices.length, kept ? 0 : 1, 'and the operator is told when it was left');
  }
  const quick = shack();
  quick.qsos.remote = contact('K1ABC');
  quick.hold.txSwitch(false); quick.t += 59000; quick.hold.txSwitch(true);
  assert.ok(quick.qsos.remote);
});

test('TX on, multi-slice: the contact goes on on its own slice, and only there', () => {
  const s = shack([fakeEngine(), fakeEngine()]);
  s.qsos.popout = contact('K1ABC', { engine: s.engines[1] });
  s.hold.txSwitch(false);
  s.hold.txSwitch(true);
  assert.deepStrictEqual(s.engines.map((e) => e._txEnabled), [false, true]);
});

test('a contact left behind does not stop Run or Hunt: they go on, with no message about it', () => {
  for (const who of ['run', 'hunt']) {
    const s = shack();
    if (who === 'run') s.run = 'popout'; else s.hunt = true;
    s.qsos.popout = contact('K1ABC');
    s.hold.txSwitch(false);
    s.notices.length = 0;
    s.t += 10 * MIN;
    s.hold.txSwitch(true);
    assert.strictEqual(s.qsos.popout, null);
    assert.deepStrictEqual(did(s), who === 'run' ? ['run popout'] : []);
    assert.deepStrictEqual(s.notices, []);
  }
});

test('the operator\'s own CQ, minutes later: built again with its modifier, never sent as it was', async () => {
  const s = shack();
  const old = { mode: 'cq', phase: 'cq', call: null, myCall: ME, txMsg: 'CQ POTA W5XY EM12' };
  s.qsos.remote = old;
  s.engines[0].msg = old.txMsg;
  s.hold.txSwitch(false);
  s.hold.tick([]);
  assert.strictEqual(s.qsos.remote, old, 'it may stay selected meanwhile');
  s.t += 10 * MIN;
  s.hold.txSwitch(true);
  assert.strictEqual(s.engines[0].msg, '');
  await null; await null;
  assert.deepStrictEqual(did(s), ['cq POTA']);
  assert.strictEqual(s.qsos.remote.fresh, true);
  assert.strictEqual(cqModifier({ myCall: ME, txMsg: 'CQ W5XY EM12' }), '');
});

test('TX off and on within one message: everything goes on as it was', () => {
  const s = shack();
  const q = contact('K1ABC');
  s.qsos.popout = q; s.run = 'popout';
  s.engines[0]._txActive = true; s.engines[0].msg = q.txMsg;
  s.hold.txSwitch(false); s.t += 2 * MIN; s.hold.txSwitch(true); // however long the message (PSK31)
  assert.strictEqual(s.qsos.popout, q);
  assert.deepStrictEqual([s.engines[0].msg, s.engines[0]._txEnabled, did(s).length], [q.txMsg, true, 0]);
});

test('a press that asks to transmit lifts it; the QSO being started is not looked at, and nothing else starts', () => {
  const s = shack();
  s.run = 'popout';
  s.qsos.popout = contact('K1ABC');
  s.hold.txSwitch(false);
  s.t += 10 * MIN;
  const u = contact('N8PFK', { phase: '73', txMsg: 'N8PFK W5XY 73' });
  s.qsos.remote = u; s.engines[0].msg = u.txMsg;
  s.hold.operatorStarts(u);
  assert.strictEqual(s.qsos.remote, u);
  assert.strictEqual(s.engines[0].msg, u.txMsg);
  assert.strictEqual(s.qsos.popout, null, 'the old contact does not go out behind it');
  assert.deepStrictEqual(did(s), []);
  s.engines[0]._txEnabled = true;
  assert.strictEqual(s.engines[0]._txEnabled, true);
});

test('TX never turned off: a press or TX on changes nothing but the main engine\'s TX', () => {
  const s = shack([fakeEngine(), fakeEngine()]);
  s.qsos.popout = contact('K1ABC'); s.run = 'popout';
  s.t += 10 * MIN;
  s.hold.operatorStarts(); s.hold.operatorStarts(true); s.hold.tick([]); s.hold.txSwitch(true);
  assert.ok(s.qsos.popout);
  assert.deepStrictEqual([s.did, s.line, s.notices, s.logs], [[], [], [], []]);
  assert.deepStrictEqual(s.engines.map((e) => e._txEnabled), [true, false]);
  assert.strictEqual(s.hold.holdsBack('x'), false);
  assert.strictEqual(s.hold.spotWaits('K1ABC'), false);
});

test('what is held is said once for each thing, and again after the next TX off', () => {
  const s = shack();
  s.hold.txSwitch(false);
  for (let i = 0; i < 3; i++) { assert.ok(s.hold.spotWaits('K1ABC')); assert.ok(s.hold.holdsBack('JS8 mail')); }
  assert.deepStrictEqual(s.notices, ['TX is off: K1ABC is not called until you turn TX on.', 'TX is off: JS8 mail waits until you turn TX on or send something.']);
  s.hold.txSwitch(true); s.hold.txSwitch(false);
  s.hold.spotWaits('K1ABC');
  assert.strictEqual(s.notices.length, 3);
});

test('the TX button: on while Run or Hunt will send by itself, off while they wait', () => {
  const s = shack();
  assert.strictEqual(s.hold.txShown(), false);
  for (const set of [() => { s.run = 'popout'; }, () => { s.run = ''; s.hunt = true; }]) {
    set();
    assert.strictEqual(s.hold.txShown(), true);
    s.hold.txSwitch(false);
    assert.strictEqual(s.hold.txShown(), false);
    s.hold.txSwitch(true);
  }
  s.hunt = false;
  assert.strictEqual(s.hold.txShown(), true, 'the engine is on');
});

test('no engine running: TX off is still remembered, and nothing breaks', () => {
  const s = shack([]);
  s.engines = [null];
  s.hold.txSwitch(false); s.hold.tick([]);
  assert.strictEqual(s.hold.txHeld(), true);
  s.hold.txSwitch(true);
  assert.strictEqual(s.hold.txHeld(), false);
});

(async () => {
  for (const [name, fn] of pending) {
    try { await fn(); pass++; console.log('  ok  ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
  }
  console.log(`\nJTCAT TX hold: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
