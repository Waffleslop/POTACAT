'use strict';
// JTCAT QSO board: My Activity as a kanban board, one card per station.
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const B = require('../lib/jtcat-qso-board');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}
const ME = 'K3SBP';
const T0 = 1_800_000_000_000;
const rx = (b, text, t, extra) => B.noteDecode(b, { text, db: -9.6, ...extra }, ME, T0 + t * 1000);
const tx = (b, text, t) => B.noteTx(b, text, ME, T0 + t * 1000);
const col = (b, call, t) => B.columnOf(b, b.cards[call], T0 + t * 1000);

test('answering a CQ: every step, the reports and the attempts', () => {
  const b = B.create();
  B.noteState(b, { call: 'W1ABC', grid: 'FN42', phase: 'reply', sentReport: '-10' }, T0);
  assert.strictEqual(col(b, 'W1ABC', 0), 'calling');
  assert.strictEqual(b.cards.W1ABC.sent, '', 'a report the engine only plans to send is not shown as sent');
  tx(b, 'W1ABC K3SBP FN20', 0); tx(b, 'W1ABC K3SBP FN20', 30);
  assert.strictEqual(b.cards.W1ABC.tries, 2);
  rx(b, 'K3SBP W1ABC -05', 45);
  assert.strictEqual(col(b, 'W1ABC', 45), 'report');
  assert.strictEqual(b.cards.W1ABC.rcvd, '-05');
  tx(b, 'W1ABC K3SBP R-10', 60);
  assert.strictEqual(col(b, 'W1ABC', 60), 'both');
  assert.strictEqual(b.cards.W1ABC.sent, '-10');
  assert.strictEqual(b.cards.W1ABC.tries, 1, 'a new step starts the tries again');
  assert.strictEqual(b.cards.W1ABC.txCount, 3);
  rx(b, 'K3SBP W1ABC RR73', 75);
  assert.strictEqual(col(b, 'W1ABC', 75), 'complete');
  assert.ok(/Not logged/.test(B.boardHtml(b, T0 + 75000)));
  B.noteLogged(b, { callsign: 'W1ABC' }, T0 + 76000);
  assert.ok(/Logged \d\d:\d\dZ/.test(B.boardHtml(b, T0 + 76000)));
});

test('answering our CQ: report out, R-report in, RR73 out', () => {
  const b = B.create();
  assert.strictEqual(tx(b, 'CQ POTA K3SBP FN20', 0), null);
  rx(b, 'K3SBP W1ABC FN42', 15);
  assert.strictEqual(b.cards.W1ABC.grid, 'FN42');
  tx(b, 'W1ABC K3SBP +02', 30);
  assert.strictEqual(col(b, 'W1ABC', 30), 'report');
  rx(b, 'K3SBP W1ABC R-07', 45);
  assert.strictEqual(col(b, 'W1ABC', 45), 'both');
  tx(b, 'W1ABC K3SBP RR73', 60);
  assert.strictEqual(col(b, 'W1ABC', 60), 'complete');
});

test('messages between other stations, and our own signal decoded back, make no card', () => {
  const b = B.create();
  for (const t of ['CQ W1ABC FN42', 'W2XYZ W1ABC -08', 'W1ABC K3SBP -11', 'TNX 73', 'K3SBP <...> -08', '']) assert.strictEqual(rx(b, t, 0), null, t);
  assert.strictEqual(B.parseHeard('W1ABC W2XYZ -08', ''), null, 'no call of our own set');
  assert.deepStrictEqual(b.cards, {});
});

test('hashed, portable, compound, Field Day and contest messages', () => {
  assert.deepStrictEqual(B.parseHeard('<K3SBP/P> PJ4/K1ABC R-08', ME), { call: 'PJ4/K1ABC', kind: 'roger', value: '-08' });
  assert.deepStrictEqual(B.parseHeard('K3SBP RR73; AI5MM <AF0E> -14', ME), { call: 'AF0E', kind: 'bye', value: 'RR73' });
  assert.deepStrictEqual(B.parseHeard('AI5MM RR73; K3SBP <AF0E> -14', ME), { call: 'AF0E', kind: 'report', value: '-14' });
  assert.deepStrictEqual(B.parseHeard('K3SBP W1ABC R 2A EMA', ME), { call: 'W1ABC', kind: 'roger', value: '2A EMA' });
  assert.deepStrictEqual(B.parseSent('W1ABC K3SBP 1D EPA', ME), { call: 'W1ABC', kind: 'report', value: '1D EPA' });
  assert.deepStrictEqual(B.payloadOf(['R', 'FN42']), { kind: 'roger', value: 'FN42' });
  assert.strictEqual(B.payloadOf(['RR73']).kind, 'bye', 'RR73 is not a grid');
});

test('stopped: silence, giving up, or another QSO; a new message puts it back', () => {
  const b = B.create();
  rx(b, 'K3SBP W1ABC FN42', 0);
  assert.strictEqual(col(b, 'W1ABC', 179), 'calling');
  assert.strictEqual(col(b, 'W1ABC', 180), 'stopped');
  B.noteState(b, { call: 'W1ABC', phase: 'cq-report' }, T0 + 190000);
  assert.strictEqual(col(b, 'W1ABC', 190), 'calling', 'the station being worked is never timed out');
  tx(b, 'W1ABC K3SBP -10', 190);
  B.noteState(b, { phase: 'error', error: 'No answer from W1ABC' }, T0 + 200000);
  assert.strictEqual(col(b, 'W1ABC', 200), 'stopped');
  assert.ok(/No answer from W1ABC/.test(B.boardHtml(b, T0 + 200000)));
  rx(b, 'K3SBP W1ABC R-07', 210);
  assert.strictEqual(col(b, 'W1ABC', 210), 'both');
  B.noteState(b, { call: 'W1ABC', phase: 'cq-report' }, T0 + 211000);
  B.noteState(b, { call: 'N0XYZ', phase: 'reply' }, T0 + 212000);
  assert.strictEqual(col(b, 'W1ABC', 212), 'stopped');
});

test('a repeat after Complete stays; a later call starts a new QSO and says it was logged', () => {
  const b = B.create();
  tx(b, 'W1ABC K3SBP RR73', 0);
  B.noteLogged(b, { callsign: 'W1ABC', rstSent: '-10', rstRcvd: '-05' }, T0);
  assert.strictEqual(b.cards.W1ABC.rcvd, '-05', 'reports from the log when the messages were not seen');
  rx(b, 'K3SBP W1ABC R-05', 15);
  assert.strictEqual(col(b, 'W1ABC', 15), 'complete');
  rx(b, 'K3SBP W1ABC FN42', 300);
  assert.strictEqual(col(b, 'W1ABC', 300), 'calling');
  assert.strictEqual(b.cards.W1ABC.sent, '');
  assert.ok(/Also logged/.test(B.boardHtml(b, T0 + 300000)));
});

test('the station being worked comes first; the number of cards is bounded; text is escaped', () => {
  const b = B.create();
  rx(b, 'K3SBP W1ABC FN42', 0); rx(b, 'K3SBP W2ABC FN42', 5);
  B.noteState(b, { call: 'W1ABC', phase: 'cq-report' }, T0 + 6000);
  assert.deepStrictEqual(B.columns(b, T0 + 6000)[0].cards.map((c) => c.call), ['W1ABC', 'W2ABC']);
  for (let i = 0; i < 300; i++) rx(b, `K3SBP W${i % 10}${String.fromCharCode(65 + (i % 26), 65 + Math.floor(i / 26))} FN42`, 10 + i);
  assert.ok(Object.keys(b.cards).length <= B.MAX_CARDS + 1 && b.cards.W1ABC, 'the station being worked is never dropped');
  B.noteState(b, { phase: 'error', error: '<img src=x>' }, T0 + 400000);
  assert.ok(!/<img/.test(B.boardHtml(b, T0 + 400000)));
});

test('the window: loaded in order, one place clears list and board, opt-in', () => {
  const html = readSrc(path.join(__dirname, '..', 'renderer', 'jtcat-popout.html'));
  const js = readSrc(path.join(__dirname, '..', 'renderer', 'jtcat-popout.js'));
  const at = ['jtcat-parser.js', '../lib/jtcat-qso-board.js', 'jtcat-qso-board-view.js', 'jtcat-popout.js'].map((s) => html.indexOf(`<script src="${s}">`));
  assert.ok(at[0] > 0 && at.every((n, i) => !i || n > at[i - 1]), 'script order');
  assert.ok(/<option value="list" selected>/.test(html) && /id="jp-qso-board"[^>]*hidden/.test(html), 'the list is the default');
  assert.strictEqual((js.match(/myActivity\.innerHTML = /g) || []).length, 1, 'My Activity is emptied only by clearMyActivity');
  assert.ok(/function clearMyActivity\(\) \{[^}]*qsoBoard\.clear\(\);/.test(js));
});

console.log(`\nJTCAT QSO board: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
