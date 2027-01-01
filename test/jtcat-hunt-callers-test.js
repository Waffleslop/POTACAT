#!/usr/bin/env node
'use strict';
// Hunt remembers who called (#323), goes back to a station that answers late
// (#1320), and holds still while the operator has TX off or has cancelled a
// station. The real lib/jtcat-hunt-callers.js and state machine, with a fake
// radio. main.js's own part is run in test/jtcat-run-callers-test.js.
const assert = require('assert');
const R = require('../lib/jtcat-run-callers');
const SM = require('../lib/jtcat-state-machine');
const TxSlot = require('../lib/jtcat-tx-slot');
const { createHuntCallers } = require('../lib/jtcat-hunt-callers');
const { createHuntStatus } = require('../lib/jtcat-hunt-status');

let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}
const ME = 'W1ME';
const dec = (text, db, o) => ({ text, db, df: 1200, slot: 'odd', ...o });

function shack(o) {
  const log = [], sent = [], line = [];
  const c = {
    eng: { _txEnabled: true, _txActive: false, setTxMessage: (m) => { sent.push(m); } },
    popout: null, remote: null, owner: 'popout', hunt: true, filling: false, run: false, answers: true, fd: false,
    now: 1e6, worked: [], held: [], ignored: [], band: '20M', swr: false, mayStart: true, lock: null, log, sent, line,
  };
  Object.assign(c, o);
  const status = createHuntStatus({ log: (m) => log.push(m), send: (s) => line.push(s) });
  c.status = status;
  c.q = createHuntCallers({
    engines: () => [c.eng, ...(c.slices || [])],
    qso: (s) => c[s], hunting: () => c.hunt, fillingIn: () => c.filling, runOn: () => c.run, answers: () => c.answers && !c.fd,
    myCall: () => ME, bandMode: () => ({ band: c.band, mode: 'FT8' }), sessionKey: (a, b, m) => `${a}|${b}|${m}`, windowMs: () => 60000,
    blocked: (x) => c.worked.includes(x) || c.held.includes(x) || c.ignored.includes(x),
    slotOk: (slot) => TxSlot.workableUnderLock(c.lock, slot),
    mayStart: () => !c.swr && c.mayStart,
    letGo: (s) => { c[s] = null; }, status, log: (m) => log.push(m),
  }, () => c.now);
  c.gaveUpOn = (call) => c.q.gaveUp({ call, _hunt: true });
  // One decode cycle in the order the decode handler runs it, and its answer.
  c.cycle = async (results) => {
    c.now += 15000;
    c.q.tick(results);
    c.q.beforePick('FT8');
    if (!c.hunt || c.popout || c.remote || c.swr || c.q.txHeld()) return false;
    const next = c.answers && c.q.next(results, ME);
    if (!next) return false;
    c.slot = next.decode.slot;
    const qso = { mode: 'cq', phase: 'cq', call: null, grid: null, txMsg: '', report: null, sentReport: null, myCall: ME, myGrid: 'FN42', txRetries: 0 };
    SM.advanceJtcatQso(qso, next.results, (m) => { qso.txMsg = m; }, () => {}, {});
    if (qso.phase === 'cq') return false;
    c.eng._txEnabled = true;
    c[c.owner] = qso;
    sent.push(qso.txMsg);
    return true;
  };
  return c;
}
const hunting = (call, o) => ({ mode: 'reply', phase: 'reply', call, _hunt: true, ...o });
const inQso = (call) => ({ mode: 'reply', phase: 'r+report', call, _hunt: true });

(async () => {
  await test('callers during a QSO are answered when it ends, first caller first, not strongest first', async () => {
    const c = shack({ popout: inQso('K9XYZ') });
    await c.cycle([dec('W1ME N8PFK EM79', -18)]);
    await c.cycle([]);
    await c.cycle([dec('W1ME N8PFK EM79', -18), dec('W1ME K1ABC FN42', 5)]);
    assert.strictEqual(c.popout.call, 'K9XYZ', 'the QSO is not disturbed');
    c.popout = null;
    assert.strictEqual(await c.cycle([]), true);
    assert.strictEqual(c.popout.call, 'N8PFK');
    assert.strictEqual(c.sent.pop(), 'N8PFK W1ME -18');
    c.popout = null;
    await c.cycle([dec('W1ME K1ABC FN42', 5)]);
    assert.strictEqual(c.popout.call, 'K1ABC', 'then the next in line');
  });

  await test('#1320: a station given up on answers while Hunt calls another: Hunt goes back, with an R+report', async () => {
    const c = shack({ popout: hunting('K2BBB') });
    c.gaveUpOn('K1AAA');
    assert.strictEqual(await c.cycle([dec('W1ME K1AAA -07', -11)]), true);
    assert.strictEqual(c.popout.call, 'K1AAA');
    assert.strictEqual(c.sent.pop(), 'K1AAA W1ME R-11');
    assert.strictEqual(c.slot, 'odd');
    assert.ok(c.log.some((l) => /K1AAA is answering late: leaving K2BBB/.test(l)));
  });

  await test('only once per station given up on', async () => {
    const c = shack({ popout: hunting('K2BBB') });
    c.gaveUpOn('K1AAA');
    await c.cycle([dec('W1ME K1AAA -07', -11)]);
    c.popout = hunting('K2BBB');
    await c.cycle([dec('W1ME K1AAA -07', -11)]);
    assert.strictEqual(c.popout.call, 'K2BBB');
  });

  const stays = (name, set, results) => test('Hunt does not leave its call: ' + name, async () => {
    const c = shack({ popout: hunting('K2BBB') });
    c.gaveUpOn('K1AAA');
    set(c);
    await c.cycle(results || [dec('W1ME K1AAA -07', -11)]);
    assert.strictEqual(c.popout.call, 'K2BBB');
    assert.deepStrictEqual(c.sent, []);
  });
  await stays('the operator picked the station', (c) => { delete c.popout._hunt; });
  await stays('the station has answered', (c) => { c.popout.phase = 'r+report'; });
  await stays('the caller is one Hunt never called', () => {}, [dec('W1ME N8PFK EM79', -3)]);
  await stays('TX is off', (c) => { c.eng._txEnabled = false; });
  await stays('the radio is transmitting', (c) => { c.eng._txActive = true; });
  await stays('the setting is off', (c) => { c.answers = false; });
  await stays('Hunt is off', (c) => { c.hunt = false; });
  await stays('the SWR guard holds TX', (c) => { c.swr = true; });
  await stays('the session limit has run out', (c) => { c.mayStart = false; });
  await stays('already worked', (c) => { c.worked = ['K1AAA']; });
  await stays('waiting in the Log QSO window', (c) => { c.held = ['K1AAA']; });
  await stays('on the Never answer list', (c) => { c.ignored = ['K1AAA']; });

  const nobody = (name, change) => test('a remembered caller is not answered: ' + name, async () => {
    const c = shack({ popout: inQso('K9XYZ') });
    await c.cycle([dec('W1ME N8PFK EM79', -10)]);
    await c.cycle([dec('W1ME N8PFK EM79', -10)]);
    c.popout = null;
    const results = change(c) || [];
    assert.strictEqual(await c.cycle(results), false);
    assert.strictEqual(c.popout, null);
  });
  await nobody('they went on to someone else', () => [dec('K5ZZZ N8PFK -10', -10)]);
  await nobody('too long ago', (c) => { c.now += 60000; });
  await nobody('the band changed', (c) => { c.band = '40M'; });
  await nobody('worked meanwhile', (c) => { c.worked = ['N8PFK']; });
  await nobody('the setting was turned off', (c) => { c.answers = false; });

  await test('a station the operator cancelled is not called again, whatever it sends', async () => {
    for (const x of ['R-07', 'RR73', 'EM79', '-07']) {
      const c = shack({ popout: inQso('K9XYZ') });
      await c.cycle([dec('W1ME K9XYZ R-07', -9)]);
      c.q.drop('K9XYZ'); c.popout = null; c.eng._txEnabled = false;
      assert.strictEqual(await c.cycle([dec('W1ME K9XYZ ' + x, -9)]), false);
      assert.strictEqual(c.eng._txEnabled, false);
      assert.ok(!c.sent.some(Boolean));
    }
  });

  await test('TX off during a contact: a caller heard after it is not answered later; TX on again, it is', async () => {
    const c = shack({ popout: inQso('K9XYZ') });
    c.q.txSwitch(false);
    await c.cycle([dec('W1ME N8PFK EM79', -10)]);
    await c.cycle([dec('W1ME N8PFK EM79', -10)]);
    c.popout = null;
    assert.strictEqual(await c.cycle([]), false);
    assert.strictEqual(c.eng._txEnabled, false);
    c.popout = inQso('K9XYZ'); c.eng._txEnabled = true;
    await c.cycle([dec('W1ME N8PFK EM79', -10)]);
    c.popout = null;
    assert.strictEqual(await c.cycle([]), true);
  });

  await test('given up on twice without ever going back: Hunt still goes back', async () => {
    const c = shack({ popout: hunting('K2BBB') });
    c.gaveUpOn('K1AAA'); c.gaveUpOn('K1AAA');
    await c.cycle([dec('W1ME K1AAA -07', -11)]);
    assert.strictEqual(c.popout.call, 'K1AAA');
  });

  await test('the phone owns the QSO: the late answer goes to the phone\'s', async () => {
    const c = shack({ owner: 'remote', remote: hunting('K2BBB') });
    c.gaveUpOn('K1AAA');
    await c.cycle([dec('W1ME K1AAA -07', -11)]);
    assert.strictEqual(c.remote.call, 'K1AAA');
    assert.strictEqual(c.popout, null);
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
  });

  await test('after a cancel, others who call are still answered; the cancelled station is not', async () => {
    const c = shack();
    c.q.drop('K9XYZ'); c.eng._txEnabled = false;
    assert.strictEqual(await c.cycle([dec('W1ME K9XYZ EM79', 9), dec('W1ME N8PFK EM79', -15)]), true);
    assert.strictEqual(c.popout.call, 'N8PFK');
    // Not in the queue (Field Day): straight from the decode, the same.
    const f = shack({ fd: true });
    f.q.drop('K9XYZ'); f.eng._txEnabled = false;
    assert.strictEqual(await f.cycle([dec('W1ME K9XYZ EM79', 9)]), false);
    assert.strictEqual(f.eng._txEnabled, false);
  });

  await test('TX off with nothing running: a caller in the next decode does not turn TX back on', async () => {
    const c = shack();
    c.q.txSwitch(false);
    for (const x of ['EM79', '-07', 'R-07']) assert.strictEqual(await c.cycle([dec('W1ME N8PFK ' + x, 3)]), false);
    assert.strictEqual(c.eng._txEnabled, false);
    assert.deepStrictEqual(c.sent, []);
    c.eng._txEnabled = true; // TX on, or a call of the operator's own
    assert.strictEqual(await c.cycle([dec('W1ME N8PFK EM79', 3)]), true);
  });

  await test('the station just worked is not a waiting caller', async () => {
    const c = shack({ popout: inQso('K9XYZ') });
    await c.cycle([dec('W1ME K9XYZ R-07', -5)]);
    c.popout = null;
    assert.strictEqual(await c.cycle([]), false);
  });

  await test('a cancelled or skipped station is left alone in Hunt and in its fallback Run, not in a Run the operator started', () => {
    const c = shack();
    c.q.drop('K9XYZ');
    assert.strictEqual(c.q.skips('K9XYZ'), true, 'Hunt');
    assert.strictEqual(c.q.skips('N8PFK'), false);
    Object.assign(c, { hunt: false, run: true, filling: true });
    assert.strictEqual(c.q.skips('K9XYZ'), true, 'the fallback Run is still Hunt');
    c.q.tick([]); // the fallback Run empties the queue, never the cancels
    assert.strictEqual(c.q.skips('K9XYZ'), true);
    c.filling = false;
    assert.strictEqual(c.q.skips('K9XYZ'), false, 'the operator\'s own Run answers everybody');
  });

  await test('a station in the Log QSO window or on Never answer is not answered straight from a decode either', async () => {
    for (const k of ['held', 'ignored', 'worked']) {
      const c = shack({ [k]: ['N8PFK'] });
      assert.strictEqual(await c.cycle([dec('W1ME N8PFK EM79', 3)]), false, k);
    }
  });

  await test('the "TX is off" line comes with TX off, once, and goes the moment TX is on again', async () => {
    const shown = (c) => { const s = c.line[c.line.length - 1]; return (s && !s.off && s.text) || ''; };
    const held = async () => {
      const c = shack();
      c.q.txSwitch(false);
      await c.cycle([]); await c.cycle([]);
      assert.match(shown(c), /TX is off/);
      assert.strictEqual(c.line.length, 1, 'said once');
      return c;
    };
    let c = await held();
    c.q.txSwitch(true);
    assert.strictEqual(shown(c), '', 'the TX button');
    c = await held();
    c.eng._txEnabled = true; // the operator called somebody
    await c.cycle([]);
    assert.strictEqual(shown(c), '', 'a call of the operator\'s own');
    c = await held();
    c.q.started();
    assert.strictEqual(shown(c), '', 'Hunt switched on');
    c = await held();
    c.status.clear();
    assert.strictEqual(shown(c), '', 'Hunt ended');
    // Turning TX on does not wipe what the line says about anything else.
    c = shack(); c.status.working('K9XYZ'); c.q.txSwitch(true);
    assert.strictEqual(shown(c), 'Hunt: working K9XYZ');
  });

  await test('TX off reaches every slice; TX on only the one Hunt uses', () => {
    const c = shack({ slices: [{ _txEnabled: true }] });
    c.q.txSwitch(false);
    assert.deepStrictEqual([c.eng._txEnabled, c.slices[0]._txEnabled], [false, false]);
    c.q.txSwitch(true);
    assert.deepStrictEqual([c.eng._txEnabled, c.slices[0]._txEnabled], [true, false]);
  });

  await test('what the TX button shows: on while Hunt may transmit by itself, off once the operator says so', () => {
    const c = shack();
    c.eng._txEnabled = false; // a QSO was given up on; Hunt goes on
    assert.strictEqual(c.q.txShown(), true);
    c.popout = inQso('K9XYZ'); c.q.txSwitch(false);
    assert.strictEqual(c.q.txShown(), false, 'TX off in the middle of a QSO');
    c.q.txSwitch(true);
    assert.strictEqual(c.q.txShown(), true);
    Object.assign(c, { hunt: false, popout: null }); c.eng._txEnabled = false;
    assert.strictEqual(c.q.txShown(), false, 'Hunt off, nothing enabled');
  });

  console.log(`\nHunt callers: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
