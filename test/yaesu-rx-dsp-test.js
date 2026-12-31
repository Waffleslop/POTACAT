// Contour, manual notch, IF shift and the width read back on a Yaesu (#570,
// the Yaesu part of #324): what each model is sent and how its answer is read,
// from its own CAT reference; nothing while transmitting; a moving slider does
// not flood the radio; a value from the last radio never stays; every other
// model is sent nothing new.
// Run: node test/yaesu-rx-dsp-test.js
'use strict';
const assert = require('assert');
const { startClock, advance, stopClock, Trace, makeRig } = require('./_tx-trace');
const { RigController } = require('../lib/rig-controller');
const { RIG_MODELS, GENERIC_CAPS } = require('../lib/rig-models');
const { RIG_CONTROLS } = require('../lib/rig-controls');
const { isGuestRigAction } = require('../lib/guest-pass-authority');
const RxDsp = require('../lib/rx-dsp');
const { SEND_MS, SETTLE_MS } = require('../lib/codecs/yaesu-rx-dsp');

let pass = 0, fail = 0;
function test(name, fn) {
  startClock();
  try { fn(); pass++; console.log('  ok   ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack)); } finally { stopClock(); }
}
const OURS = /^(CO|BP|IS|SH0;|EX\d+)/;
const YAESU = ['FT-710', 'FTDX10', 'FTDX101D', 'FTDX101MP', 'FT-991/991A', 'FT-891', 'FTX-1 Field', 'FTX-1 Optima'];

/** A rig on a fake link with its real poll loop. `answers` is what the radio holds: question -> value part. */
function rigOn(name, { answers = null, mode = 'USB' } = {}) {
  const r = makeRig('kenwood', name, { trace: new Trace() });
  delete r.rig._startPolling; // the real one again
  const sent = [], got = [];
  const write = r.transport.write.bind(r.transport);
  r.transport.write = (d) => {
    sent.push(String(d));
    write(d);
    if (answers) for (const c of String(d).split(';').filter(Boolean)) {
      if (c in answers) r.transport.reply(c + answers[c] + ';');
      else { const q = Object.keys(answers).find((k) => c.startsWith(k)); if (q) answers[q] = c.slice(q.length); }
    }
    return true;
  };
  r.rig.on('rxDsp', (p) => got.push(p));
  const widths = [];
  r.rig.on('passband', (hz) => widths.push(hz));
  r.transport.open();
  r.codec._lastParsedMode = mode;
  sent.length = 0;
  return { ...r, sent, got, widths, state: () => Object.assign({}, ...got), ours: () => sent.filter((s) => OURS.test(s)) };
}

console.log('Yaesu contour, manual notch and IF shift (#570)');

// [set value, command] per model. Each line is from that model's CAT reference.
const EX = {
  'FT-710': ['030205', '030206', '030201'], 'FTDX10': ['030202', '030203', '030204'],
  'FTDX101D': ['030202', '030203', '030205'], 'FTDX101MP': ['030202', '030203', '030205'],
  'FT-991/991A': ['112', '113', '114'], 'FT-891': ['1202', '1203', '1204'],
  'FTX-1 Field': ['030305', '030306', '030301'], 'FTX-1 Optima': ['030305', '030306', '030301'],
};
// What each answers to ID;, from the same references.
const ID = { 'FT-710': '0800', 'FTDX10': '0761', 'FTDX101D': '0681', 'FTDX101MP': '0682', 'FT-991/991A': '0670', 'FT-891': '0650', 'FTX-1 Field': '0840', 'FTX-1 Optima': '0840' };
const SHIFT = { 'FT-991/991A': ['IS0+1000;', 'IS0-0020;', 'IS0+0000;'], 'FT-891': ['IS01+1000;', 'IS01-0020;', 'IS00+0000;'] };
for (const name of YAESU) {
  test(name + ': each control is sent, and its answer read, in this radio\'s own form', () => {
    const [level, width, notch] = EX[name];
    const [up, down, mid] = SHIFT[name] || ['IS00+1000;', 'IS00-0020;', 'IS00+0000;'];
    const table = [
      ['contour', true, 'CO000001;'], ['contour', false, 'CO000000;'],
      ['contourHz', 800, 'CO010800;'], ['contourHz', 3200, 'CO013200;'],
      ['contourLevel', -15, `EX${level}-15;`], ['contourLevel', 0, `EX${level}+00;`], ['contourLevel', 20, `EX${level}+20;`],
      ['contourWidth', 9, `EX${width}09;`],
      ['notch', true, 'BP00001;'], ['notch', false, 'BP00000;'],
      ['notchHz', 1500, 'BP01150;'], ['notchHz', 10, 'BP01001;'],
      ['notchWide', true, `EX${notch}1;`], ['notchWide', false, `EX${notch}0;`],
      ['ifShift', 1000, up], ['ifShift', -20, down], ['ifShift', 0, mid],
    ];
    const r = rigOn(name);
    r.transport.reply(`ID${ID[name]};`);
    for (const [key, value, cmd] of table) {
      r.sent.length = 0;
      assert.strictEqual(r.rig.setRxDsp(key, value), true);
      advance(SEND_MS);
      assert.deepStrictEqual(r.ours().slice(0, 1), [cmd], key + ' ' + value);
      advance(SETTLE_MS + SEND_MS);
      r.got.length = 0;
      r.transport.reply(cmd);
      assert.deepStrictEqual(r.got, [{ [key]: value }], 'read ' + cmd);
    }
  });
}
test('a minus zero from the radio reads as 0; on the FT-891 a shift that is off is 0', () => {
  const r = rigOn('FT-710');
  r.transport.reply('ID0800;EX030205-00;IS00-0000;');
  assert.ok(Object.is(r.state().contourLevel, 0) && Object.is(r.state().ifShift, 0));
  const f = rigOn('FT-891');
  f.transport.reply('IS00+0500;');
  assert.strictEqual(f.state().ifShift, 0);
});
test('a value outside the range is brought into it; one that is not a value sends nothing', () => {
  const r = rigOn('FT-710');
  r.rig.setRxDsp('contourHz', 9000); advance(SEND_MS);
  r.rig.setRxDsp('ifShift', -5000); advance(SEND_MS);
  assert.deepStrictEqual(r.ours().slice(0, 2), ['CO013200;', 'IS00-1200;']);
  r.sent.length = 0;
  for (const v of [undefined, null, '', 'abc', NaN]) assert.strictEqual(r.rig.setRxDsp('notchHz', v), false);
  assert.strictEqual(r.rig.setRxDsp('nothing', 1), false);
  assert.deepStrictEqual(r.ours(), []);
});

// SM0: the S-meter answer that keeps the link counted as alive.
const RADIO = () => ({ SM0: '100', ID: '0800', CO00: '0000', CO01: '0800', EX030205: '-15', EX030206: '10', BP00: '000', BP01: '100', EX030201: '1', IS0: '0+0000', SH0: '013' });
test('all of it is read in the first seconds after connect, and the width comes from the radio\'s own chart', () => {
  const r = rigOn('FT-710', { answers: RADIO() });
  advance(8000);
  assert.deepStrictEqual(r.state(), { contour: false, contourHz: 800, contourLevel: -15, contourWidth: 10, notch: false, notchHz: 1000, notchWide: true, ifShift: 0 });
  assert.strictEqual(r.widths[0], 2400);
});
test('after that one question a second at most, never in the poll\'s burst, and a control that is off is not asked for its settings', () => {
  const r = rigOn('FT-710', { answers: RADIO() });
  advance(12000);
  r.sent.length = 0;
  const perSecond = [];
  for (let i = 0; i < 20; i++) { const n = r.ours().length; const b = r.sent.length; advance(1000); perSecond.push(r.ours().length - n); if (r.sent.slice(b).includes('PC;')) assert.strictEqual(perSecond[i], 0, 'burst'); }
  assert.ok(Math.max(...perSecond) <= 1, perSecond.join());
  assert.deepStrictEqual([...new Set(r.ours())].sort(), ['BP00;', 'CO00;', 'IS0;', 'SH0;']);
});
test('switched on at the radio: seen, and its position is asked for next', () => {
  const answers = RADIO();
  const r = rigOn('FT-710', { answers });
  advance(12000);
  answers.BP00 = '001'; answers.BP01 = '075';
  advance(8000);
  assert.strictEqual(r.state().notch, true);
  assert.strictEqual(r.state().notchHz, 750);
});
test('the width follows the radio: DATA from its own chart; 00, AM and FM are 0, not known, never the last width', () => {
  const r = rigOn('FT-991/991A', { mode: 'DIGU' });
  r.transport.reply('SH017;');
  assert.deepStrictEqual(r.widths, [3000]);
  r.transport.reply('SH000;');
  assert.deepStrictEqual(r.widths, [3000, 0]);
  for (const mode of ['FM', 'AM']) { r.codec._lastParsedMode = mode; r.transport.reply('SH005;'); }
  assert.deepStrictEqual(r.widths, [3000, 0, 0, 0]);
  r.codec._lastParsedMode = ''; // no mode read yet: nothing is said
  r.transport.reply('SH017;');
  assert.strictEqual(r.widths.length, 4);
  const f = rigOn('FT-891');
  f.transport.reply('SH0013;'); // WIDTH off
  assert.deepStrictEqual(f.widths, [0]);
  f.transport.reply('SH0113;');
  assert.deepStrictEqual(f.widths, [0, 2300]);
});

test('a moving slider: a few commands a second, the last value always sent, then one question', () => {
  const r = rigOn('FT-710', { answers: RADIO() });
  advance(12000);
  r.sent.length = 0;
  for (let hz = 500; hz <= 1500; hz += 10) { r.rig.setRxDsp('contourHz', hz); advance(10); } // 101 moves in 1 s
  advance(SETTLE_MS + 2 * SEND_MS);
  const sets = r.sent.filter((s) => /^CO01\d/.test(s));
  assert.ok(sets.length <= 9, sets.length + ' sets');
  assert.strictEqual(sets[sets.length - 1], 'CO011500;');
  assert.strictEqual(r.sent.filter((s) => s === 'CO01;').length, 1);
  assert.strictEqual(r.state().contourHz, 1500);
});
test('an answer to a question from before the change does not move the slider back', () => {
  const r = rigOn('FT-710', { answers: RADIO() });
  advance(12000);
  r.rig.setRxDsp('ifShift', 200);
  r.transport.reply('IS00+0000;');
  assert.strictEqual(r.state().ifShift, 200);
});
test('the radio did not take it: the question after it puts the real value back', () => {
  const answers = RADIO();
  const r = rigOn('FT-710', { answers });
  advance(12000);
  r.rig.setRxDsp('ifShift', 200);
  answers.IS0 = '0+0000';
  advance(SETTLE_MS + SEND_MS);
  assert.strictEqual(r.state().ifShift, 0);
});

for (const [what, key, unkey] of [
  ['PTT', (r) => r.rig.setTransmit(true), (r) => r.rig.setTransmit(false)],
  ['a hand mic, seen by TX;', (r) => r.transport.reply('TX2;'), (r) => r.transport.reply('TX0;')],
]) {
  test(`transmitting (${what}): no question and no change goes out; the change follows on receive`, () => {
    const r = rigOn('FT-710', { answers: RADIO() });
    advance(12000);
    key(r);
    r.sent.length = 0;
    r.rig.setRxDsp('contourHz', 600);
    r.rig.setRxDsp('contourHz', 700);
    advance(9000);
    assert.deepStrictEqual(r.ours(), []);
    unkey(r);
    advance(2000);
    assert.strictEqual(r.ours()[0], 'CO010700;');
    assert.ok(!r.ours().includes('CO010600;'));
  });
}
test('key-down between a change and its question: the question waits too', () => {
  const r = rigOn('FT-710', { answers: RADIO() });
  advance(12000);
  r.rig.setRxDsp('notchHz', 500); r.rig.setRxDsp('ifShift', 40);
  r.rig.setTransmit(true);
  r.sent.length = 0;
  advance(3000);
  assert.deepStrictEqual(r.ours(), []);
});

test('no answer in this mode: the value goes to null, the asking slows down, and it comes back', () => {
  const answers = RADIO();
  const r = rigOn('FT-710', { answers });
  advance(12000);
  delete answers.IS0;
  advance(30000);
  assert.strictEqual(r.state().ifShift, null);
  r.sent.length = 0;
  advance(60000);
  const n = r.ours().filter((s) => s === 'IS0;').length;
  assert.ok(n >= 1 && n <= 5, n + ' questions in a minute');
  answers.IS0 = '0+0100';
  advance(40000);
  assert.strictEqual(r.state().ifShift, 100);
});
test('the link drops with a change waiting: it is not sent to the next connection', () => {
  const r = rigOn('FT-710', { answers: RADIO() });
  advance(12000);
  r.rig.setRxDsp('contourHz', 600); r.rig.setRxDsp('notchHz', 700);
  r.transport.drop();
  r.sent.length = 0;
  advance(1000);
  r.transport.open();
  advance(8000);
  assert.ok(!r.sent.includes('BP01070;'));
  assert.strictEqual(r.rig.setRxDsp('contourHz', 900), true);
});

test('every other model: no caps, nothing asked, nothing sent', () => {
  let n = 0;
  for (const [name, m] of Object.entries(RIG_MODELS)) {
    const mine = YAESU.includes(name);
    assert.strictEqual(!!m.rxDsp, mine, name);
    for (const c of ['contour', 'manualNotch', 'ifShift']) assert.strictEqual(!!m.caps[c], mine, `${name} ${c}`);
    if (mine || m.protocol !== 'kenwood') continue;
    const r = rigOn(name);
    advance(12000);
    for (const f of RxDsp.FIELDS) assert.strictEqual(r.rig.setRxDsp(f.key, 1), false);
    advance(1000);
    // SH0; is a Kenwood's own question (its high cut), so only a Yaesu is held to it.
    assert.deepStrictEqual(r.sent.filter((s) => (m.brand === 'Yaesu' ? OURS : /^(CO0|BP0|IS0)/).test(s) && !/^SH0\d/.test(s)), [], name);
    n++;
  }
  assert.ok(n > 10, n + ' models polled');
  for (const g of Object.values(GENERIC_CAPS)) assert.ok(!g.caps.contour && !g.rxDsp);
});
test('no menu number is near the one a Yaesu must never be sent, EX040101', () => {
  for (const name of YAESU) for (const menus of Object.values(RIG_MODELS[name].rxDsp.byId)) for (const k of ['contourLevel', 'contourWidth', 'notchWidth']) assert.ok(/^\d{3,6}$/.test(menus[k]) && !menus[k].startsWith('0401'), name);
});

// ── Which radio is it: the FT-991 and the FT-991A share a row, not a menu list ──
// The FT-991's 112 is SSB TX BPF, a transmit setting; the FT-991A's is contour level.
const FT991 = (more) => ({ SM0: '100', CO00: '0001', CO01: '0800', BP00: '001', BP01: '100', IS0: '+0000', SH0: '14', EX112: '3', EX113: '1', EX114: '+05', EX115: '10', EX116: '0', ...more });
// EX030704 is the FTX-1 Optima's own power read, there before this and no part of it.
const ex = (r) => r.sent.join('').split(';').filter((c) => c.startsWith('EX') && c !== 'EX030704');
/** Every control, moved the way a client's rig-control does it. */
function moveAll(r) {
  const { control } = require('../main/rx-dsp')({ getCat: () => r.rig, isRemoteMode: () => false, changed: () => {} });
  for (const value of [0, 1, 3, 11, -15, true, false]) for (const f of RxDsp.FIELDS) { control({ action: f.action, value }); advance(300); }
}
test('an FT-991: from connect on, through the raw rig-control too, only its own contour and notch menus 114-116', () => {
  const r = rigOn('FT-991/991A', { answers: FT991({ ID: '0570' }) });
  assert.strictEqual(r.rig.connected, true);
  moveAll(r);
  advance(20000);
  moveAll(r);
  assert.deepStrictEqual([...new Set(ex(r).map((c) => c.slice(0, 5)))].sort(), ['EX114', 'EX115', 'EX116']);
  assert.ok(ex(r).includes('EX114-15') && ex(r).includes('EX11511') && ex(r).includes('EX1161'));
  assert.strictEqual(r.state().contourLevel, 0);
});
test('an FT-991A: its own menus 112-114', () => {
  const r = rigOn('FT-991/991A', { answers: FT991({ ID: '0670', EX112: '+05', EX113: '10', EX114: '0' }) });
  advance(8000);
  moveAll(r);
  assert.deepStrictEqual([...new Set(ex(r).map((c) => c.slice(0, 5)))].sort(), ['EX112', 'EX113', 'EX114']);
});
for (const [what, more] of [['no answer to ID;', {}], ['the ID of another radio', { ID: '0761' }], ['an ID nobody knows', { ID: '9999' }]]) {
  for (const name of YAESU) test(`${name}, ${what}: no menu command at all, asked or sent; contour, notch and shift still work`, () => {
    const r = rigOn(name, { answers: FT991(more.ID === ID[name] ? { ID: '0570' } : more) });
    advance(15000);
    moveAll(r);
    advance(15000);
    assert.deepStrictEqual(ex(r), []);
    for (const k of ['contourLevel', 'contourWidth', 'notchWide']) {
      assert.strictEqual(r.rig.setRxDsp(k, 1), false, k);
      assert.ok(r.state()[k] == null, k + ' has no value, so no slider');
    }
    assert.strictEqual(r.rig.setRxDsp('contour', true), true);
    assert.ok(r.ours().some((c) => /^CO01\d/.test(c)) && r.ours().some((c) => /^BP01\d/.test(c)));
  });
}
test('ID; is asked until it is answered, then no more', () => {
  const answers = FT991({ EX112: '+03' });
  const r = rigOn('FT-991/991A', { answers });
  advance(15000);
  const asked = r.sent.filter((c) => c === 'ID;').length;
  assert.ok(asked >= 2, asked + ' times');
  answers.ID = '0670';
  advance(40000);
  assert.strictEqual(r.state().contourLevel, 3, 'the menus are read once the radio is known');
  r.sent.length = 0;
  advance(60000);
  assert.ok(!r.sent.includes('ID;'));
});
test('the link drops: the next radio on it is unknown again until it answers', () => {
  const answers = FT991({ ID: '0670' });
  const r = rigOn('FT-991/991A', { answers });
  advance(8000);
  assert.strictEqual(r.rig.setRxDsp('contourLevel', 3), true);
  r.transport.drop();
  delete answers.ID;
  advance(1000);
  r.sent.length = 0;
  r.transport.open();
  assert.strictEqual(r.rig.setRxDsp('contourLevel', 3), false);
  advance(10000);
  assert.deepStrictEqual(ex(r), []);
});
// The port stays open; the radio behind it stops answering and another one starts.
function swap(r, answers, silentMs, next) {
  const was = { ...answers };
  for (const k of Object.keys(answers)) delete answers[k];
  advance(silentMs);
  Object.assign(answers, next || was);
}
const F991 = () => FT991({ ID: '0570' }), F991A = () => FT991({ ID: '0670', EX112: '+05', EX113: '10', EX114: '0' });
for (const silentMs of [4000, 8000, 13000, 60000]) {
  test(`the FT-991A goes silent ${silentMs / 1000} s and an FT-991 answers on the same open port: no menu command before its own ID`, () => {
    const answers = F991A();
    const r = rigOn('FT-991/991A', { answers });
    advance(12000);
    assert.strictEqual(r.state().contourLevel, 5);
    r.rig.setRxDsp('notch', true); r.rig.setRxDsp('contourLevel', 9); r.rig.setRxDsp('contourLevel', 8); // one may still wait
    swap(r, answers, silentMs, F991());
    r.sent.length = 0;
    for (let i = 0; i < 40; i++) { r.rig.setRxDsp('contourLevel', 3 + (i % 2)); r.codec.setRxDsp('contourLevel', 6); r.codec.setRxDsp('contourWidth', 3); advance(200); }
    advance(8000);
    const bad = ex(r).filter((c) => /^EX11[23]/.test(c));
    assert.deepStrictEqual(bad, []);
    assert.strictEqual(answers.EX112, '3', 'SSB TX BPF as it was');
    assert.ok(r.sent.indexOf('ID;') >= 0 && r.sent.indexOf('ID;') < r.sent.findIndex((c) => c.startsWith('EX')), 'ID; first');
    r.rig.setRxDsp('contourLevel', -7); advance(2000);
    assert.strictEqual(answers.EX114, '-07', 'its own menu works');
  });
}
test('silent for good: the menu values are taken down and a waiting change is dropped', () => {
  const answers = F991A();
  const r = rigOn('FT-991/991A', { answers });
  advance(12000);
  swap(r, answers, 4000);
  for (const k of Object.keys(answers)) delete answers[k];
  r.rig.setRxDsp('contourLevel', 9);
  advance(15000);
  assert.strictEqual(r.rig.connected, false);
  assert.strictEqual(r.state().contourLevel, null);
  Object.assign(answers, F991A());
  advance(15000);
  assert.strictEqual(answers.EX112, '+05');
  assert.strictEqual(r.state().contourLevel, 5);
});
test('the controller tells the codec when it calls a silent link down, once', () => {
  const answers = F991A();
  const r = rigOn('FT-991/991A', { answers });
  advance(12000);
  let told = 0;
  const own = r.codec.onLinkSilent.bind(r.codec);
  r.codec.onLinkSilent = () => { told++; own(); };
  swap(r, answers, 8000);
  assert.strictEqual(told, 0);
  swap(r, answers, 40000);
  assert.strictEqual(told, 1);
});
test('a radio busy for a few seconds, again and again, keeps its controls; a change made meanwhile goes out after it', () => {
  const answers = F991A();
  const r = rigOn('FT-991/991A', { answers });
  advance(12000);
  r.got.length = 0;
  for (let i = 0; i < 10; i++) { swap(r, answers, 5000); r.rig.setRxDsp('contourLevel', i); advance(5000); assert.strictEqual(Number(answers.EX112), i); }
  assert.ok(!r.got.some((p) => Object.entries(p).some(([k, v]) => v === null && k.startsWith('contour'))), JSON.stringify(r.got));
});
test('polling paused for a while (idle): the radio is asked again before a menu command', () => {
  const answers = F991A();
  const r = rigOn('FT-991/991A', { answers });
  advance(12000);
  r.rig.pausePolling();
  advance(60000);
  swap(r, answers, 0, F991());
  r.sent.length = 0;
  r.rig.setRxDsp('contourLevel', 9);
  advance(2000);
  r.rig.resumePolling();
  advance(8000);
  assert.deepStrictEqual(ex(r).filter((c) => /^EX11[23]/.test(c)), []);
});
test('another ID on the same link: a change waiting for the first radio is not sent to the second', () => {
  const r = rigOn('FT-991/991A');
  r.transport.reply('ID0670;');
  r.rig.setRxDsp('contour', true);
  r.rig.setRxDsp('contourLevel', 3); // waits its turn
  r.transport.reply('ID0570;');
  advance(1000);
  assert.ok(!ex(r).some((c) => c.startsWith('EX112')));
});
test('IF shift: +/-1000 Hz on an FT-991 and until the radio is known, +/-1200 Hz on an FT-991A', () => {
  for (const [id, want] of [[null, 'IS0+1000;'], ['0570', 'IS0+1000;'], ['0670', 'IS0+1200;']]) {
    const r = rigOn('FT-991/991A');
    if (id) r.transport.reply(`ID${id};`);
    r.sent.length = 0;
    r.rig.setRxDsp('ifShift', 1200);
    assert.strictEqual(r.ours()[0], want, String(id));
  }
});

// ── main/rx-dsp.js: what every window and phone is told ───────────────────
function owner({ cat = null, remote = false } = {}) {
  const o = { cat, remote, changes: 0 };
  o.dsp = require('../main/rx-dsp')({ getCat: () => o.cat, isRemoteMode: () => o.remote, changed: () => { o.changes++; } });
  return o;
}
test('the status always carries every field, null without a value, and clear() empties them', () => {
  const o = owner();
  assert.deepStrictEqual(o.dsp.fields(), { contour: null, contourHz: null, contourLevel: null, contourWidth: null, notch: null, notchHz: null, notchWide: null, ifShift: null });
  o.dsp.fromRadio({ ifShift: 100 }); o.dsp.fromRadio({ ifShift: 100 });
  assert.strictEqual(o.changes, 1, 'an unchanged value is not sent again');
  o.dsp.clear(); o.dsp.clear();
  assert.strictEqual(o.changes, 2);
  assert.strictEqual(o.dsp.fields().ifShift, null);
});
test('driving a remote shack: its values, not this PC\'s radio; an older shack without the fields changes nothing', () => {
  const o = owner({ remote: true });
  o.dsp.fromRadio({ ifShift: 100 });
  assert.strictEqual(o.dsp.fields().ifShift, null);
  o.dsp.fromShack({ freq: 1, notch: true, notchHz: 700 });
  o.dsp.fromShack({ freq: 2 });
  assert.strictEqual(o.dsp.fields().notchHz, 700);
  o.dsp.fromShack({ notch: null, notchHz: null });
  assert.strictEqual(o.dsp.fields().notchHz, null);
});
test('every action reaches the radio as its own control; a radio without them is sent nothing', () => {
  const calls = [];
  const cat = { connected: true, hasRxDsp: () => true, setRxDsp: (k, v) => calls.push([k, v]) };
  const o = owner({ cat });
  for (const f of RxDsp.FIELDS) o.dsp.control({ action: f.action, value: 1 });
  assert.deepStrictEqual(calls.map((c) => c[0]), RxDsp.FIELDS.map((f) => f.key));
  o.cat = { connected: true }; // rigctld, flrig, a Flex
  o.dsp.control({ action: 'set-notch', value: true });
  assert.strictEqual(calls.length, RxDsp.FIELDS.length);
});
test('the same model through rigctld or flrig is not offered them', () => {
  const caps = () => ({ nb: true, contour: true, manualNotch: true, ifShift: true });
  assert.deepStrictEqual(owner({ cat: { hasRxDsp: () => false } }).dsp.capsFor(caps()), { nb: true });
  assert.deepStrictEqual(owner({ cat: { hasRxDsp: () => true } }).dsp.capsFor(caps()), caps());
});
test('each action is registered with its caps and open to a Guest Pass: they are receive only', () => {
  const cap = (k) => (k.startsWith('contour') ? 'contour' : k.startsWith('notch') ? 'manualNotch' : 'ifShift');
  for (const f of RxDsp.FIELDS) {
    assert.strictEqual(RIG_CONTROLS[f.action].caps, cap(f.key));
    assert.strictEqual(RIG_CONTROLS[f.action].group, 'rx');
    assert.ok(isGuestRigAction(f.action), f.action);
  }
});
// ── lib/rx-dsp.js createPanel, the sliders of both pages, on a small stand-in for the DOM ──
class El {
  constructor(tag, doc) { this.tag = tag; this.ownerDocument = doc; this.children = []; this.on = {}; this.hidden = false; this.cls = new Set(); this.attrs = {}; }
  get classList() { return { toggle: (c, v) => (v ? this.cls.add(c) : this.cls.delete(c)) }; }
  appendChild(e) { this.children.push(e); return e; }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(k, f) { this.on[k] = f; }
}
function panel() {
  const doc = { createElement: (t) => new El(t, doc) };
  const box = new El('div', doc), sent = [];
  const p = RxDsp.createPanel(box, (action, value) => sent.push([action, value]));
  const shown = () => (box.hidden ? [] : box.children.filter((r) => !r.hidden).map((r) => r.children.filter((c) => !c.hidden).map((c) => (c.children.length ? c.children[0].textContent + ' ' + c.children[2].textContent : c.textContent)).join(' | ')));
  return { p, box, sent, shown };
}
const FULL = { contour: true, contourHz: 800, contourLevel: 5, contourWidth: 10, notch: true, notchHz: 1200, notchWide: false, ifShift: -200 };
test('the sliders: none without a value; contour and notch only while on; the shift always', () => {
  const { p, shown } = panel();
  assert.deepStrictEqual(shown(), []);
  p.update({ freq: 1 });
  assert.deepStrictEqual(shown(), [], 'an older shack');
  p.update(FULL);
  assert.deepStrictEqual(shown(), ['Contour 800 Hz', 'Level +5 | Width 10', 'Notch 1200 Hz | Wide', 'Shift -200 Hz | Center']);
  p.update({ contour: false, notch: false });
  assert.deepStrictEqual(shown(), ['Shift -200 Hz | Center']);
  p.update(RxDsp.empty());
  assert.deepStrictEqual(shown(), []);
});
test('a drag: a few sends a second with the last value, and the slider is not pulled back; a radio change still empties it', () => {
  const { p, box, sent, shown } = panel();
  p.update(FULL);
  const input = box.children[0].children[0].children[1];
  for (let hz = 810; hz <= 1300; hz += 10) { input.value = String(hz); input.on.input(); advance(20); }
  advance(RxDsp.SEND_MS);
  assert.ok(sent.length <= 7, sent.length + ' sends');
  assert.deepStrictEqual(sent[sent.length - 1], ['set-contour-freq', 1300]);
  p.update({ contourHz: 900 });
  assert.strictEqual(shown()[0], 'Contour 1300 Hz');
  p.update(RxDsp.empty());
  assert.deepStrictEqual(shown(), []);
  advance(5000);
  assert.deepStrictEqual(shown(), []);
});
test('the radio took less than was asked: the slider shows that when the drag is over', () => {
  const { p, box, shown } = panel();
  p.update({ ifShift: 0 });
  const input = box.children[3].children[0].children[1];
  input.value = '1200'; input.on.input();
  p.update({ ifShift: 1000 });
  assert.strictEqual(shown()[0], 'Shift +1200 Hz | Center');
  advance(RxDsp.HOLD_MS);
  assert.strictEqual(shown()[0], 'Shift +1000 Hz | Center');
  input.value = '400'; input.on.input();
  p.update({ ifShift: 400 });
  input.value = '600'; input.on.input(); // moved on: the answer to 400 is old
  advance(5000);
  assert.strictEqual(shown()[0], 'Shift +600 Hz | Center');
});

test('RigController without such a codec: false, and no throw', () => {
  const r = makeRig('rigctld', 'IC-7300');
  assert.ok(r.rig instanceof RigController);
  assert.strictEqual(r.rig.hasRxDsp(), false);
  assert.strictEqual(r.rig.setRxDsp('notch', true), false);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
