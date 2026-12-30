#!/usr/bin/env node
'use strict';
// #1431: the bottom bar keeps the park after a save, and a log form opened from
// a spot carries the spot's park. A different call typed next was logged, and
// spotted, at the old park. Runs the bar's own save code from renderer/app.js.
// Run: node test/log-park-owner-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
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
    focus() {}, select() {},
    querySelector(q) { return (this.kids[q] = this.kids[q] || el()); },
  };
}

/** The bar: its type handler, its owner wiring and saveBannerQso, as written. */
function bar() {
  const app = read('renderer/app.js');
  const a = app.slice(app.indexOf("blType.addEventListener('change', () => {"), app.indexOf('// Banner resize: drag'));
  const b = app.slice(app.indexOf('async function saveBannerQso() {'), app.indexOf("blLogBtn.addEventListener('click', saveBannerQso);"));
  const f = { blType: el(), blRef: el(), blCallsign: el(), blFreq: el('14.250'), blMode: el('SSB'), blTime: el('12:00'), blRstSent: el('59'), blRstRcvd: el('59'), blNotes: el(), blRespot: el(), blRespotLabel: el(), blLogBtn: el() };
  f.blRespotLabel.classList.remove('hidden');
  const logged = []; const els = {}; const noop = () => {};
  const ctx = {
    ...f, console, JtcatParser: { baseCall }, qrzData: new Map(), cleanQrzName: String, clusterConnected: false,
    document: { getElementById: (id) => (els[id] = els[id] || el()) },
    window: { LogParkOwner, api: { reportLogCallsign: noop, getPark: async () => null, logContact: async (q) => { logged.push(q); return { success: true, records: [] }; } } },
    LogFreqField: { value: (x) => x.value }, parseBannerFreq: () => 14250, freqToBandActivator: () => '20m', autoPotaPrefix: (r) => r,
    respotTemplateFor: () => '', GridMacros: { fillRespotQth: (t) => t }, grid: '', myCallsign: 'N0CALL', activationActive: false, activatorParkRefs: [],
    _blRenderStationInfo: noop, updateBlFreqFromRadio: noop, updateBlModeFromRadio: noop, updateBlClock: noop, updateBlRstDefaults: noop, updateBlRespotVisibility: noop,
    blFreqEdited: false, blModeEdited: false, blTimeEdited: false, blRstSentEdited: false, blRstRcvdEdited: false,
  };
  vm.createContext(ctx);
  const save = vm.runInContext('(function(){\n' + a + '\n' + b + '\nreturn saveBannerQso; })()', ctx);
  const note = () => els['bl-park-note'];
  return {
    ...f, logged, save, note, shown: () => !!note() && !note().classList.contains('hidden'),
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

test('two portable W1AW stations are two stations', () => {
  const same = (a, b) => LogParkOwner.sameStation(a, b, baseCall);
  assert.ok(!same('W1AW/3', 'W1AW/7'));
  assert.ok(same('W1AW/3', 'W1AW/3'));
  assert.ok(same('K1ABC', 'K1ABC/P'));
  assert.ok(same('K1ABC/3', 'K1ABC'));
  assert.ok(!same('K1ABC', 'K1ABD'));
});

function form() {
  const f = { call: el(), pota: el(), wwff: el(), note: el(), noteText: el(), keep: el(), kept: null };
  f.o = LogParkOwner.attach({ call: f.call, refs: [f.pota, f.wwff], note: f.note, noteText: f.noteText, keep: f.keep, baseCall, onKept: (r) => { f.kept = r; } });
  f.call.value = 'K1ABC'; f.pota.value = 'US-1234'; f.wwff.value = 'KFF-1234';
  f.o.own('K1ABC');
  return f;
}

test('the log form: the first Save after a clear stops and says so, the second logs without the park', () => {
  const f = form();
  assert.strictEqual(f.o.stopSave(), false, 'the spot itself saves at once');
  f.call.type('W9XYZ'); f.call.fire('blur');
  assert.deepStrictEqual([f.pota.value, f.wwff.value], ['', '']);
  assert.strictEqual(f.o.stopSave(), true);
  assert.strictEqual(f.noteText.textContent, 'Cleared US-1234, KFF-1234, which came with K1ABC. Save again to log without it.');
  assert.strictEqual(f.o.stopSave(), false);
});

test('the log form: Enter in the call field stops too; Keep brings every reference back', () => {
  const f = form();
  f.call.type('W9XYZ'); f.call.fire('keydown', { key: 'Enter' });
  assert.strictEqual(f.o.stopSave(), true);
  f.keep.fire('click');
  assert.deepStrictEqual([f.pota.value, f.wwff.value], ['US-1234', 'KFF-1234']);
  assert.strictEqual(f.kept.length, 2);
  assert.strictEqual(f.o.stopSave(), false);
});

test('the log form: only the reference typed for this call stays', () => {
  const f = form();
  f.pota.type('US-5678'); f.call.type('W9XYZ');
  f.o.check();
  assert.deepStrictEqual([f.pota.value, f.wwff.value], ['US-5678', '']);
});

test('the log form is wired: the spot owns its parks, and the save asks first', () => {
  const app = read('renderer/app.js'); const html = read('renderer/index.html');
  const open = app.slice(app.indexOf('function openLogPopup(spot) {'), app.indexOf('// --- Live UTC clock in log dialog ---'));
  assert.ok(open.includes('logParkOwner.own(spot.callsign);'));
  const save = app.slice(app.indexOf("logSaveBtn.addEventListener('click', async () => {"));
  assert.ok(save.indexOf('if (logParkOwner.stopSave()) return;') > 0 && save.indexOf('logParkOwner.stopSave()') < save.indexOf('parseRefParksFor(t, callsign)'));
  assert.ok(html.indexOf('../lib/log-park-owner.js') > 0 && html.indexOf('../lib/log-park-owner.js') < html.indexOf('<script src="app.js">'));
  for (const id of ['bl-park-note', 'log-park-note']) assert.ok(html.includes(`id="${id}"`), id);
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
