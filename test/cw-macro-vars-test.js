#!/usr/bin/env node
'use strict';
// #1483: a CW macro sends the same text from the VFO window, from an ECHOCAT
// device and from the main window. Run: node test/cw-macro-vars-test.js
const assert = require('assert');
const path = require('path');
const vm = require('vm');
const { readSrc } = require('./_src');
const V = require('../lib/cw-macro-vars');
const CwBanks = require('../lib/cw-banks');
const GridMacros = require('../lib/grid-macros');
const read = (f) => readSrc(path.join(__dirname, '..', f)).replace(/\r\n/g, '\n');
const app = read('renderer/app.js'), vfo = read('renderer/vfo-popout.html'), main = read('main.js');
const cut = (s, from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); assert.ok(a >= 0 && b > a, 'found: ' + from); return s.slice(a, b); };

let passed = 0, failed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

const VARS = { call: 'K1ABC', myState: 'PA', park: 'US-1234', rst: '579', nr: 7, myGrid: 'FN20', opFirstname: 'Ann', state: 'CT' };
const ALL = '{call} {RST} {MYSTATE} {PARK} {NR} {MYGRID} {op_firstname} {state}';

// The VFO window's own function, cut from the page.
function runVfo(vars, o = {}) {
  const sent = [], notices = [], asked = [];
  let stops = 0;
  const box = { value: '' }, on = {};
  const el = (x) => Object.assign(x, { addEventListener: (ev, fn) => { on[ev] = fn; } });
  const ctx = vm.createContext({
    vfoCwInput: el(box), vfoCwSend: el({ click: () => on.click() }),
    CwBanks, GridMacros, cwTypedCall: o.typed || '', cwTunedCall: 'K1ABC', cwTunedOpName: o.name || '', showCwNotice: (t) => notices.push(t),
    window: { api: { sendCwText: (t) => sent.push(t), cwCancel: () => stops++, cwMacroVars: async (c) => { asked.push(c); return vars; } } },
  });
  vm.runInContext(cut(vfo, 'let cwMacroStops = 0;', 'function showCwNotice(') + cut(vfo, 'function cancelCw()', 'async function loadCwMacros')
    + cut(vfo, "vfoCwSend.addEventListener('click'", '// CW spot WPM is updated'), ctx);
  const type = async (t) => { box.value = t; on.keydown({ key: 'Enter', preventDefault() {} }); const during = box.value; await new Promise(setImmediate); return during; };
  return { ctx, box, type, sent, notices, asked, stops: () => stops };
}

test('the VFO window fills every variable the main window fills', async () => {
  const w = runVfo(VARS);
  await w.ctx.sendCwMacroText('5NN {MYSTATE} {MYSTATE}');
  await w.ctx.sendCwMacroText(ALL);
  assert.deepStrictEqual(w.sent, ['5NN PA PA', CwBanks.expandVars(ALL, VARS).text]);
  assert.strictEqual(w.sent[1], 'K1ABC 57N PA US-1234 7 FN20 Ann CT');
  assert.deepStrictEqual(w.asked, ['K1ABC', 'K1ABC'], 'asked for the call this window shows');
});
test('the VFO window: no grid, or no answer, keys nothing and says so', async () => {
  const a = runVfo({ ...VARS, myGrid: '' });
  await a.ctx.sendCwMacroText('QTH {MYGRID}');
  const b = runVfo(null);
  await b.ctx.sendCwMacroText('5NN {MYSTATE}');
  assert.deepStrictEqual([a.sent, b.sent], [[], []]);
  assert.ok(a.notices[0] === GridMacros.NO_GRID_TEXT && /^Not sent/.test(b.notices[0]));
});
test('the VFO window: Stop while the values are on their way keys nothing', async () => {
  const w = runVfo(VARS);
  const p = w.ctx.sendCwMacroText('5NN {MYSTATE}');
  w.ctx.cancelCw();
  await p;
  assert.deepStrictEqual([w.sent, w.stops()], [[], 1]);
});
test('the VFO window: typed text comes back when it was not sent, and is never sent twice', async () => {
  const no = runVfo(null);
  assert.strictEqual(await no.type('5NN {MYSTATE}'), '', 'the box is empty while it waits, so a second Enter sends nothing');
  assert.deepStrictEqual([no.sent, no.box.value], [[], '5NN {MYSTATE}']);
  const grid = runVfo({ ...VARS, myGrid: '' });
  await grid.type('QTH {MYGRID}');
  assert.deepStrictEqual([grid.sent, grid.box.value], [[], 'QTH {MYGRID}']);
  const yes = runVfo(VARS);
  await yes.type('5NN {MYSTATE}'); await yes.type('TU');
  assert.deepStrictEqual([yes.sent, yes.box.value], [['5NN PA', 'TU'], '']);
});
test('the VFO window: a name the main window does not have comes from the tuned spot, for that station only', async () => {
  const none = { ...VARS, opFirstname: '' };
  const said = async (vars, o) => { const w = runVfo(vars, o); await w.ctx.sendCwMacroText('TU {op_firstname}'); return w.sent[0]; };
  assert.deepStrictEqual([await said({ ...none }, { name: 'Bob' }), await said({ ...VARS }, { name: 'Bob' }), await said({ ...none }, { name: 'Bob', typed: 'W9XYZ' })],
    ['TU Bob', 'TU Ann', 'TU']);
});
test('the main window answers with the context its own buttons use, and counts nothing', () => {
  assert.ok(app.includes("function cwMacroVars(call) { return cwVarContext(appMode === 'activator' ? 'run' : 'sp', call); }"));
  assert.ok(app.includes('window.api.onCwMacroVarsAsk(cwMacroVars)'));
  assert.ok(cut(app, 'function expandDesktopCwMacros(', '\n}\n').includes('CwBanks.expandVars(text, cwMacroVars(call))'));
  const body = cut(app, 'function cwVarContext(', '\n}\n');
  assert.ok(/nr: activatorContacts\.length \+ 1,/.test(body), 'the number is read from the contact list, never kept');
});

test('the asker matches answers to questions and gives up on silence', async () => {
  const q = [];
  const a = V.createAsker({ send: (id, call) => { q.push([id, call]); return true; }, timeoutMs: 30 });
  const one = a.ask('K1A'), two = a.ask('K2B'), three = a.ask('K3C');
  a.answer(q[1][0], { call: 'K2B' });
  a.answer(q[0][0], { call: 'K1A' });
  a.answer(999, { call: 'X' });
  assert.deepStrictEqual([(await one).call, (await two).call, await three], ['K1A', 'K2B', null]);
  assert.strictEqual(await V.createAsker({ send: () => false }).ask('K1A'), null, 'no window');
});

test('device text: the station variables are filled, other text goes at once', async () => {
  const keyed = [], asked = [];
  const d = V.createDeviceSender({ ask: async (c) => { asked.push(c); return VARS; } });
  d.send('CQ POTA DE {MYCALL}', '', (t) => keyed.push(t));
  assert.deepStrictEqual(keyed, ['CQ POTA DE {MYCALL}'], 'with no wait at all');
  await d.send('5NN {MYSTATE} {PARK} NR {NR} DE {MYCALL}', 'K1ABC', (t) => keyed.push(t));
  assert.strictEqual(keyed[1], '5NN PA US-1234 NR 7 DE {MYCALL}');
  assert.deepStrictEqual(asked, ['K1ABC']);
});
test('device text: order is kept, Stop drops what waits, no answer keys nothing', async () => {
  const keyed = [], logs = [];
  let vars = VARS;
  const d = V.createDeviceSender({ ask: () => new Promise((r) => setTimeout(() => r(vars), 5)), log: (l) => logs.push(l) });
  const key = (t) => keyed.push(t);
  await Promise.all([d.send('A {MYSTATE}', '', key), d.send('B', '', key), d.send('C {NR}', '', key)]);
  assert.deepStrictEqual(keyed, ['A PA', 'B', 'C 7']);
  const p = d.send('D {MYSTATE}', '', key);
  d.stop();
  await p;
  await d.send('E', '', key);
  assert.deepStrictEqual(keyed.slice(3), ['E']);
  vars = null;
  await d.send('F {MYSTATE}', '', key);
  assert.strictEqual(keyed.length, 4);
  assert.ok(/did not answer/.test(logs.join()));
});
test('main.js: every stop drops a device text that still waits, and the device hears why one was not sent', async () => {
  const start = require('../main/cw-macro-vars');
  const keyed = [], told = [];
  let answer = null, ask = null;
  const cw = start({
    CwMacroVars: V, CwRemoteExpand: require('../lib/cw-remote-expand'), JtcatParser: { baseCall: (c) => c }, qrz: null,
    typedCalls: { current: () => 'K1ABC' }, sendCatLog: () => {}, sendCwTextToRadio: (t) => keyed.push(t), getTunedSpot: () => null,
  });
  const main1 = { send: (_ch, id) => { ask = id; } };
  cw.share({ win: { isDestroyed: () => false, webContents: main1 } });
  cw.register({ on: (_ch, fn) => { answer = (vars) => fn({ sender: main1 }, ask, vars); }, handle() {} });
  const tick = () => new Promise(setImmediate);
  // main.js's own stop paths, run for real around that sender.
  const handlers = {};
  const noop = () => {};
  const ctx = {
    cwMacroVars: cw, console, clearTimeout, setTimeout, _lastCwSendText: '', _lastCwSendAt: 0, abortCwPersistentText: noop, stopCwSidetoneCopy: noop,
    winKeyer: null, keyer: null, smartSdr: null, _cwPythonProc: null, cat: null, isRemoteMode: () => false, dropCwKeyLine: noop, _cwTxLockoutTimer: null, _cwTxLockoutUntilMs: 0,
    remoteServer: { on: (ev, fn) => { handlers[ev] = fn; } }, ipcMain: { on: (ev, fn) => { handlers[ev] = fn; } },
  };
  const whole = cut(main, 'function cancelAllCwSends() {', '\n}\n') + '\n}\n';
  const missing = new Proxy(ctx, { has: () => true, get: (t, k) => (k in t ? t[k] : (k === Symbol.unscopables ? undefined : null)) });
  const run = (src) => new Function('scope', 'with (scope) { ' + src + ' }')(missing);
  run(whole
    + cut(main, "remoteServer.on('cw-cancel-text'", '\n  });') + '\n});'
    + cut(main, "remoteServer.on('estop'", '\n  });') + '\n});'
    + cut(main, "ipcMain.on('cw-cancel'", '\n  });') + '\n});');
  const tell = (m) => told.push(m);
  for (const stop of ['cw-cancel-text', 'estop', 'cw-cancel']) {
    const p = cw.sendDeviceCwText('5NN {MYSTATE}', false, tell);
    await tick();
    handlers[stop]();
    answer(VARS);
    await p;
    assert.deepStrictEqual([keyed, told], [[], []], stop);
  }
  assert.ok(/step\('CW', \(\) => \{\n\s+cancelAllCwSends\(\);/.test(main), 'a Guest Pass ending');
  let p = cw.sendDeviceCwText('5NN {MYSTATE}', false, tell);
  await tick(); answer(VARS); await p;
  assert.deepStrictEqual([keyed, told], [['5NN PA'], []]);
  p = cw.sendDeviceCwText('5NN {MYSTATE}', false, tell);
  await tick(); answer(null); await p;
  assert.deepStrictEqual(told, [{ type: 'tune-blocked', reason: V.NO_ANSWER_TEXT }]);
  p = cw.sendDeviceCwText('QTH {MYGRID}', false, tell);
  await tick(); answer({ ...VARS, myGrid: '' }); await p;
  assert.deepStrictEqual([keyed.length, told[1].reason], [1, V.NO_GRID_TEXT]);
  assert.ok(main.includes('cwMacroVars.sendDeviceCwText(text, live, tell);'));
  assert.ok(/this\.emit\('cw-text', \{[^\n]*tell: \(m\) => this\._sendTo\(ws, m\)/.test(read('lib/remote-server.js')), 'to the device that sent it');
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ok  ' + name); }
    catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
  }
  console.log(`\nCW macro variables: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
