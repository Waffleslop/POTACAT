'use strict';
// The JTCAT "QSO logged" card shows today's count (Casey 2026-12-10, design A):
// the same number as the main window's TODAY pill (#1239, lib/qsos-today.js),
// this QSO included, as a band between the QSO details and the buttons.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const Q = require('../lib/qsos-today');

const root = path.join(__dirname, '..');
const readSrc = (p) => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');
const main = readSrc('main.js');
function fnBody(name) {
  const i = main.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name);
  return main.slice(i, main.indexOf('\n}\n', i));
}

const NOW = Date.UTC(2026, 11, 10, 14, 30, 0);
const TODAY = '20261210';

test('the notice carries todayCount, counted by lib/qsos-today.js from the worked list', () => {
  const worked = new Map([
    ['K1ABC', [{ date: TODAY }, { date: '20261209' }]],
    ['VK2ABC', [{ date: TODAY }, { date: TODAY }]], // a dupe counts, as on the pill
  ]);
  const logged = { callsign: 'VK2ABC', band: '20m', mode: 'FT8', parksText: '', parksNote: '' };
  const out = Q.withTodayCount(logged, worked, NOW);
  assert.strictEqual(out.todayCount, 3);
  assert.strictEqual(out.todayCount, Q.countWorked(worked, Q.utcDateKey(NOW)), 'the TODAY pill\'s own count');
  assert.strictEqual(out.callsign, 'VK2ABC');
  assert.ok(!('todayCount' in logged), 'the notice passed in is not changed');
  // The day is UTC: one second before 0000z is still the 9th.
  assert.strictEqual(Q.withTodayCount({}, worked, Date.UTC(2026, 11, 9, 23, 59, 59)).todayCount, 1);
  assert.strictEqual(Q.withTodayCount({}, new Map(), NOW).todayCount, 0);
});

test('main puts it on the one notice the JTCAT window and every client get', () => {
  const write = fnBody('jtcatWriteLog');
  assert.ok(/const logged = QsosToday\.withTodayCount\(\{[\s\S]*?\}, workedQsos, Date\.now\(\)\);/.test(write));
  assert.ok(/jtcatPopoutWin\.webContents\.send\('jtcat-qso-logged', logged\)/.test(write));
  assert.ok(/remoteServer\.broadcastJtcatQsoLogged\(logged\)/.test(write));
  assert.ok(main.includes("const QsosToday = require('./lib/qsos-today');"));
  // A remote JTCAT window is handed the shack's notice whole.
  const B = require('../lib/remote-bridge');
  const d = { callsign: 'K1ABC', band: '20m', mode: 'FT8', todayCount: 17 };
  assert.deepStrictEqual(B.IN['jtcat-qso-logged']({ type: 'jtcat-qso-logged', ...d }), [['jtcat-qso-logged', d]]);
});

test('the count includes the QSO just logged', () => {
  // The worked list gains this record inside saveQsoRecord, which logContact
  // awaits; the count is taken after logContact returns.
  const write = fnBody('jtcatWriteLog');
  const logIdx = write.indexOf('await logContact(qsoData');
  const countIdx = write.indexOf('QsosToday.withTodayCount(');
  assert.ok(logIdx > 0 && countIdx > logIdx, 'counted after the write');
  assert.ok(!/replyOnWrite/.test(write.slice(logIdx, countIdx)), 'the whole save is awaited, not only the disk write');
  const save = fnBody('saveQsoRecord');
  assert.ok(/workedQsos\.get\(call\)\.push\(entry\);/.test(save), 'saveQsoRecord adds the record to the worked list');
  // In numbers: 4 on the list, the QSO joins it, the card says 5.
  const worked = new Map([['K1ABC', [{ date: TODAY }, { date: TODAY }, { date: TODAY }, { date: TODAY }]]]);
  if (!worked.has('VK2ABC')) worked.set('VK2ABC', []);
  worked.get('VK2ABC').push({ date: TODAY });
  assert.strictEqual(Q.withTodayCount({ callsign: 'VK2ABC' }, worked, NOW).todayCount, 5);
});

test('one QSO today, many QSOs today', () => {
  assert.strictEqual(Q.cardLabel(1), 'QSO today');
  assert.strictEqual(Q.cardLabel(0), 'QSOs today');
  assert.strictEqual(Q.cardLabel(2), 'QSOs today');
  assert.strictEqual(Q.cardLabel(142), 'QSOs today');
  assert.strictEqual(Q.cardText(1), '1 QSO today');
  assert.strictEqual(Q.cardText(17), '17 QSOs today');
  assert.strictEqual(Q.cardText(1500), '999+ QSOs today', 'the number as the pill shows it');
});

test('no count from an older shack: no band', () => {
  assert.strictEqual(Q.cardCount({ callsign: 'K1ABC' }), null);
  assert.strictEqual(Q.cardCount(null), null);
  assert.strictEqual(Q.cardCount({ todayCount: '5' }), null);
  assert.strictEqual(Q.cardCount({ todayCount: -1 }), null);
  assert.strictEqual(Q.cardCount({ todayCount: NaN }), null);
  assert.strictEqual(Q.cardCount({ todayCount: 0 }), 0);
  assert.strictEqual(Q.cardCount({ todayCount: 17 }), 17);
  const html = readSrc('renderer/jtcat-popout.html');
  assert.ok(/<div id="jp-qso-card-count" class="jp-qso-card-count" role="group" hidden>/.test(html), 'the band starts hidden');
  assert.ok(html.includes('.jp-qso-card-count[hidden] { display: none; }'));
  assert.ok(html.indexOf('<script src="../lib/qsos-today.js"></script>') < html.indexOf('<script src="jtcat-popout.js"></script>'));
  const js = readSrc('renderer/jtcat-popout.js');
  const i = js.indexOf('window.api.onJtcatQsoLogged(function(data) {');
  const h = js.slice(i, js.indexOf('\n  });', i));
  assert.ok(/var countN = window\.QsosToday \? QsosToday\.cardCount\(data\) : null;/.test(h));
  assert.ok(/countBand\.hidden = countN === null;/.test(h), 'hidden for every notice without a count, shown again for one with');
  assert.ok(/QsosToday\.countText\(countN\)/.test(h) && /QsosToday\.cardLabel\(countN\)/.test(h));
  assert.ok(!/innerHTML/.test(h));
});

test('design A: a band between the details and the buttons, in theme colours only', () => {
  const html = readSrc('renderer/jtcat-popout.html');
  const card = html.slice(html.indexOf('<div id="jp-qso-card"'), html.indexOf('<div class="jp-qso-card-bar">'));
  assert.ok(card.indexOf('id="jp-qso-card-sub"') < card.indexOf('id="jp-qso-card-count"'));
  assert.ok(card.indexOf('id="jp-qso-card-count"') < card.indexOf('class="jp-qso-card-btns"'));
  assert.ok(card.includes('<span class="jp-qso-card-count-u">UTC</span>'));
  const rule = (sel) => { const m = html.match(new RegExp('\\n\\s*' + sel.replace(/[.[\]-]/g, '\\$&') + ' \\{([^}]*)\\}')); assert.ok(m, sel); return m[1]; };
  const band = rule('.jp-qso-card-count');
  assert.ok(/background: var\(--ok-subtle\)/.test(band) && /border-top: 1px solid var\(--border-primary\)/.test(band));
  assert.ok(/margin: 10px -20px 0/.test(band), 'the full card width (the card has 20px side padding)');
  const n = rule('.jp-qso-card-count-n');
  assert.ok(/font-size: 30px/.test(n) && /font-weight: 700/.test(n) && /color: var\(--accent-green\)/.test(n) && /tabular-nums/.test(n));
  const l = rule('.jp-qso-card-count-l');
  assert.ok(/font-size: 15px/.test(l) && /font-weight: 600/.test(l) && /color: var\(--text-primary\)/.test(l));
  const u = rule('.jp-qso-card-count-u');
  assert.ok(/font-size: 12px/.test(u) && /color: var\(--text-secondary\)/.test(u));
  for (const r of [band, n, l, u]) assert.ok(!/#[0-9a-f]{3,6}\b|rgba?\(/i.test(r), 'no colour of its own');
});

test('the wire contract names todayCount', () => {
  const reg = readSrc('lib/echocat-protocol.js');
  assert.ok(/'jtcat-qso-logged': \{[^\n]*todayCount: f\.optInteger \} \},/.test(reg));
  const doc = readSrc('docs/echocat-protocol.md');
  const row = doc.split('\n').find((l) => l.startsWith('| `jtcat-qso-logged` |'));
  assert.ok(row && row.includes('parksNote, todayCount }') && row.includes('`todayCount` (integer, added 2026-12-10)'));
});
