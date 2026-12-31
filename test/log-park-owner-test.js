#!/usr/bin/env node
'use strict';
// #1431: the bottom bar keeps the park after a save, and a log form opened from
// a spot carries the spot's park. A different call typed next was logged, and
// spotted, at the old park. Runs the bar's and the log form's own code from
// renderer/app.js, and the whole Log pop-out script.
// Run: node test/log-park-owner-test.js
const assert = require('assert');
const path = require('path');
const vm = require('vm');
const { readSrc } = require('./_src');
const read = (f) => readSrc(path.join(__dirname, '..', f));
let LogParkOwner = null;
try { LogParkOwner = require('../lib/log-park-owner'); } catch { /* the code before the fix */ }
const { baseCall } = require('../renderer/jtcat-parser');

const queue = [];
const test = (name, fn) => queue.push([name, fn]);

function el(value) {
  const on = {}; const classes = new Set(['hidden']);
  return {
    value: value || '', textContent: '', checked: true, on, kids: {},
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c), toggle: (c, f) => (f ? classes.add(c) : classes.delete(c)) },
    addEventListener(t, f) { (on[t] = on[t] || []).push(f); },
    dispatchEvent(e) { (on[e.type] || []).forEach((f) => f(e)); },
    fire(type, extra) { this.dispatchEvent({ type, ...extra }); },
    type(v) { this.value = v; this.fire('input'); },
    focus() {}, select() {}, appendChild() {}, querySelectorAll: () => [], closest: () => null, style: {}, dataset: {},
    querySelector(q) { return (this.kids[q] = this.kids[q] || el()); },
  };
}

/** The bar: its type handler, its owner wiring and saveBannerQso, as written. */
function bar(more = {}, extra = '') {
  const app = read('renderer/app.js');
  const a = app.slice(app.indexOf("blType.addEventListener('change', () => {"), app.indexOf('// Banner resize: drag'));
  const b = app.slice(app.indexOf('async function saveBannerQso() {'), app.indexOf("blLogBtn.addEventListener('click', saveBannerQso);"));
  const f = { blType: el(), blRef: el(), blCallsign: el(), blFreq: el('14.250'), blMode: el('SSB'), blTime: el('12:00'), blRstSent: el('59'), blRstRcvd: el('59'), blNotes: el(), blRespot: el(), blRespotLabel: el(), blLogBtn: el() };
  f.blRespotLabel.classList.remove('hidden');
  const logged = []; const els = {}; const noop = () => {};
  const ctx = {
    ...f, console, JtcatParser: { baseCall }, qrzData: new Map(), cleanQrzName: String, clusterConnected: false,
    document: { getElementById: (id) => (els[id] = els[id] || el()), querySelectorAll: () => [] },
    window: { LogParkOwner, api: { reportLogCallsign: noop, getPark: async () => null, logContact: async (q) => { logged.push(q); return { success: true, records: [] }; } } },
    LogFreqField: { value: (x) => x.value }, parseBannerFreq: () => 14250, freqToBandActivator: () => '20m', autoPotaPrefix: (r) => r,
    respotTemplateFor: () => '', GridMacros: { fillRespotQth: (t) => t }, grid: '', myCallsign: 'N0CALL', activationActive: false, activatorParkRefs: [],
    _blRenderStationInfo: noop, updateBlFreqFromRadio: noop, updateBlModeFromRadio: noop, updateBlClock: noop, updateBlRstDefaults: noop, updateBlRespotVisibility: noop,
    blFreqEdited: false, blModeEdited: false, blTimeEdited: false, blRstSentEdited: false, blRstRcvdEdited: false,
  };
  let clock = 1e12;
  ctx.updateEsmBadges = noop;
  Object.assign(ctx, more);
  if (more.send) { ctx.window.api.sendCwText = more.send; ctx.window.api.cwCancel = noop; delete ctx.updateEsmBadges; ctx.Date = class extends Date { static now() { return clock; } }; }
  vm.createContext(ctx);
  const save = vm.runInContext('(function(){\n' + a + '\n' + b + '\n' + extra + '\nreturn saveBannerQso; })()', ctx);
  const note = () => els['bl-park-note'];
  return {
    ...f, logged, save, note, byId: ctx.document.getElementById, skipTime(ms) { clock += ms; }, shown: () => !!note() && !note().classList.contains('hidden'),
    async log(call, ref) { f.blCallsign.type(call); if (ref) f.blRef.type(ref); return save(); },
    pota() { f.blType.value = 'pota'; f.blType.fire('change'); },
  };
}

test('the bar: a different call after a save is not logged or spotted at the old park', async () => {
  const b = bar(); b.pota();
  assert.ok(await b.log('K1ABC', 'US-1234'));
  assert.ok(!await b.log('W9XYZ'), 'no park: the save stops, as it always has');
  assert.deepStrictEqual(b.logged.map((q) => [q.callsign, q.potaRef, q.respot]), [['K1ABC', 'US-1234', true]]);
  assert.strictEqual(b.blRef.value, '');
  assert.ok(b.shown());
  assert.strictEqual(b.note().kids.span.textContent, 'Cleared US-1234, which came with K1ABC.');
  assert.strictEqual(b.note().kids.button.textContent, 'Keep for W9XYZ');
});

test('the bar: leaving the call field clears it, before the save', async () => {
  const b = bar(); b.pota();
  await b.log('K1ABC', 'US-1234');
  b.blCallsign.type('W9XYZ'); b.blCallsign.fire('blur');
  assert.strictEqual(b.blRef.value, '');
});

test('the bar: one click keeps it, and it then belongs to the new call', async () => {
  const b = bar(); b.pota();
  await b.log('K1ABC', 'US-1234');
  b.blCallsign.type('W9XYZ'); b.blCallsign.fire('blur');
  b.note().kids.button.fire('click');
  assert.ok(!b.shown());
  assert.ok(await b.save());
  assert.strictEqual(b.logged[1].potaRef, 'US-1234');
  assert.ok(await b.log('W9XYZ'), 'and stays for that call');
});

test('the bar: the same station again, or a list with it, keeps the park; a park typed for the new call stays', async () => {
  const b = bar(); b.pota();
  await b.log('K1ABC', 'US-1234');
  assert.ok(await b.log('K1ABC/P'));
  assert.ok(await b.log('W9XYZ, K1ABC'));
  assert.ok(await b.log('N0ZZZ', 'US-5678'));
  assert.deepStrictEqual(b.logged.map((q) => q.potaRef), ['US-1234', 'US-1234', 'US-1234', 'US-5678']);
});

test('the bar: a call corrected before the first save keeps its park; General hides the note', async () => {
  const b = bar(); b.pota();
  b.blCallsign.type('K1ABD'); b.blRef.type('US-1234'); b.blCallsign.fire('blur');
  assert.ok(await b.log('K1ABC'));
  b.blCallsign.type('W9XYZ'); b.blCallsign.fire('blur');
  assert.ok(b.shown());
  b.blType.value = ''; b.blType.fire('change');
  assert.ok(!b.shown());
});

/** The bar with Enter Sends Message on, in CW: its own block from renderer/app.js. */
function cwBar() {
  const CwBanks = require('../lib/cw-banks'); const CwEsm = require('../lib/cw-esm');
  const app = read('renderer/app.js'); const sent = [];
  const block = app.slice(app.indexOf('// --- CW Enter Sends Message (#741) ---'), app.indexOf('// Enter key in callsign or RST fields triggers log (with ESM'));
  const b = bar({
    CwBanks, CwEsm, setTimeout: () => 0, clearTimeout() {}, activatorModeSelect: null, activatorCallsignInput: null, activatorContacts: [], activatorParkGrid: '',
    cwMacroWpm: 20, CW_BANK_NAMES: { run: 'Activator (Run)', sp: 'Hunter (S&P)' }, _cwBanks: { run: CwBanks.defaultsFor('run'), sp: CwBanks.defaultsFor('sp') },
    _cwEsmEnabled: true, _cwHomeState: 'VA', getRstDigits: (id, d) => d, showLogToast() {}, send: (t) => sent.push(t),
  }, block + "\nblCallsign.addEventListener('keydown', (e) => { esmHandleCallKey(e, 'sp'); });");
  b.blMode.value = 'CW';
  return Object.assign(b, {
    sent, keep: b.note().querySelector('button'), text: b.note().querySelector('span'), badge: b.byId('bl-esm-badge'),
    async enter() { b.blCallsign.fire('keydown', { key: 'Enter', preventDefault() {} }); for (let i = 0; i < 12; i++) await null; },
  });
}

test('CW, Enter Sends Message: a cleared park says why nothing was sent, and the badge does not promise a log', async () => {
  const b = cwBar(); b.pota();
  await b.log('K1ABC', 'US-1234');
  b.blCallsign.type('W9XYZ'); await b.enter();
  assert.deepStrictEqual(b.sent, ['{MYCALL}'], 'my call goes out as before');
  assert.strictEqual(b.badge.textContent, 'SENDING');
  b.skipTime(60000); b.blCallsign.type('W9XYZ');
  assert.strictEqual(b.badge.textContent, 'PARK?');
  assert.ok(/sends and logs nothing until the park/.test(b.badge.title));
  await b.enter();
  assert.strictEqual(b.text.textContent, 'Not sent: type the park, or press Keep to use US-1234.');
  assert.deepStrictEqual([b.sent.length, b.logged.length, b.blRef.value, b.shown()], [1, 1, '', true], 'it sends, logs and changes nothing');
  b.keep.fire('click');
  assert.strictEqual(b.badge.textContent, 'EXCH+LOG');
  await b.enter();
  assert.strictEqual(b.sent.length, 2);
  assert.deepStrictEqual(b.logged.map((q) => [q.callsign, q.potaRef]), [['K1ABC', 'US-1234'], ['W9XYZ', 'US-1234']]);
});

test('CW, Enter Sends Message: the park typed, or another call, takes the line away; the same station never sees it', async () => {
  const b = cwBar(); b.pota();
  await b.log('K1ABC', 'US-1234');
  b.blCallsign.type('W9XYZ'); await b.enter(); await b.enter();
  b.blCallsign.type('N0ZZZ');
  assert.strictEqual(b.text.textContent, 'Cleared US-1234, which came with K1ABC.');
  b.skipTime(60000); b.blRef.type('US-5678');
  assert.deepStrictEqual([b.shown(), b.badge.textContent], [false, 'EXCH+LOG']);
  await b.enter();
  assert.strictEqual(b.logged[1].potaRef, 'US-5678');
  b.blCallsign.type('N0ZZZ'); await b.enter(); b.skipTime(120000); b.blCallsign.type('N0ZZZ');
  assert.strictEqual(b.badge.textContent, 'EXCH+LOG');
  await b.enter();
  assert.strictEqual(b.logged.length, 3);
});

test('Keep with an empty call field does nothing, so the next call does not get the park', async () => {
  const b = bar(); b.pota();
  await b.log('K1ABC', 'US-1234');
  b.blCallsign.type('W9XYZ'); b.blCallsign.fire('blur');
  b.blCallsign.type(''); b.blCallsign.fire('blur'); b.note().kids.button.fire('click');
  assert.deepStrictEqual([b.blRef.value, b.shown()], ['', true]);
  b.blCallsign.type('N0ZZZ'); b.blCallsign.fire('blur');
  assert.deepStrictEqual([b.blRef.value, b.note().kids.button.textContent], ['', 'Keep for N0ZZZ']);
  assert.ok(!await b.save());
  assert.strictEqual(b.logged.length, 1);
});

test('two portable W1AW stations are two stations', () => {
  const same = (a, b) => LogParkOwner.sameStation(a, b, baseCall);
  assert.ok(!same('W1AW/3', 'W1AW/7'));
  assert.ok(same('W1AW/3', 'W1AW/3'));
  assert.ok(same('K1ABC', 'K1ABC/P'));
  assert.ok(same('K1ABC/3', 'K1ABC'));
  assert.ok(!same('K1ABC', 'K1ABD'));
});

// ── The forms themselves: their own code, run on stand-in elements ──────────
// Anything not named in `known` answers with a do-nothing stand-in.
function runCode(code, out, known) {
  const noop = new Proxy(function () {}, { get: (_, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : noop), apply: () => noop });
  const scope = new Proxy(known, { has: (t, k) => typeof k === 'string' && (k in t || !(k in globalThis)), get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : noop) });
  // eslint-disable-next-line no-new-func
  return new Function('scope', 'with (scope) { return (function () {\n' + code + '\nreturn ' + out + '; })(); }')(scope);
}
/** A key press the way a page does it: the element, its dialog, then the button's own click. */
function enter(target, dialog) {
  let stopped = false, prevented = false;
  const e = { type: 'keydown', key: 'Enter', target, preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } };
  target.dispatchEvent(e);
  if (!stopped && dialog) dialog.dispatchEvent(e);
  if (!prevented && target.isButton) target.fire('click');
}
function page() {
  const els = {}; const timers = [];
  const get = (id) => {
    if (!els[id]) { els[id] = el(); els[id].classList.remove('hidden'); els[id].click = function () { this.fire('click'); }; }
    return els[id];
  };
  const known = {
    window: { LogParkOwner, api: {} }, document: { getElementById: get, querySelector: () => el(), querySelectorAll: () => [], createTextNode: () => ({}), addEventListener() {} },
    JtcatParser: { baseCall }, setTimeout: (f) => { timers.push(f); return timers.length; }, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {}, Event,
    LogFreqField: { value: (x) => x.value, fill: (x, v) => { x.value = String(v); } }, GridMacros: { fillRespotQth: (t) => t }, console,
  };
  return { els, get, known, async settle() { while (timers.length) await timers.shift()(); } };
}

/** The main window's log form, opened from a K1ABC spot at US-1234. */
function logForm(spot) {
  const app = read('renderer/app.js');
  const cut = (a, b) => { const i = app.indexOf(a); const j = app.indexOf(b, i + a.length); assert.ok(i >= 0 && j > i, 'renderer/app.js moved: ' + a); return app.slice(i, j); };
  const p = page(); const logged = [];
  for (const t of ['pota', 'sota', 'wwff', 'llota', 'wwbota']) p.get('log-ref-' + t);
  p.get('log-respot-label').kids.input = p.get('log-respot');
  const owner = app.includes('const parkNote = ') ? cut('const parkNote = ', '\n') : '';
  p.known.window.api = { getPark: async () => ({ name: 'Test Park' }), saveSettings() {}, logContact: async (q) => { logged.push(q); return { success: false }; } };
  Object.assign(p.known, {
    logCallsign: p.get('log-callsign'), logDialog: p.get('log-dialog'), logSaveBtn: p.get('log-save'), logFrequency: p.get('log-frequency'), logMode: p.get('log-mode'),
    logDate: p.get('log-date'), logTime: p.get('log-time'), logPower: p.get('log-power'), logOpName: p.get('log-op-name'), logComment: p.get('log-comment'),
    myCallsign: 'N0CALL', clusterConnected: false, respotDefault: true, respotTemplateFor: (n) => 'template ' + n, SOURCE_COLORS_ACTIVE: {}, RESPOT_NAMES: {},
    qrzData: new Map(), radioFreqKhz: 0, radioFreqKhzExact: 0, logFreqFollow: {}, CW_DIGI_MODES_SET: new Set(['CW']), getRstDigits: () => '59', logAsChosen: () => '',
    autoPotaPrefix: (r) => r, parkStatesFromLocationLocal: () => [], freqKhzToBand: () => '20m', cleanQrzName: String, activationActive: false, n1mmRst: false,
    showLogToast() {}, alert() {},
  });
  p.get('log-save').disabled = false;
  p.get('log-save').textContent = 'Save QSO';
  p.get('log-dialog').showModal = () => {};
  const f = runCode([
    cut('const logTypePicker = ', 'const logRefRows = {};'), 'const logRefRows = {}; LOG_OTA_TYPES.forEach((t) => { logRefRows[t] = { style: {} }; });',
    'let logActiveTypes = new Set(); let logDxActive = false; let logSelectedType = "";',
    cut('function getLogPrimaryType() {', '\n}\n') + '\n}',
    cut('function activateLogType(type, opts = {}) {', '// Type chip click handlers'),
    cut('const logRefLookupTimers = {};', '// --- Quick Log (Ctrl+L) ---'),
    owner,
    cut('let currentLogSpot = null;', '// Multi-op logging: open the log dialog'),
    cut('function detectSpotPrograms(spot) {', '\n}\n') + '\n}',
    cut('function openLogPopup(spot) {', '// --- Live UTC clock in log dialog ---'),
    cut('// Enter key saves QSO from anywhere', '// Save QSO\n'),
    cut("logSaveBtn.addEventListener('click', async () => {", '\n});\n') + '\n});',
  ].join('\n'), '{ openLogPopup, activateLogType, deactivateLogType }', p.known);
  f.openLogPopup({ callsign: 'K1ABC', frequency: '14250', mode: 'SSB', source: 'pota', reference: 'US-1234', parkName: 'First Park', ...spot });
  const note = p.get('log-park-note');
  return {
    ...f, logged, note, call: p.get('log-callsign'), dialog: p.get('log-dialog'), pota: p.get('log-ref-pota'), wwff: p.get('log-ref-wwff'), name: p.get('log-ref-name-pota'),
    tick: p.get('log-respot'), comment: p.get('log-respot-comment'), keep: note.querySelector('button'), text: note.querySelector('span'),
    shown: () => !note.classList.contains('hidden'), settle: p.settle,
    leave(c) { this.call.type(c); this.call.fire('blur'); },
    async save() { p.get('log-save').fire('click'); for (let i = 0; i < 8; i++) await null; },
  };
}

test('the log form: the spot itself saves with its park at once', async () => {
  const f = logForm(); await f.save();
  assert.deepStrictEqual(f.logged.map((q) => [q.callsign, q.potaRef, q.respot]), [['K1ABC', 'US-1234', true]]);
});

test('the log form: a different call is not logged at the spot\'s park; the first Save stops, the second logs', async () => {
  const f = logForm(); f.leave('W9XYZ');
  assert.strictEqual(f.pota.value, '');
  await f.save();
  assert.strictEqual(f.logged.length, 0);
  assert.strictEqual(f.text.textContent, 'Cleared US-1234, which came with K1ABC. Save again to log without it.');
  await f.save();
  assert.deepStrictEqual(f.logged.map((q) => [q.callsign, q.potaRef, q.respot]), [['W9XYZ', '', false]]);
});

test('the log form: Keep puts the re-spot tick and comment back exactly, and they stay', async () => {
  const f = logForm();
  f.tick.checked = false; f.comment.value = 'my own words';
  f.leave('W9XYZ'); f.keep.fire('click');
  await f.settle();
  assert.deepStrictEqual([f.pota.value, f.name.textContent, f.tick.checked, f.comment.value], ['US-1234', 'First Park', false, 'my own words']);
  await f.save();
  assert.deepStrictEqual(f.logged.map((q) => [q.callsign, q.potaRef, q.respot]), [['W9XYZ', 'US-1234', false]]);
});

test('the log form: a clear leaves the tick and comment alone when another typed reference stays', () => {
  const f = logForm({ wwffReference: 'KFF-0001' });
  f.wwff.type('KFF-0002'); f.tick.checked = false; f.comment.value = 'my own words';
  f.leave('W9XYZ');
  assert.deepStrictEqual([f.pota.value, f.wwff.value, f.tick.checked, f.comment.value], ['', 'KFF-0002', false, 'my own words']);
});

test('the log form: Enter on Keep keeps the park and does not save', async () => {
  const f = logForm(); f.leave('W9XYZ');
  f.keep.isButton = true; enter(f.keep, f.dialog);
  for (let i = 0; i < 8; i++) await null;
  assert.strictEqual(f.pota.value, 'US-1234');
  assert.strictEqual(f.logged.length, 0);
  assert.ok(!f.shown());
});

test('the log form: Enter in the call field still saves, and stops once for a cleared park', async () => {
  const f = logForm(); f.call.type('W9XYZ');
  enter(f.call, f.dialog); for (let i = 0; i < 8; i++) await null;
  assert.strictEqual(f.logged.length, 0);
  assert.ok(f.shown());
});

test('the log form: the call corrected back to the spot\'s own gets the park back', async () => {
  const f = logForm();
  f.tick.checked = false; f.comment.value = 'my own words';
  f.leave('K1ABCX');
  assert.strictEqual(f.pota.value, '');
  f.leave('K1ABC');
  assert.ok(!f.shown());
  assert.deepStrictEqual([f.pota.value, f.name.textContent, f.tick.checked, f.comment.value], ['US-1234', 'First Park', false, 'my own words']);
  await f.save();
  assert.deepStrictEqual(f.logged.map((q) => [q.callsign, q.potaRef]), [['K1ABC', 'US-1234']]);
});

test('the log form: corrected back after the POTA chip was turned off, the park stays off', () => {
  const f = logForm(); f.leave('K1ABCX');
  f.deactivateLogType('pota');
  f.leave('K1ABC');
  assert.strictEqual(f.pota.value, '');
  assert.ok(!f.shown());
});

test('the log form: a kept park belongs to the call it was kept for, and the next call clears it', async () => {
  const f = logForm(); f.leave('W9XYZ'); f.keep.fire('click'); await f.settle();
  f.leave('N0ZZZ');
  assert.strictEqual(f.pota.value, '');
  assert.strictEqual(f.text.textContent, 'Cleared US-1234, which came with W9XYZ.');
  assert.strictEqual(f.keep.textContent, 'Keep for N0ZZZ');
});

test('the log form: a park typed by hand stays', async () => {
  const f = logForm(); f.pota.type('US-5678'); await f.settle();
  f.leave('W9XYZ'); await f.save();
  assert.deepStrictEqual(f.logged.map((q) => [q.callsign, q.potaRef]), [['W9XYZ', 'US-5678']]);
});

/** The Log pop-out: the whole of renderer/log-popout.js. */
function popout(prefill) {
  const p = page(); const logged = []; let onPrefill = null;
  const chips = ['dx', 'pota', 'sota', 'wwff', 'llota'].map((t) => Object.assign(el(), { dataset: { type: t } }));
  p.get('lp-log-as-wrap').classList.add('hidden'); // one operator on this machine
  const modes = p.get('lp-mode'); modes.options = [{ value: 'SSB' }, { value: 'CW' }];
  p.known.document.querySelectorAll = (q) => (/lp-chip/.test(q) ? chips : []);
  const api = { onPrefill: (cb) => { onPrefill = cb; }, saveQso: async () => ({}), logContact: async (q) => { logged.push(q); return { success: false, error: 'test' }; }, callsignInfo: async () => ({}), reportCallsign() {} };
  p.known.window = { LogParkOwner, api, addEventListener() {}, WorkedMatrix: null };
  p.known.localStorage = { getItem: () => null, setItem() {} };
  runCode(read('renderer/log-popout.js'), '0', p.known);
  onPrefill({ callsign: 'K1ABC', freqKhz: 14250, mode: 'SSB', type: 'pota', reference: 'US-1234', parkName: 'First Park', force: true, ...prefill });
  p.get('lp-frequency').value = '14250'; p.get('lp-date').value = '2026-12-30'; p.get('lp-time').value = '12:00';
  const note = p.get('lp-park-note');
  return {
    logged, chips, call: p.get('lp-callsign'), ref: p.get('lp-ref'), name: p.get('lp-ref-name'), tick: p.get('lp-respot'), comment: p.get('lp-respot-comment'),
    keep: note.querySelector('button'), text: note.querySelector('span'), shown: () => !note.classList.contains('hidden'),
    leave(c) { this.call.type(c); this.call.fire('blur'); },
    async save() { p.get('lp-save').fire('click'); for (let i = 0; i < 8; i++) await null; },
  };
}

test('the Log pop-out: a different call is not logged at the spot\'s park; the first Save stops, the second logs', async () => {
  for (const force of [true, false]) {
    const f = popout({ force });
    assert.strictEqual(f.ref.value, 'US-1234');
    f.leave('W9XYZ'); await f.save();
    assert.strictEqual(f.logged.length, 0);
    assert.ok(f.shown());
    await f.save();
    assert.deepStrictEqual(f.logged.map((q) => [q.callsign, q.potaRef, !!q.respot]), [['W9XYZ', '', false]]);
  }
});

test('the Log pop-out: Keep, corrected back, and the next call follow the same rule; tick and comment stay', async () => {
  const f = popout(); f.tick.checked = false; f.comment.value = 'my own words';
  f.leave('K1ABCX'); f.leave('K1ABC');
  assert.deepStrictEqual([f.ref.value, f.name.textContent, f.shown()], ['US-1234', 'First Park', false]);
  f.leave('W9XYZ'); f.keep.fire('click');
  assert.deepStrictEqual([f.ref.value, f.tick.checked, f.comment.value], ['US-1234', false, 'my own words']);
  f.leave('N0ZZZ');
  assert.strictEqual(f.ref.value, '');
  f.chips[0].fire('click'); f.keep.fire('click');
  assert.deepStrictEqual([f.ref.value, f.tick.checked, f.comment.value], ['US-1234', false, 'my own words'], 'Keep brings the POTA chip back too');
  await f.save();
  assert.deepStrictEqual(f.logged.map((q) => [q.callsign, q.potaRef]), [['N0ZZZ', 'US-1234']]);
});

test('the Log pop-out: the spot itself, and a park typed by hand, save as they are', async () => {
  const a = popout(); await a.save();
  assert.strictEqual(a.logged[0].potaRef, 'US-1234');
  const b = popout(); b.ref.type('US-5678'); b.leave('W9XYZ'); await b.save();
  assert.strictEqual(b.logged[0].potaRef, 'US-5678');
});

/** ECHOCAT Web's log sheet: its own code from renderer/remote.js. */
function webSheet(prefill) {
  const js = read('renderer/remote.js');
  const cut = (a, b) => { const i = js.indexOf(a); const j = js.indexOf(b, i + a.length); assert.ok(i >= 0 && j > i, 'renderer/remote.js moved: ' + a); return js.slice(i, j); };
  const p = page(); const sent = [];
  const chips = ['dx', 'pota', 'sota', 'wwff', 'llota'].map((t) => Object.assign(el(), { dataset: { type: t } }));
  p.known.document.querySelectorAll = (q) => (q === '.log-type-chip' ? chips : []);
  const ids = { logCall: 'log-call', logFreq: 'log-freq', logMode: 'log-mode', logRstSent: 'log-rst-sent', logRstRcvd: 'log-rst-rcvd', logSig: 'log-sig', logSigInfo: 'log-sig-info', logSaveBtn: 'log-save', logCancelBtn: 'log-cancel', logForm: 'log-form', logSheet: 'log-sheet', logBackdrop: 'log-sheet-backdrop', logNotes: 'log-notes', logCallInfo: 'log-call-info', logRefSection: 'log-ref-section', logRefInput: 'log-ref-input', logRefName: 'log-ref-name', logRespotSection: 'log-respot-section', logRespotLabel: 'log-respot-label', logRespotCommentWrap: 'log-respot-comment-wrap', logRespotComment: 'log-respot-comment' };
  for (const k of Object.keys(ids)) p.known[k] = p.get(ids[k]);
  Object.assign(p.known, {
    LogParkOwner, myCallsign: 'N0CALL', clusterConnected: false, respotDefault: true, respotTemplate: 'template', dxRespotTemplate: 'dx template', respotPersist: { get: () => null, set() {} },
    phoneGrid: '', currentFreqKhz: 14250, currentMode: 'USB', logFreqDirty: false, logFreqPinnedKhz: 0, logTimeDirty: false, logQsoAt: () => 0, logAsCall: '', activationSig: '', activationRef: '',
    WebSocket: { OPEN: 1 }, ws: { readyState: 1, send: (m) => sent.push(JSON.parse(m).data) }, reportTypedCall() {}, webRenderWorkedMatrix() {},
  });
  const f = runCode([
    'let logSelectedType = "";',
    cut('function defaultRst(mode) {', '// =============================================\n  // LOG TAB'),
    cut("document.getElementById('log-type-picker').addEventListener", '// Map a CAT-reported mode'),
    cut('const LOG_MODE_OPTIONS', 'let toastTimer = null;'),
  ].join('\n'), '{ openLogSheet, refs: () => logMultiRefs }', p.known);
  f.openLogSheet({ callsign: 'K1ABC', freqKhz: '14250', mode: 'SSB', sig: 'POTA', sigInfo: 'US-1234', potaRef: 'US-1234', ...prefill });
  const note = p.get('log-park-note'); let seen = 0; note.scrollIntoView = () => { seen++; };
  return {
    ...f, sent, seen: () => seen, call: p.get('log-call'), ref: p.get('log-ref-input'), tick: p.get('log-respot-cb'), comment: p.get('log-respot-comment'), chipText: () => p.get('log-multi-chips').innerHTML,
    keep: note.querySelector('button'), text: note.querySelector('span'), shown: () => !note.classList.contains('hidden'),
    pick(t) { p.get('log-type-picker').fire('click', { target: { closest: () => chips.find((c) => c.dataset.type === t) } }); },
    leave(c) { this.call.type(c); this.call.fire('blur'); },
    save() { p.get('log-form').fire('submit', { preventDefault() {} }); },
    out: () => sent.map((q) => [q.callsign, q.sig, q.sigInfo, q.potaRef, q.sotaRef, !!q.respot]),
  };
}
const TWO = { potaRef: 'US-1234', sotaRef: 'W4C/CM-001' }; // a spot in a park and on a summit

test('ECHOCAT Web: the spot itself saves at once with everything it came with', () => {
  const f = webSheet(TWO); f.save();
  assert.deepStrictEqual(f.out(), [['K1ABC', 'POTA', 'US-1234', 'US-1234', 'W4C/CM-001', true]]);
});

test('ECHOCAT Web: a different call takes no park, no other program\'s reference and no re-spot; the first Save stops', () => {
  const f = webSheet(TWO); f.leave('W9XYZ');
  assert.deepStrictEqual([f.ref.value, f.chipText(), f.shown()], ['', '', true]);
  assert.strictEqual(f.text.textContent, 'Cleared US-1234, W4C/CM-001, which came with K1ABC.');
  assert.strictEqual(f.keep.textContent, 'Keep for W9XYZ');
  f.save();
  assert.deepStrictEqual([f.sent.length, f.seen()], [0, 1], 'stopped, with the line scrolled into view');
  assert.ok(/ Save again to log without it\.$/.test(f.text.textContent));
  f.save();
  assert.deepStrictEqual(f.out(), [['W9XYZ', 'POTA', '', undefined, undefined, false]]);
});

test('ECHOCAT Web: Save straight from the call field stops too', () => {
  const f = webSheet(TWO); f.call.type('W9XYZ'); f.save();
  assert.deepStrictEqual([f.sent.length, f.shown()], [0, true]);
});

test('ECHOCAT Web: Keep brings back the references, the tick and the comment, and the program', () => {
  const f = webSheet(TWO); f.tick.checked = false; f.comment.value = 'my own words';
  f.leave('W9XYZ'); f.pick('sota'); f.keep.fire('click');
  assert.deepStrictEqual([f.ref.value, f.tick.checked, f.comment.value, f.shown()], ['US-1234', false, 'my own words', false]);
  assert.ok(/US-1234/.test(f.chipText()) && /CM-001/.test(f.chipText()));
  f.save();
  assert.deepStrictEqual(f.out(), [['W9XYZ', 'POTA', 'US-1234', 'US-1234', 'W4C/CM-001', false]]);
  f.leave('N0ZZZ');
  assert.strictEqual(f.text.textContent, 'Cleared US-1234, W4C/CM-001, which came with W9XYZ.');
});

test('ECHOCAT Web: the same station, a list with it, and a call corrected back keep everything', () => {
  for (const c of ['K1ABC/P', 'W9XYZ, K1ABC']) { const f = webSheet(TWO); f.leave(c); f.save(); assert.deepStrictEqual(f.out()[0].slice(2, 5), ['US-1234', 'US-1234', 'W4C/CM-001'], c); }
  const f = webSheet(TWO); f.leave('K1ABCX'); f.leave('K1ABC'); f.save();
  assert.deepStrictEqual(f.out(), [['K1ABC', 'POTA', 'US-1234', 'US-1234', 'W4C/CM-001', true]]);
});

test('ECHOCAT Web: a park typed for the new call stays, the spot\'s other references go', () => {
  const f = webSheet(TWO); f.ref.type('US-5678'); f.leave('W9XYZ');
  assert.strictEqual(f.text.textContent, 'Cleared W4C/CM-001, which came with K1ABC.');
  f.save(); f.save();
  assert.deepStrictEqual(f.out(), [['W9XYZ', 'POTA', 'US-5678', 'US-5678', undefined, true]]);
});

test('ECHOCAT Web: a park emptied by hand does not come back for the next call', () => {
  const f = webSheet(); f.ref.type(''); f.leave('W9XYZ'); f.save(); f.save();
  assert.deepStrictEqual(f.out(), [['W9XYZ', 'POTA', '', undefined, undefined, false]]);
});

test('ECHOCAT Web: General after a park spot, and a program with no button, follow the same rule', () => {
  const g = webSheet(); g.pick('dx'); g.leave('W9XYZ'); g.save(); g.save();
  assert.deepStrictEqual(g.out(), [['W9XYZ', '', '', undefined, undefined, false]]);
  const b = webSheet({ sig: 'WWBOTA', sigInfo: 'B/G-0001', potaRef: '' }); b.leave('W9XYZ');
  assert.strictEqual(b.text.textContent, 'Cleared B/G-0001, which came with K1ABC.');
  b.keep.fire('click'); b.save();
  assert.deepStrictEqual(b.out(), [['W9XYZ', 'WWBOTA', 'B/G-0001', undefined, undefined, false]]);
  const c = webSheet({ sig: 'WWBOTA', sigInfo: 'B/G-0001', potaRef: '' }); c.leave('W9XYZ'); c.save(); c.save();
  assert.deepStrictEqual(c.out(), [['W9XYZ', '', '', undefined, undefined, false]]);
});

test('ECHOCAT Web: the call corrected back after another program was chosen: the park is back beside it', () => {
  for (const pre of [TWO, {}]) {
    const f = webSheet(pre); f.leave('W9XYZ'); f.pick('sota'); f.leave('K1ABC');
    assert.deepStrictEqual([f.ref.value, f.shown()], ['', false]);
    assert.ok(/US-1234/.test(f.chipText()));
    f.save();
    assert.deepStrictEqual([f.sent[0].sig, f.sent[0].potaRef], ['SOTA', 'US-1234']);
  }
});

test('ECHOCAT Web: cleared under General, the park does not show again under POTA; Keep and the call corrected back bring it', () => {
  const f = webSheet(); f.pick('dx'); f.leave('W9XYZ'); f.pick('pota');
  assert.deepStrictEqual([f.ref.value, f.shown()], ['', true]);
  f.keep.fire('click');
  assert.strictEqual(f.ref.value, 'US-1234');
  const g = webSheet(); g.pick('dx'); g.leave('W9XYZ'); g.leave('K1ABC'); g.pick('pota'); g.save();
  assert.deepStrictEqual(g.out(), [['K1ABC', 'POTA', 'US-1234', 'US-1234', undefined, true]]);
});

test('ECHOCAT Web: a spot with no reference, or a sheet opened empty, never shows the line', () => {
  for (const pre of [{ sig: '', sigInfo: 'unused', potaRef: '' }, { callsign: '', sig: '', sigInfo: '', potaRef: '' }]) {
    const f = webSheet(pre); f.leave('W9XYZ'); f.save();
    assert.deepStrictEqual([f.shown(), f.sent.length, f.sent[0].sigInfo], [false, 1, '']);
  }
});

test('ECHOCAT Web: opening another spot starts clean, and Keep does not open the keyboard', () => {
  const f = webSheet(TWO); let focused = 0; f.call.focus = () => { focused++; };
  f.leave('W9XYZ'); f.keep.fire('click'); f.leave('N0ZZZ');
  f.openLogSheet({ callsign: 'N0AAA', freqKhz: '7200', mode: 'SSB', sig: 'POTA', sigInfo: 'US-9999', potaRef: 'US-9999' });
  assert.deepStrictEqual([f.shown(), focused], [false, 0]);
  f.save();
  assert.deepStrictEqual(f.out()[0].slice(0, 5), ['N0AAA', 'POTA', 'US-9999', 'US-9999', undefined]);
});

test('ECHOCAT Web gets the shared rule in its page, before its own script', () => {
  const { RemoteServer } = require('../lib/remote-server');
  const s = new RemoteServer(); s._basePath = path.join(__dirname, '..', 'renderer');
  const html = s._buildInlinedHtml();
  const at = html.indexOf('root.LogParkOwner = factory()');
  assert.ok(at > 0 && at < html.indexOf('LogParkOwner.attachWebSheet('));
});

test('both pages load the rule before their own script', () => {
  for (const [page_, own] of [['renderer/index.html', '<script src="app.js">'], ['renderer/log-popout.html', '<script src="log-popout.js">']]) {
    const html = read(page_); const at = html.indexOf('<script src="../lib/log-park-owner.js">');
    assert.ok(at > 0 && at < html.indexOf(own), page_);
  }
});

(async () => {
  let failed = 0;
  for (const [name, fn] of queue) {
    try { await fn(); console.log('  ok  ' + name); }
    catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
  }
  console.log(`\n${queue.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
