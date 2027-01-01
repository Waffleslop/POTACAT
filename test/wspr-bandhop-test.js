#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';
// WSPR band-hop schedule regression. Run: node test/wspr-bandhop-test.js

const assert = require('assert');
const B = require('../lib/wspr/bandhop');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`  ok  ${name}`); }
  catch (e) { fail++; console.log(`FAIL  ${name}\n      ${e.message}`); }
}

const BANDS = ['40m', '20m', '15m'];

check('round-robins one band per slot', () => {
  assert.strictEqual(B.bandForSlot(0, BANDS), '40m');
  assert.strictEqual(B.bandForSlot(1, BANDS), '20m');
  assert.strictEqual(B.bandForSlot(2, BANDS), '15m');
  assert.strictEqual(B.bandForSlot(3, BANDS), '40m'); // wraps
  assert.strictEqual(B.bandForSlot(7, BANDS), '20m');
});

check('dwell holds each band for N cycles', () => {
  assert.strictEqual(B.bandForSlot(0, BANDS, 2), '40m');
  assert.strictEqual(B.bandForSlot(1, BANDS, 2), '40m'); // dwell 2
  assert.strictEqual(B.bandForSlot(2, BANDS, 2), '20m');
  assert.strictEqual(B.bandForSlot(3, BANDS, 2), '20m');
  assert.strictEqual(B.bandForSlot(4, BANDS, 2), '15m');
});

check('nextBand returns the following slot band', () => {
  assert.strictEqual(B.nextBand(0, BANDS), '20m');
  assert.strictEqual(B.nextBand(2, BANDS), '40m'); // wraps
});

check('bandChangesNext is true on hop, false within dwell', () => {
  assert.strictEqual(B.bandChangesNext(0, BANDS, 1), true);   // 40m -> 20m
  assert.strictEqual(B.bandChangesNext(0, BANDS, 2), false);  // 40m -> 40m (dwell)
  assert.strictEqual(B.bandChangesNext(1, BANDS, 2), true);   // 40m -> 20m
});

check('single band never changes', () => {
  assert.strictEqual(B.bandForSlot(5, ['20m']), '20m');
  assert.strictEqual(B.bandChangesNext(5, ['20m'], 1), false);
});

check('empty / null bands -> null', () => {
  assert.strictEqual(B.bandForSlot(3, []), null);
  assert.strictEqual(B.bandForSlot(3, null), null);
  assert.strictEqual(B.nextBand(3, []), null);
});

check('deterministic across "restart" (same slot -> same band)', () => {
  for (let s = 0; s < 50; s++) assert.strictEqual(B.bandForSlot(s, BANDS), B.bandForSlot(s, BANDS));
});

check('negative slot indices are safe', () => {
  assert.strictEqual(typeof B.bandForSlot(-1, BANDS), 'string');
  assert.ok(BANDS.includes(B.bandForSlot(-7, BANDS)));
});

// ---- #766: never hop while our own beacon transmits ---------------------
// The decode that drives the hop finishes about 15 s into the next slot. When
// that slot is ours to transmit, a hop retuned the radio mid-frame.
// runHop mirrors main.js maybeHopBand: tuneRadio only on a 'hop' decision.
function runHop(state, { slot, engine, scheduler, nowMs, currentBand, bands = ['40m', '20m'], dwell = 1 }) {
  const d = B.decideHop({
    slot, bands, dwell,
    txActive: !!(engine && engine._txActive),
    txSlot: !!(scheduler && scheduler.isTxSlot(nowMs)),
    pending: state.pending,
    currentBand,
  });
  state.pending = d.pending;
  if (d.action === 'hop') state.tuned.push(d.band);
  if (d.action === 'hold') state.held.push(d.reason);
  return d;
}
const fakeSched = (tx) => ({ isTxSlot: () => tx });
const newState = () => ({ pending: false, tuned: [], held: [] });

check('#766 engine transmitting: no tuneRadio call, hop held', () => {
  const st = newState();
  const d = runHop(st, { slot: 0, engine: { _txActive: true }, scheduler: fakeSched(false), currentBand: '40m' });
  assert.strictEqual(d.action, 'hold');
  assert.deepStrictEqual(st.tuned, []);
  assert.strictEqual(st.pending, true);
  assert.strictEqual(st.held[0], 'transmitting this slot');
});

check('#766 not transmitting, listen slot: hops as before', () => {
  const st = newState();
  const d = runHop(st, { slot: 0, engine: { _txActive: false }, scheduler: fakeSched(false), currentBand: '40m' });
  assert.strictEqual(d.action, 'hop');
  assert.deepStrictEqual(st.tuned, ['20m']);
  assert.strictEqual(st.pending, false);
});

check('#766 our TX slot decided but not keyed yet: held', () => {
  const st = newState();
  const d = runHop(st, { slot: 0, engine: { _txActive: false }, scheduler: fakeSched(true), currentBand: '40m' });
  assert.strictEqual(d.action, 'hold');
  assert.deepStrictEqual(st.tuned, []);
});

check('#766 held hop happens at the next eligible decode', () => {
  const st = newState();
  runHop(st, { slot: 0, engine: { _txActive: true }, scheduler: fakeSched(true), currentBand: '40m' });
  // Next decode, slot 1: still a TX slot (TX % over 50), so still held.
  runHop(st, { slot: 1, engine: { _txActive: true }, scheduler: fakeSched(true), currentBand: '40m' });
  assert.deepStrictEqual(st.tuned, []);
  // Slot 2 is a listen slot: the schedule wants 20m for slot 3; hop now.
  const d = runHop(st, { slot: 2, engine: { _txActive: false }, scheduler: fakeSched(false), currentBand: '40m' });
  assert.strictEqual(d.action, 'hop');
  assert.deepStrictEqual(st.tuned, ['20m']);
  assert.strictEqual(st.pending, false);
});

check('#766 held hop with dwell > 1 catches up where the schedule would stay', () => {
  // dwell 2 over 40m/20m: slots 0,1 = 40m, 2,3 = 20m. The hop due at slot 1 (to 20m)
  // is held; at slot 2 bandChangesNext is false, but the radio is still on 40m.
  const st = newState();
  runHop(st, { slot: 1, dwell: 2, engine: { _txActive: true }, scheduler: fakeSched(true), currentBand: '40m' });
  assert.deepStrictEqual(st.tuned, []);
  const d = runHop(st, { slot: 2, dwell: 2, engine: { _txActive: false }, scheduler: fakeSched(false), currentBand: '40m' });
  assert.strictEqual(d.action, 'hop');
  assert.deepStrictEqual(st.tuned, ['20m']);
});

check('#766 held hop drops when the radio is already on the band the schedule wants', () => {
  const st = newState();
  st.pending = true;
  const d = runHop(st, { slot: 2, dwell: 2, engine: { _txActive: false }, scheduler: fakeSched(false), currentBand: '20m' });
  assert.strictEqual(d.action, 'stay');
  assert.deepStrictEqual(st.tuned, []);
  assert.strictEqual(st.pending, false);
});

check('#766 dwell with nothing pending still stays put', () => {
  const st = newState();
  const d = runHop(st, { slot: 0, dwell: 2, engine: { _txActive: false }, scheduler: fakeSched(false), currentBand: '40m' });
  assert.strictEqual(d.action, 'stay');
  assert.deepStrictEqual(st.tuned, []);
});

// #1360: the hop moved the radio but not the dial the pre-TX guard compares it
// with, so every beacon after a hop was refused ("the radio is on 10.139 MHz but
// JTCAT is set to 21.095 MHz"). Runs main.js's own maybeHopBand on fakes.
function runMainHop({ anchorHz, radioHz, tuneMoves = true, scheduler = null, slotMs }) {
  const vm = require('vm');
  const path = require('path');
  const { readSrc } = require('./_src');
  const main = readSrc(path.join(__dirname, '..', 'main.js'));
  const at = main.indexOf('function maybeHopBand() {');
  assert.ok(at > 0, 'maybeHopBand in main.js');
  const src = main.slice(at, main.indexOf('\n}\n', at) + 3);
  const bands = require('../lib/wspr/bands');
  const ctx = {
    _wsprHopPending: false, _jtcatExpectedDialHz: anchorHz, _currentFreqHz: radioHz,
    jtcatWsprHopEnabled: true, jtcatWsprHopBands: ['15m', '30m'], jtcatWsprHopDwell: 1,
    jtcatWsprScheduler: scheduler,
    ft8Engine: { _mode: 'WSPR', _wsprDialMHz: radioHz / 1e6, _txActive: false, setWsprDial(m) { this._wsprDialMHz = m; } },
    IdleWsprBand: { hopBandsForRig: (b) => b }, activeRigBands: () => null,
    wsprBandhop: B, wsprBands: bands, StationClock: { now: () => slotMs },
    Date: { now: () => slotMs },
    tuneRadio: (khz) => { if (tuneMoves) ctx._currentFreqHz = Math.round(khz * 1000); },
    sendCatLog() {}, pushActivityState() {}, settings: {}, jtcatPopoutWin: null, win: null,
  };
  vm.runInNewContext(src + '\nmaybeHopBand();', ctx);
  return ctx;
}
// The guard's own test (main.js tx-start): apart by more than 2.5 kHz = refused.
const guardRefuses = (c) => c._jtcatExpectedDialHz > 0 && Math.abs(c._currentFreqHz - c._jtcatExpectedDialHz) > 2500;

check('#1360 after a hop the beacon is not refused: the guard follows the hop', () => {
  const c = runMainHop({ anchorHz: 21094600, radioHz: 21094600, slotMs: 0 });
  assert.strictEqual(c._currentFreqHz, 10138700, 'the radio hopped 15m to 30m');
  assert.strictEqual(c._jtcatExpectedDialHz, 10138700);
  assert.strictEqual(guardRefuses(c), false);
});

check('#1360 the guard still refuses when the radio did not follow the hop', () => {
  const c = runMainHop({ anchorHz: 21094600, radioHz: 21094600, tuneMoves: false, slotMs: 0 });
  assert.strictEqual(guardRefuses(c), true);
});

check('#1360 a held hop leaves the guard where it was', () => {
  const c = runMainHop({ anchorHz: 21094600, radioHz: 21094600, scheduler: fakeSched(true), slotMs: 0 });
  assert.strictEqual(c._currentFreqHz, 21094600);
  assert.strictEqual(c._jtcatExpectedDialHz, 21094600);
});

// ── #1566: remote surfaces follow the hop ───────────────────────────────────
// The shack told only its own windows the new band. A laptop's JTCAT window and
// ECHOCAT Web kept the last band picked there, beside the frequency the shack
// had hopped to ("10 MHz on 80 m"). The band rides the activity-state the shack
// already sends and replays at connect (detail.band). Runs main.js's own hop and
// push on fakes, a real RemoteServer, the real bridge row and the JTCAT
// window's own handler.
{
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { readSrc } = require('./_src');
const { RemoteServer } = require('../lib/remote-server');
const Bridge = require('../lib/remote-bridge');
const bands = require('../lib/wspr/bands');

const read = (p) => readSrc(path.join(__dirname, '..', p));
const MAIN = read('main.js');
const POP = read('renderer/jtcat-popout.js');
const WEB = read('renderer/remote.js');

function fnSrc(src, head) {
  const at = src.indexOf(head);
  assert.ok(at >= 0, 'missing ' + head);
  return src.slice(at, src.indexOf('\n}\n', at) + 3);
}
/** The block that starts at `head`: from the brace its first line ends with, to the matching one. */
function block(src, head) {
  const at = src.indexOf(head);
  assert.ok(at >= 0, 'missing ' + head);
  let d = 0, i = src.lastIndexOf('{', src.indexOf('\n', at));
  for (; i < src.length; i++) { if (src[i] === '{') d++; else if (src[i] === '}' && --d === 0) break; }
  return src.slice(at, i + 1);
}
function fakeWs(guest) {
  const sent = [];
  return { _authenticated: true, _passSession: guest ? { passCode: 'X' } : null, readyState: 1, send: (w) => { try { sent.push(JSON.parse(w)); } catch { /* binary */ } }, _sent: sent };
}
const activities = (ws) => ws._sent.filter((m) => m.type === 'activity-state');

/** A shack in WSPR on 80 m, hopping over 80 m and 30 m, `ws` connected. */
function shack({ ws = null, hopping = true } = {}) {
  const rs = new RemoteServer();
  if (ws) rs._client = ws;
  const eng = { _mode: 'WSPR', _wsprDialMHz: 3.5686, _txActive: false, setWsprDial(m) { this._wsprDialMHz = m; } };
  const on = {};
  const ctx = {
    slotMs: 0, tuned: [], local: [],
    remoteServer: rs, ft8Engine: eng, jtcatManager: { running: true, engine: eng },
    _wsprHopPending: false, _jtcatExpectedDialHz: 3568600,
    jtcatWsprHopEnabled: hopping, jtcatWsprHopBands: ['80m', '30m'], jtcatWsprHopDwell: 1, jtcatWsprScheduler: null,
    IdleWsprBand: { hopBandsForRig: (b) => b }, activeRigBands: () => null,
    wsprBandhop: require('../lib/wspr/bandhop'), wsprBands: bands,
    sstvEngine: null, _sstvDecode: null, _wsprSession: null, js8Threads: { totalUnread: 0 }, freedvEngine: null,
    autoSstvActive: false, autoIdleJtcatActive: false, autoSstvCurrentFreq: null, autoRxKind: () => null,
    _isEffectivelyTransmitting: () => false,
    _activityTimer: null, _activityLastJson: '', _activitySince: 0, _activityLastName: '',
    setTimeout: (f) => { ctx.later = f; return 1; },
    tuneRadio: (khz) => { ctx.tuned.push(khz); }, sendCatLog() {}, saveSettings() {}, jtcatWebSdrFollowDial() {},
    settings: { wsprDial: 14.0956 }, // stale on purpose: a band a phone or laptop picks never wrote it
    jtcatPopoutWin: null, win: null,
  };
  ctx.Date = { now: () => ctx.slotMs };
  ctx.StationClock = ctx.Date;
  ctx.ipcMain = { on: (ch, f) => { on[ch] = f; } };
  vm.createContext(ctx);
  vm.runInContext([
    fnSrc(MAIN, 'function computeActivityState() {'), fnSrc(MAIN, 'function pushActivityState() {'), fnSrc(MAIN, 'function maybeHopBand() {'),
    block(MAIN, "remoteServer.on('jtcat-set-band'") + ');',
    block(MAIN, "ipcMain.on('jtcat-set-wspr-dial'") + ');',
    block(MAIN, "ipcMain.on('jtcat-wspr-hop',") + ');',
  ].join('\n'), ctx);
  const settle = () => { const f = ctx.later; ctx.later = null; if (f) f(); };
  return {
    rs, ctx, eng, settle,
    hop(slot) { ctx.slotMs = slot * 120000; ctx.maybeHopBand(); settle(); },
    webPick(msg) { rs.emit('jtcat-set-band', msg); settle(); },
    windowPick(band) { on['jtcat-set-wspr-dial']({}, band); settle(); },
    hopSwitch(o) { on['jtcat-wspr-hop']({}, o); settle(); },
  };
}
/** Hop until the shack is on `band` (the schedule picks by slot number). */
function hopTo(s, band) {
  for (let i = 0; i < 4; i++) { s.hop(i); if (bands.bandForFreq(s.eng._wsprDialMHz).band === band) return; }
  assert.fail('the schedule never reached ' + band);
}

console.log('WSPR band hop on remote surfaces (#1566)');

check('a hop with no decodes reaches a connected device at once, with the band', () => {
  const ws = fakeWs();
  const s = shack({ ws });
  hopTo(s, '30m');
  const last = activities(ws).pop();
  assert.ok(last, 'nothing was sent to the device');
  assert.strictEqual(last.detail.band, '30m');
  assert.strictEqual(last.detail.dialMHz, 10.1387);
  assert.strictEqual(last.detail.hopping, true);
});

check('a device that connects mid-hopping is told the band', () => {
  const s = shack();
  hopTo(s, '30m');
  const ws = fakeWs();
  s.rs._hydrateClient(ws);
  assert.strictEqual(activities(ws).pop().detail.band, '30m');
});

check('a band picked from any surface while hopping replaces the hop at once', () => {
  const ws = fakeWs();
  const s = shack({ ws });
  hopTo(s, '30m');
  s.webPick({ band: '80m' });
  assert.strictEqual(activities(ws).pop().detail.band, '80m', 'a phone, the web page or a laptop');
  assert.strictEqual(activities(ws).pop().detail.dialMHz, 3.5686);
  s.windowPick('20m');
  assert.strictEqual(activities(ws).pop().detail.band, '20m', "the shack's own window");
  s.hopSwitch({ enabled: false });
  assert.strictEqual(activities(ws).pop().detail.hopping, false, 'hopping switched off');
});

check('a guest gets the same feed as before: no new message, and only the band of the dial they already get', () => {
  const ws = fakeWs(true);
  const s = shack({ ws });
  hopTo(s, '30m');
  assert.deepStrictEqual([...new Set(ws._sent.map((m) => m.type))], ['activity-state']);
  assert.deepStrictEqual(Object.keys(activities(ws).pop().detail).sort(), ['band', 'dialMHz', 'hopping', 'sessionCount']);
});

// ── A laptop's JTCAT window ─────────────────────────────────────────────────
const state = (over, detail) => ({ type: 'activity-state', activity: 'wspr', auto: false, since: 1, busy: {}, ...over,
  detail: { dialMHz: 10.1387, hopping: true, sessionCount: 0, band: '30m', ...detail } });
const bridged = (m) => { const rule = Bridge.IN['activity-state']; return rule ? rule(m, {}) : []; };

/** The window's own handler on a fake band list; any other window.api call throws. */
function popoutOn(mode, band, frames) {
  const opts = ['80m', '30m', '20m'].map((b) => ({ dataset: { band: b }, on: b === band }));
  for (const o of opts) o.classList = { toggle: (c, v) => { if (c === 'active') o.on = !!v; } };
  let handler = null;
  const ctx = {
    modeSelect: { value: mode }, wsprHopBandsEl: null,
    document: { querySelectorAll: () => opts },
    window: { api: new Proxy({}, { get: (_t, k) => (k === 'onJtcatWsprHopBand' ? (f) => { handler = f; } : () => { throw new Error('the window called api.' + String(k)); }) }) },
  };
  vm.runInNewContext(block(POP, 'if (window.api.onJtcatWsprHopBand) {'), ctx);
  for (const m of frames) for (const [ch, payload] of bridged(m)) { assert.strictEqual(ch, 'jtcat-wspr-hop-band'); handler(payload); }
  return opts.filter((o) => o.on).map((o) => o.dataset.band).join();
}
check("a laptop's JTCAT window in WSPR shows the band the shack hopped to, and sends nothing", () => {
  assert.strictEqual(popoutOn('WSPR', '80m', [state()]), '30m');
  const h = block(POP, 'window.api.onJtcatWsprHopBand(function(d) {');
  assert.ok(!/api\.(?!onJtcatWsprHopBand)|decodeLog|saveSettings|wsprHopSel|wsprClearSpots/.test(h), 'display only');
});
check('a laptop window on another mode keeps its own band', () => {
  assert.strictEqual(popoutOn('FT8', '80m', [state()]), '80m');
});
check('no hop, no change: not hopping, not WSPR, or an older shack with no band', () => {
  assert.strictEqual(popoutOn('WSPR', '80m', [
    state({}, { hopping: false }), state({ activity: 'jtcat' }), state({}, { band: undefined }),
    { ...state(), detail: undefined }, state({}, { band: 7 }),
  ]), '80m');
});
check("the shack's own window moves on its own hop as before, whatever its mode", () => {
  let handler = null;
  const o = { dataset: { band: '30m' }, classList: { toggle: (c, v) => { o.on = v; } } };
  vm.runInNewContext(block(POP, 'if (window.api.onJtcatWsprHopBand) {'), {
    modeSelect: { value: 'FT8' }, wsprHopBandsEl: null, document: { querySelectorAll: () => [o] }, window: { api: { onJtcatWsprHopBand: (f) => { handler = f; } } },
  });
  handler({ band: '30m' });
  assert.strictEqual(o.on, true);
});

// ── ECHOCAT Web ─────────────────────────────────────────────────────────────
const follower = (value) => {
  const sel = { value, options: ['80m', '40m', '30m', '20m'].map((v) => ({ value: v })) };
  return { sel, f: require('../lib/wspr-hop-band').follower(sel) };
};
check('the web page shows each hop, and keeps the operator\'s own pick', () => {
  const { sel, f } = follower('80m');
  f.onActivity(state()); assert.strictEqual(sel.value, '30m');
  f.onActivity(state({}, { band: '40m' })); assert.strictEqual(sel.value, '40m');
  f.restore(); assert.strictEqual(sel.value, '80m', 'the pick, not the last hop');
});
check('WSPR ending puts the pick back; a band the page has no option for changes nothing', () => {
  const { sel, f } = follower('80m');
  f.onActivity(state({}, { band: '630m' })); assert.strictEqual(sel.value, '80m');
  f.onActivity(state());
  f.onActivity(state({}, { hopping: false })); assert.strictEqual(sel.value, '30m', 'hopping off: the shack stays on the last band');
  f.onActivity({ type: 'activity-state', activity: 'idle', detail: {} }); assert.strictEqual(sel.value, '80m');
  f.onActivity(state({}, { band: undefined })); assert.strictEqual(sel.value, '80m', 'an older shack');
});
check('a band or mode chosen on the page is the pick from then on', () => {
  const { sel, f } = follower('80m');
  f.onActivity(state());
  sel.value = '20m'; f.picked();
  f.restore(); assert.strictEqual(sel.value, '20m');
});
check('the follower never fires an event on the list: a change event there tunes the radio', () => {
  const { sel, f } = follower('80m');
  const fired = [];
  sel.dispatchEvent = (e) => { fired.push(e && e.type); return true; };
  for (const k of ['onchange', 'oninput', 'click']) sel[k] = () => fired.push(k);
  f.onActivity(state()); f.onActivity(state({}, { band: '40m' })); f.restore();
  f.onActivity(state()); f.picked();
  f.onActivity(state({}, { band: '40m' })); f.onActivity({ type: 'activity-state', activity: 'idle', detail: {} });
  assert.deepStrictEqual(fired, []);
});
check('restore() lets go of the old pick: a band the page sets after it is not undone', () => {
  const { sel, f } = follower('80m');
  f.onActivity(state()); f.restore();
  sel.value = '20m'; // a spot click that opens the FT8 tab sets the list itself
  f.restore(); assert.strictEqual(sel.value, '20m', 'a second restore');
  f.onActivity(state()); f.restore(); assert.strictEqual(sel.value, '20m', 'the next hop');
});
check('the page is wired: shown on activity-state, and every automatic tune uses the pick', () => {
  assert.ok(/case 'activity-state': ft8HopBand\.onActivity\(msg\); break;/.test(WEB));
  const before = (a, b, head) => { const s = WEB.slice(WEB.indexOf(head)); assert.ok(WEB.includes(head), head); assert.ok(s.indexOf(a) >= 0 && s.indexOf(a) < s.indexOf(b), a + ' before ' + b); };
  before('ft8HopBand.restore()', "type: 'jtcat-set-band'", '// Reset JTCAT state on reconnect');
  before('ft8HopBand.restore()', "type: 'jtcat-set-band'", "} else if (tab === 'ft8') {\n      ft8View");
  before('ft8HopBand.picked()', "type: 'jtcat-set-band'", "ft8ModeSelect.addEventListener('change'");
  before('ft8HopBand.picked()', "type: 'jtcat-set-band'", "ft8BandSelect.addEventListener('change'");
  const html = read('renderer/remote.html');
  assert.ok(html.includes('<!-- wspr-hop-band-js -->') && read('lib/remote-server.js').includes("['wspr-hop-band-js', 'wspr-hop-band.js']"));
  assert.ok(!/ft8Send|window\.api|localStorage/.test(fs.readFileSync(path.join(__dirname, '..', 'lib', 'wspr-hop-band.js'), 'utf8')), 'the follower can send and save nothing');
});
}

console.log(`\nWSPR band-hop: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
