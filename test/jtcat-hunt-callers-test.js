#!/usr/bin/env node
'use strict';
// Hunt remembers who called (#323) and goes back to a station that answers
// late (#1320). Runs main.js's own functions with the engine stubbed.
const assert = require('assert');
const path = require('path');
const vm = require('vm');
const { readSrc } = require('./_src');
const main = readSrc(path.join(__dirname, '..', 'main.js'));
const R = require('../lib/jtcat-run-callers');
const SM = require('../lib/jtcat-state-machine');

let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}
function slice(from, to) {
  const a = main.indexOf(from), b = main.indexOf(to, a + 1);
  assert.ok(a >= 0 && b > a, 'slice ' + from);
  return main.slice(a, b);
}
const ME = 'W1ME';
const dec = (text, db, o) => ({ text, db, df: 1200, slot: 'odd', ...o });

function shack(o) {
  const log = [], sent = [];
  const eng = { _txEnabled: true, _txActive: false, setRxFreq() {}, setTxFreq() {}, setTxMessage: async (m) => { sent.push(m); }, setTxSlot() {}, tryImmediateTx() {} };
  const c = {
    settings: { jtcatAnswerCallers: true }, ft8Engine: eng, jtcatAutoCqMode: 'all', jtcatAutoCqOwner: 'popout',
    popoutJtcatQso: null, remoteJtcatQso: null, _jtcatSessionLimit: {}, now: 1e6, worked: [], held: [], ignored: [], band: '20M', swr: false, mayStart: true,
    JtcatRunCallers: R, JtcatParser: require('../renderer/jtcat-parser'), HuntFilters: require('../lib/jtcat-hunt-filters'),
    _autoSeqEnabled: () => true, jtcatFdContext: () => null, onAirCall: () => ME, jtcatIgnoreList: () => c.ignored,
    jtcatCurrentBandMode: () => ({ band: c.band, mode: 'FT8' }), jtcatSessionKey: (a, b, m) => `${a}|${b}|${m}`, jtcatSessionMark() {},
    jtcatLogReviews: { holds: (x) => c.held.includes(x) }, jtcatWorkedInfo: (x) => ({ blocking: c.worked.includes(x) }),
    JtcatTxSlot: require('../lib/jtcat-tx-slot'), jtcatTxSlotLock: () => c.lock || null, JtcatSessionLimit: { mayStartNew: () => c.mayStart },
    jtcatSwrLatchBlocksHunt: () => c.swr, sendCatLog: (m) => log.push(m), jtcatReplySlot: (_e, call, slot) => { c.slot = slot; return true; },
    popoutBroadcastQso() {}, remoteJtcatBroadcastQso() {}, broadcastAutoCqState() {}, jtcatHuntStatusWorking() {},
    jtcatRunCallersWindowMs: () => 60000,
    processPopoutJtcatQso: (r) => SM.advanceJtcatQso(c.popoutJtcatQso, r, (m) => { c.popoutJtcatQso.txMsg = m; }, () => {}, {}),
    processRemoteJtcatQso: (r) => SM.advanceJtcatQso(c.remoteJtcatQso, r, (m) => { c.remoteJtcatQso.txMsg = m; }, () => {}, {}),
    log, sent,
  };
  Object.assign(c, o);
  c.Date = { now: () => c.now };
  vm.createContext(c);
  vm.runInContext(slice('const jtcatHuntCallers = new', 'function jtcatRunCallersWindowMs()')
    + slice('async function jtcatTryAnswerDirectCaller(', '// One give-up executor')
    + '\nthis.tick = jtcatHuntCallersTick; this.late = jtcatHuntLateAnswerTick; this.answer = jtcatTryAnswerDirectCaller; this.q = jtcatHuntCallers; this.txOff = (v) => { _jtcatHuntTxOff = v; }; this.txHeld = jtcatHuntTxHeld;', c);
  // One decode cycle in the order the decode handler runs it.
  c.cycle = async (results) => {
    c.now += 15000;
    c.tick(results);
    c.late();
    if (c.jtcatAutoCqMode !== 'off' && c.txHeld()) return false; // as the handler: wiring test below
    if (c.jtcatAutoCqMode !== 'off' && !c.popoutJtcatQso && !c.remoteJtcatQso && !c.swr) return c.answer(results, ME, 'FN42');
    return false;
  };
  return c;
}
const hunting = (call, o) => ({ mode: 'reply', phase: 'reply', call, _hunt: true, ...o });
const inQso = (call) => ({ mode: 'reply', phase: 'r+report', call, _hunt: true });

(async () => {
  await test('callers during a QSO are answered when it ends, first caller first, not strongest first', async () => {
    const c = shack({ popoutJtcatQso: inQso('K9XYZ') });
    await c.cycle([dec('W1ME N8PFK EM79', -18)]);
    await c.cycle([]);
    await c.cycle([dec('W1ME N8PFK EM79', -18), dec('W1ME K1ABC FN42', 5)]);
    assert.strictEqual(c.popoutJtcatQso.call, 'K9XYZ', 'the QSO is not disturbed');
    c.popoutJtcatQso = null;
    assert.strictEqual(await c.cycle([]), true);
    assert.strictEqual(c.popoutJtcatQso.call, 'N8PFK');
    assert.strictEqual(c.sent.pop(), 'N8PFK W1ME -18');
    c.popoutJtcatQso = null;
    await c.cycle([dec('W1ME K1ABC FN42', 5)]);
    assert.strictEqual(c.popoutJtcatQso.call, 'K1ABC', 'then the next in line');
  });

  await test('#1320: a station given up on answers while Hunt calls another: Hunt goes back, with an R+report', async () => {
    const c = shack({ popoutJtcatQso: hunting('K2BBB') });
    c.q.noteAbandoned('K1AAA|20M|FT8');
    assert.strictEqual(await c.cycle([dec('W1ME K1AAA -07', -11)]), true);
    assert.strictEqual(c.popoutJtcatQso.call, 'K1AAA');
    assert.strictEqual(c.sent.pop(), 'K1AAA W1ME R-11');
    assert.strictEqual(c.slot, 'odd');
    assert.ok(c.log.some((l) => /K1AAA is answering late: leaving K2BBB/.test(l)));
  });

  await test('only once per station given up on', async () => {
    const c = shack({ popoutJtcatQso: hunting('K2BBB') });
    c.q.noteAbandoned('K1AAA|20M|FT8');
    await c.cycle([dec('W1ME K1AAA -07', -11)]);
    c.popoutJtcatQso = hunting('K2BBB');
    await c.cycle([dec('W1ME K1AAA -07', -11)]);
    assert.strictEqual(c.popoutJtcatQso.call, 'K2BBB');
  });

  const stays = (name, set, results) => test('Hunt does not leave its call: ' + name, async () => {
    const c = shack({ popoutJtcatQso: hunting('K2BBB') });
    c.q.noteAbandoned('K1AAA|20M|FT8');
    set(c);
    await c.cycle(results || [dec('W1ME K1AAA -07', -11)]);
    assert.strictEqual(c.popoutJtcatQso.call, 'K2BBB');
    assert.deepStrictEqual(c.sent, []);
  });
  await stays('the operator picked the station', (c) => { delete c.popoutJtcatQso._hunt; });
  await stays('the station has answered', (c) => { c.popoutJtcatQso.phase = 'r+report'; });
  await stays('the caller is one Hunt never called', () => {}, [dec('W1ME N8PFK EM79', -3)]);
  await stays('TX is off', (c) => { c.ft8Engine._txEnabled = false; });
  await stays('the radio is transmitting', (c) => { c.ft8Engine._txActive = true; });
  await stays('the setting is off', (c) => { c.settings.jtcatAnswerCallers = false; });
  await stays('Hunt is off', (c) => { c.jtcatAutoCqMode = 'off'; });
  await stays('the SWR guard holds TX', (c) => { c.swr = true; });
  await stays('the session limit has run out', (c) => { c.mayStart = false; });
  await stays('already worked', (c) => { c.worked = ['K1AAA']; });
  await stays('waiting in the Log QSO window', (c) => { c.held = ['K1AAA']; });
  await stays('on the Never answer list', (c) => { c.ignored = ['K1AAA']; });

  const nobody = (name, change) => test('a remembered caller is not answered: ' + name, async () => {
    const c = shack({ popoutJtcatQso: inQso('K9XYZ') });
    await c.cycle([dec('W1ME N8PFK EM79', -10)]);
    await c.cycle([dec('W1ME N8PFK EM79', -10)]);
    c.popoutJtcatQso = null;
    const results = change(c) || [];
    assert.strictEqual(await c.cycle(results), false);
    assert.strictEqual(c.popoutJtcatQso, null);
  });
  await nobody('they went on to someone else', () => [dec('K5ZZZ N8PFK -10', -10)]);
  await nobody('too long ago', (c) => { c.now += 60000; });
  await nobody('the band changed', (c) => { c.band = '40M'; });
  await nobody('worked meanwhile', (c) => { c.worked = ['N8PFK']; });
  await nobody('the setting was turned off', (c) => { c.settings.jtcatAnswerCallers = false; });

  await test('a station the operator cancelled is not called again, whatever it sends', async () => {
    for (const x of ['R-07', 'RR73', 'EM79', '-07']) {
      const c = shack({ popoutJtcatQso: inQso('K9XYZ') });
      await c.cycle([dec('W1ME K9XYZ R-07', -9)]);
      c.q.drop('K9XYZ'); c.popoutJtcatQso = null; c.ft8Engine._txEnabled = false;
      assert.strictEqual(await c.cycle([dec('W1ME K9XYZ ' + x, -9)]), false);
      assert.strictEqual(c.ft8Engine._txEnabled, false);
      assert.ok(!c.sent.some(Boolean));
    }
  });

  await test('TX off during a contact: a caller heard after it is not answered later; TX on again, it is', async () => {
    const c = shack({ popoutJtcatQso: inQso('K9XYZ') });
    c.txOff(true); c.ft8Engine._txEnabled = false;
    await c.cycle([dec('W1ME N8PFK EM79', -10)]);
    await c.cycle([dec('W1ME N8PFK EM79', -10)]);
    c.popoutJtcatQso = null;
    assert.strictEqual(await c.cycle([]), false);
    assert.strictEqual(c.ft8Engine._txEnabled, false);
    c.popoutJtcatQso = inQso('K9XYZ'); c.ft8Engine._txEnabled = true;
    await c.cycle([dec('W1ME N8PFK EM79', -10)]);
    c.popoutJtcatQso = null;
    assert.strictEqual(await c.cycle([]), true);
  });

  await test('given up on twice without ever going back: Hunt still goes back', async () => {
    const c = shack({ popoutJtcatQso: hunting('K2BBB') });
    c.q.noteAbandoned('K1AAA|20M|FT8'); c.q.noteAbandoned('K1AAA|20M|FT8');
    await c.cycle([dec('W1ME K1AAA -07', -11)]);
    assert.strictEqual(c.popoutJtcatQso.call, 'K1AAA');
  });

  await test('the phone owns the QSO: the late answer goes to the phone\'s', async () => {
    const c = shack({ jtcatAutoCqOwner: 'remote', remoteJtcatQso: hunting('K2BBB') });
    c.q.noteAbandoned('K1AAA|20M|FT8');
    await c.cycle([dec('W1ME K1AAA -07', -11)]);
    assert.strictEqual(c.remoteJtcatQso.call, 'K1AAA');
    assert.strictEqual(c.popoutJtcatQso, null);
  });

  await test('a cancelled station the operator calls by hand, or a new Hunt, is remembered again', () => {
    const q = new R.RunCallerQueue();
    const heard = () => { q.note([dec('W1ME K9XYZ -07', -9)], ME, 1000, ''); return !!q.pick({ nowMs: 1000 }).best; };
    q.drop('K9XYZ');
    assert.strictEqual(heard(), false);
    q.clear({ keepDropped: true });
    assert.strictEqual(heard(), false);
    q.undrop('K9XYZ');
    assert.strictEqual(heard(), true);
    q.drop('K9XYZ'); q.clear();
    assert.strictEqual(heard(), true);
    assert.ok(/jtcatHuntCallers\.undrop\(newCall\);/.test(slice('async function jtcatSupersedeQsos(', '\n}\n')));
  });

  await test('after a cancel, others who call are still answered; the cancelled station is not', async () => {
    const c = shack();
    c.q.drop('K9XYZ'); c.ft8Engine._txEnabled = false;
    assert.strictEqual(await c.cycle([dec('W1ME K9XYZ EM79', 9), dec('W1ME N8PFK EM79', -15)]), true);
    assert.strictEqual(c.popoutJtcatQso.call, 'N8PFK');
    // Not in the queue (Field Day): straight from the decode, the same.
    const f = shack({ jtcatFdContext: () => ({ myExch: '1D CT' }) });
    f.q.drop('K9XYZ'); f.ft8Engine._txEnabled = false;
    assert.strictEqual(await f.cycle([dec('W1ME K9XYZ EM79', 9)]), false);
    assert.strictEqual(f.ft8Engine._txEnabled, false);
  });

  await test('TX off with nothing running: a caller in the next decode does not turn TX back on', async () => {
    const c = shack();
    c.txOff(true); c.ft8Engine._txEnabled = false;
    for (const x of ['EM79', '-07', 'R-07']) assert.strictEqual(await c.cycle([dec('W1ME N8PFK ' + x, 3)]), false);
    assert.strictEqual(c.ft8Engine._txEnabled, false);
    assert.deepStrictEqual(c.sent, []);
    c.ft8Engine._txEnabled = true; // TX on, or a call of the operator's own
    assert.strictEqual(await c.cycle([dec('W1ME N8PFK EM79', 3)]), true);
  });

  await test('TX off: Hunt picks no CQ, and does not fall back to calling CQ', () => {
    // One condition stands before both the callers and the CQs.
    assert.ok(/if \(jtcatAutoCqMode !== 'off' && !popoutJtcatQso && !remoteJtcatQso\) \{[\s\S]{0,200}if \([^\n]* && !jtcatHuntTxHeld\(\)\) \{[\s\S]{0,500}jtcatTryAnswerDirectCaller\([\s\S]{0,300}jtcatWorkableCallers\(/.test(main));
    let period = 0, started = 0;
    const c = { settings: { jtcatHuntCqFallback: true, ultracat: true }, ft8Engine: { _txEnabled: false }, onAirCall: () => ME, popoutJtcatQso: null, remoteJtcatQso: null,
      jtcatHuntFallbackMode: '', jtcatAutoCqMode: 'all', jtcatFullAutoCq: false, jtcatHuntQuietPeriods: 0, _jtcatHuntQuietPeriod: '', JTCAT_HUNT_FALLBACK_PERIODS: 3,
      jtcatModeHopDefersCqFallback: () => false, jtcatWorkableCallers: () => [], jtcatPeriodUtc: () => ++period, jtcatHuntFallbackStart: () => { started++; } };
    vm.createContext(c);
    vm.runInContext('let _jtcatHuntTxOff = true;' + slice('function jtcatHuntTxHeld() {', '\n}\n') + '\n}\n' + slice('function jtcatHuntCqFallbackTick(', '\n}\n') + '\n}\nthis.t = jtcatHuntCqFallbackTick;', c);
    for (let i = 0; i < 8; i++) c.t([], 'FT8');
    assert.strictEqual(started, 0);
    c.ft8Engine._txEnabled = true;
    for (let i = 0; i < 3; i++) c.t([], 'FT8');
    assert.strictEqual(started, 1);
  });

  await test('wiring: a Cancel is not TX off; the web page\'s TX button sends TX off; switching Hunt on asks for TX', () => {
    assert.ok(!/_jtcatHuntTxOff/.test(slice("remoteServer.on('jtcat-cancel-qso'", '\n  });')));
    const web = readSrc(path.join(__dirname, '..', 'renderer', 'remote.js'));
    assert.ok(/ft8Send\(\{ type: 'jtcat-cancel-qso' \}\);\s*ft8Send\(\{ type: 'jtcat-enable-tx', enabled: false \}\);/.test(web));
    assert.ok(/!wasHunting\) \{ jtcatHuntCallers\.clear\(\); _jtcatHuntTxOff = false; \}/.test(slice('function setJtcatHuntMode(', '\n}\n')));
  });

  await test('wiring: Cancel and Skip, in the window and on the phone, drop the station', () => {
    assert.ok(main.includes('if (remoteJtcatQso) jtcatHuntCallers.drop(remoteJtcatQso.call);'));
    assert.strictEqual(main.split('jtcatHuntCallers.drop(q.call);').length, 4);
  });

  await test('the station just worked is not a waiting caller', async () => {
    const c = shack({ popoutJtcatQso: inQso('K9XYZ') });
    await c.cycle([dec('W1ME K9XYZ R-07', -5)]);
    c.popoutJtcatQso = null;
    assert.strictEqual(await c.cycle([]), false);
  });

  await test('wiring: fed before the QSO is cleared, checked before the Hunt block, emptied by Hunt off and TX off', () => {
    const feed = main.indexOf("jtcatHuntCallersTick(data.results || []);");
    const done = main.indexOf("if (remoteJtcatQso && remoteJtcatQso.phase === 'done') {", feed);
    const late = main.indexOf("jtcatHuntLateAnswerTick();", done);
    const guard = main.indexOf("if (jtcatAutoCqMode !== 'off' && !popoutJtcatQso && !remoteJtcatQso) {", late);
    assert.ok(feed > 0 && done > feed && late > done && guard > late);
    assert.ok(/if \(m === 'off'\) \{\s*jtcatAutoCqWorkedSession\.clear\(\);\s*jtcatHuntCallers\.clear\(\);/.test(slice('function setJtcatHuntMode(', '\n}\n')));
    assert.strictEqual(main.split('_jtcatHuntTxOff = !enabled;').length, 3);
    assert.ok(/if \(qso\._hunt && qso\.call\) \{[\s\S]{0,200}jtcatHuntCallers\.noteAbandoned/.test(slice('function jtcatHandleRetryStall(', '\n}\n')));
  });

  console.log(`\nHunt callers: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
