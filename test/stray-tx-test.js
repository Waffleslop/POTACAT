#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// "The radio transmitted without POTACAT keying it" (main.js txNoteRadioPtt)
// raised two false alarms (Discord report, 2026-12-01, FT-991A over CAT):
//  (a) POTACAT's own ATU tune on a radio that is not a Flex: only a Flex tune
//      was tracked, so the CAT tune carrier read as "not ours".
//  (b) Right after POTACAT's own release: the unkey went out and the keyed
//      flag cleared, then a TX report already in flight opened a new "not
//      ours" episode ("back on receive after 1 s of transmit POTACAT did not
//      start").
// The rule is lib/stray-tx.js. A genuine transmit POTACAT did not start is
// still reported, including one that is still on when either excuse runs out.
// Run: node test/stray-tx-test.js
const assert = require('assert');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');
const S = require('../lib/stray-tx');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}

// ── lib/stray-tx.js ─────────────────────────────────────────────────────
test('POTACAT holding TX now is ours, with no recheck', () => {
  assert.deepStrictEqual(S.judgeRadioTx({ now: 5000, ownNow: true }), { verdict: 'ours', recheckInMs: 0 });
});
test('a tune POTACAT started is ours until it ends or 30 s pass', () => {
  const j = S.judgeRadioTx({ now: 10300, ownNow: false, tuneStartedAt: 10000 });
  assert.strictEqual(j.verdict, 'own-tune');
  assert.strictEqual(j.recheckInMs, 10000 + S.OWN_TUNE_MS - 10300 + 1000, 'asks again one poll after the window');
  assert.strictEqual(S.judgeRadioTx({ now: 10000 + S.OWN_TUNE_MS, ownNow: false, tuneStartedAt: 10000 }).verdict, 'not-ours');
  assert.strictEqual(S.judgeRadioTx({ now: 12000, ownNow: false, tuneStartedAt: 10000, tuneEndedAt: 11000 }).verdict, 'not-ours', 'the tune ended');
});
test('a TX report within the release window is the tail of POTACAT\'s own transmission', () => {
  const j = S.judgeRadioTx({ now: 20150, ownNow: false, releasedAt: 20000 });
  assert.strictEqual(j.verdict, 'release-tail');
  assert.strictEqual(j.recheckInMs, 20000 + S.RELEASE_TAIL_MS - 20150 + 1000);
  assert.strictEqual(S.judgeRadioTx({ now: 20000 + S.RELEASE_TAIL_MS, ownNow: false, releasedAt: 20000 }).verdict, 'not-ours');
});
test('the window is short: one default poll plus a second of margin', () => {
  assert.strictEqual(S.RELEASE_TAIL_MS, 2000);
  assert.strictEqual(S.OWN_TUNE_MS, 30000);
});
test('no tune, no recent release, not keyed: not ours', () => {
  assert.deepStrictEqual(S.judgeRadioTx({ now: 90000, ownNow: false }), { verdict: 'not-ours', recheckInMs: 0 });
  assert.strictEqual(S.judgeRadioTx({ now: 90000, ownNow: false, releasedAt: 10000, tuneStartedAt: 5000 }).verdict, 'not-ours');
});

// ── main.js txNoteRadioPtt, run as written ──────────────────────────────
const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
const slice = (a, b) => main.slice(main.indexOf(a), main.indexOf(b, main.indexOf(a)));

function loadNote() {
  const logs = [];
  const timers = [];
  let now = 1000000;
  const FakeDate = { now: () => now };
  const controller = { _transport: { _lastPinState: { dtr: false, rts: false } }, _model: {}, _transmitting: false };
  const idle = [];
  const ctx = {
    cat: controller, logs, Date: FakeDate, Math,
    setTimeout: (fn, ms) => { const t = { fn, at: now + ms, live: true }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.live = false; },
    sendCatLog: (l) => logs.push(l),
    _isEffectivelyTransmitting: () => false, _externalAtuActive: false, _stationSetupTxTest: false, _stationSetupTxBusy: false, _atuTuneEpisode: null,
    pttRouteLabel: () => 'CAT', _currentMode: 'USB', _currentFreqHz: 14200000,
    _cwOwnKeyingNow: () => false,
    idleRxOperatorTook: (why) => idle.push(why),
    TxLimitLib: require('../lib/tx-limit'),
    StrayTxLib: S,
    // A report of receive clears a custom CAT button's limit (lib/custom-cat-keying.js); none is armed here.
    CustomCatKeying: require('../lib/custom-cat-keying'), txLimit: () => ({ armed: null }),
  };
  vm.createContext(ctx);
  vm.runInContext(slice('let _txUnsolicitedSince = 0;', '// --- SSB-over-DATA: key only once') + '\nthis.note = txNoteRadioPtt; this.ownRelease = (typeof txNoteOwnRelease === "function") ? txNoteOwnRelease : () => {};', ctx);
  // The radio's report: the controller flips _transmitting and emits 'ptt'.
  const report = (on) => { controller._transmitting = on; ctx.note(controller, on); };
  const advance = (ms) => {
    now += ms;
    for (const t of timers) if (t.live && t.at <= now) { t.live = false; t.fn(); }
  };
  const stray = () => logs.filter((l) => /transmitted without POTACAT keying it|did not start|WARNING/.test(l));
  return { ctx, controller, logs, idle, report, advance, stray, now: () => now };
}

test('(a) POTACAT\'s own ATU tune on a CAT radio (FT-991A) is not "not ours"', () => {
  const h = loadNote();
  h.controller._ownTuneStartedAt = h.now();   // RigController.startTune
  h.advance(150);
  h.report(true);                              // the tune carrier
  h.advance(4000);
  h.report(false);                             // tune done
  assert.deepStrictEqual(h.stray(), [], h.logs.join('\n'));
  assert.deepStrictEqual(h.idle, [], 'Idle Mode is not ended by our own tune');
});

test('(b) a TX report in flight at POTACAT\'s own release is not "not ours"', () => {
  const h = loadNote();
  // POTACAT keyed, the radio reported TX, POTACAT sent TX0; and cleared its flag.
  h.controller._pttReleasedAt = h.now();       // RigController.setTransmit(false)
  h.advance(120);
  h.report(true);                              // the answer to the TX; poll sent before the unkey
  h.advance(1000);
  h.report(false);                             // the next poll: receive
  assert.deepStrictEqual(h.stray(), [], h.logs.join('\n'));
  assert.deepStrictEqual(h.idle, []);
});

test('(b) a release by a route outside the CAT controller (handleRemotePtt) counts the same', () => {
  const h = loadNote();
  h.ctx.ownRelease();
  h.advance(300);
  h.report(true);
  h.advance(900);
  h.report(false);
  assert.deepStrictEqual(h.stray(), [], h.logs.join('\n'));
});

test('a genuine un-keyed transmit is still reported and still ends Idle Mode', () => {
  const h = loadNote();
  h.report(true);
  h.advance(3000);
  h.report(false);
  assert.strictEqual(h.logs.filter((l) => /transmitted without POTACAT keying it/.test(l)).length, 1, h.logs.join('\n'));
  assert.ok(h.logs.some((l) => /back on receive after 3 s of transmit POTACAT did not start/.test(l)), h.logs.join('\n'));
  assert.deepStrictEqual(h.idle, ['the radio was keyed at the radio']);
});

test('a hand-mic over long after a release or a tune is reported', () => {
  const h = loadNote();
  h.controller._pttReleasedAt = h.now();
  h.controller._ownTuneStartedAt = h.now();
  h.advance(S.OWN_TUNE_MS + 5000);
  h.report(true);
  assert.strictEqual(h.idle.length, 1);
  assert.strictEqual(h.stray().length, 1);
});

test('a stray transmit that starts inside the release window and stays on is reported when the window runs out', () => {
  const h = loadNote();
  h.controller._pttReleasedAt = h.now();
  h.advance(500);
  h.report(true);                              // excused for now
  assert.deepStrictEqual(h.idle, []);
  h.advance(S.RELEASE_TAIL_MS + 1000);         // the radio still says TX after the window plus a poll
  assert.strictEqual(h.idle.length, 1, 'Idle Mode ends');
  assert.strictEqual(h.stray().length, 1, h.logs.join('\n'));
  h.advance(4000);
  h.report(false);
  assert.ok(h.logs.some((l) => /back on receive after \d+ s of transmit POTACAT did not start/.test(l)));
});

test('a transmit after our own tune ended is reported (the tune excuse does not outlive the tune)', () => {
  const h = loadNote();
  h.controller._ownTuneStartedAt = h.now();
  h.advance(100); h.report(true);
  h.advance(3000); h.report(false);            // tune over
  h.advance(5000); h.report(true);             // the operator keys the hand mic
  assert.strictEqual(h.idle.length, 1);
  assert.strictEqual(h.stray().length, 1);
});

test('a tune carrier still on past the tune window is reported', () => {
  const h = loadNote();
  h.controller._ownTuneStartedAt = h.now();
  h.advance(100); h.report(true);
  h.advance(S.OWN_TUNE_MS + 1000);
  assert.strictEqual(h.idle.length, 1);
  assert.strictEqual(h.stray().length, 1);
});

test('POTACAT keying again before the recheck is ours: nothing logged', () => {
  const h = loadNote();
  h.controller._pttReleasedAt = h.now();
  h.advance(200); h.report(true);
  h.ctx._isEffectivelyTransmitting = () => true;
  h.advance(S.RELEASE_TAIL_MS + 1000);
  assert.deepStrictEqual(h.stray(), []);
});

// ── RigController: where the timestamps come from ───────────────────────
function controller(codec) {
  const { RigController } = require('../lib/rig-controller');
  const t = new EventEmitter(); t.connect = () => {}; t.disconnect = () => {};
  t.writes = []; t.write = (c) => t.writes.push(c); t.setPin = (p, done) => { t.pins = p; if (done) done(); };
  const rc = new RigController({ brand: 'Test', protocol: 'kenwood', caps: {}, cw: {} }, t, codec);
  rc.connected = true;
  return { rc, t };
}
function codec() {
  const c = new EventEmitter();
  c.sent = [];
  c.setTransmit = (on) => c.sent.push(['tx', on]);
  c.getAtuStartSequence = () => null;
  c.startTune = () => c.sent.push(['tune']);
  c.setTxHint = () => {};
  return c;
}

test('every CAT tune POTACAT starts is stamped, whatever the radio', () => {
  const c = codec(); const { rc } = controller(c);
  const before = Date.now();
  rc.startTune();
  assert.ok(rc._ownTuneStartedAt >= before);
  assert.deepStrictEqual(c.sent, [['tune']], 'the tune command is unchanged');
});

test('POTACAT\'s own release is stamped; an unkey it never keyed is not', () => {
  const c = codec(); const { rc } = controller(c);
  rc.setTransmit(false);
  assert.ok(!rc._pttReleasedAt, 'nothing to release');
  rc.setTransmit(true);
  assert.ok(!rc._pttReleasedAt);
  const before = Date.now();
  rc.setTransmit(false);
  assert.ok(rc._pttReleasedAt >= before);
  assert.deepStrictEqual(c.sent, [['tx', false], ['tx', true], ['tx', false]], 'the keying commands are unchanged');
  const c2 = codec(); const r2 = controller(c2);
  r2.rc.setTransmitLine('rts', true); r2.rc.setTransmitLine('rts', false);
  assert.ok(r2.rc._pttReleasedAt >= before, 'the RTS/DTR keying line too');
  assert.deepStrictEqual(r2.t.pins, { rts: false });
});

// ── Wiring ──────────────────────────────────────────────────────────────
test('main.js asks lib/stray-tx.js and notes releases at the effective-TX edge', () => {
  const body = main.slice(main.indexOf('function txNoteRadioPtt('), main.indexOf('\n}\n', main.indexOf('function txNoteRadioPtt(')));
  assert.ok(/StrayTxLib\.judgeRadioTx\(/.test(body));
  const b = main.slice(main.indexOf('function _broadcastEffectiveTxState('), main.indexOf('\n}\n', main.indexOf('function _broadcastEffectiveTxState(')));
  assert.ok(/txNoteOwnRelease\(\)/.test(b));
});

console.log(`\nStray TX note: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
