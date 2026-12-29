#!/usr/bin/env node
'use strict';
// #1420: Hunt answered the decode "CQ DX EU-OC-A" by transmitting
// "<DX> MYCALL -18". EU-OC-A is not a callsign, and the CQ parser fell back
// to the word after CQ. A CQ with no callsign has nobody to answer: Hunt
// skips it, a click only retunes, a phone's tap is refused, and the row gets
// no country or new-one tags.
// Run: node test/jtcat-cq-no-callsign-test.js
const assert = require('assert');
const path = require('path');
const vm = require('vm');
const { readSrc } = require('./_src');
const P = require('../renderer/jtcat-parser');
const HuntFilters = require('../lib/jtcat-hunt-filters');
const sm = require('../lib/jtcat-state-machine');
const { extractCallsigns } = require('../lib/wsjtx');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}
const main = readSrc(path.join(__dirname, '..', 'main.js'));
const NOBODY = ['CQ DX EU-OC-A', 'CQ DX', 'CQ', 'CQ POTA', 'CQ TEST FN42', 'CQ EU-OC-A', 'CQ <...> KO02'];

test('the parser names nobody in a CQ that has no callsign', () => {
  for (const t of NOBODY) {
    assert.strictEqual(P.parseCq(t).call, '', t);
    assert.strictEqual(P.inferReplyStep({ text: t }, 'K3SBP'), null, t + ' is not something to reply to');
    assert.strictEqual(P.classifySpotTargetTrigger(t, 'DX', 'K3SBP'), null, t);
  }
});

test('Hunt does not pick it, and still picks the real CQ beside it', () => {
  const src = main.slice(main.indexOf('function jtcatWorkableCallers('), main.indexOf('let _jtcatFloorNoteAt'));
  const ctx = {
    HuntFilters, settings: {}, ft8Engine: {},
    jtcatCurrentBandMode: () => ({ band: '20m', mode: 'FT8' }),
    jtcatIsWorkedCall: () => false,
    JtcatSnrFloor: { floorFor: () => null, passes: () => true },
    jtcatIgnoreList: () => [], jtcatAutoSkipMin: () => 30, jtcatAutoSkip: new HuntFilters.AutoSkip(),
    jtcatHomeContinent: () => 'NA',
    matchesAutoCqFilter: (t, m) => sm.matchesHuntFilter(t, m),
    parseCqMessage: (t) => P.parseCq(t),
    jtcatHuntProgramMatch: () => true,
    jtcatSessionHas: () => false,
    JtcatTxSlot: { workableUnderLock: () => true }, jtcatTxSlotLock: () => 'auto',
  };
  vm.createContext(ctx);
  vm.runInContext(src + '\nthis.fn = jtcatWorkableCallers;', ctx);
  const out = ctx.fn([
    { text: 'CQ DX EU-OC-A', call: 'EU-OC-A', continent: 'EU', db: -10 },
    { text: 'CQ DX J88IH FK93', continent: 'SA', db: -19 },
  ], 'K3SBP', { filterMode: 'all' });
  assert.deepStrictEqual(Array.from(out).map((d) => d.call), ['J88IH']);
});

test('the decode row gets no caller, so no country or new-one tags', () => {
  for (const t of NOBODY) assert.strictEqual(extractCallsigns(t).dxCall, '', t);
});

test('ordinary CQs still name their caller, for the tags too', () => {
  for (const [t, call] of [
    ['CQ W1ABC FN42', 'W1ABC'], ['CQ DX KD7YOX DM41', 'KD7YOX'], ['CQ POTA W1AW', 'W1AW'], ['CQ 075 W1ABC FN42', 'W1ABC'],
    ['CQ LC0LEWIS FN42', 'LC0LEWIS'], ['CQ <SP9ABC/P> KO02', 'SP9ABC/P'], ['CQ PJ4/K1ABC', 'PJ4/K1ABC'],
  ]) {
    assert.strictEqual(P.parseCq(t).call, call, t);
    assert.strictEqual(extractCallsigns(t).dxCall, call, t);
  }
});

// The phone app has its own copy of the old fallback and sends call: 'DX'.
test('a phone that asks to answer it is refused before anything is keyed', () => {
  const h = main.slice(main.indexOf("remoteServer.on('jtcat-reply'"), main.indexOf("remoteServer.on('jtcat-enable-tx'"));
  const block = h.slice(h.indexOf('if (data.text) {'), h.indexOf('// TX slot: opposite theirs'));
  assert.ok(block.length > 50, 'the re-classification block was not found');
  const run = (data) => {
    const ctx = { JtcatParser: P, data, myCall: 'K3SBP', log: [], sendCatLog: (l) => ctx.log.push(l) };
    vm.createContext(ctx);
    const went = vm.runInContext(`(function () { let call = data.call; ${block}\n return call; })()`, ctx);
    return { went, log: ctx.log };
  };
  const bad = run({ call: 'DX', text: 'CQ DX EU-OC-A', nextStep: 'reply-cq' });
  assert.strictEqual(bad.went, undefined, 'the handler must stop');
  assert.ok(/no callsign/.test(bad.log.join()), 'and say why in the log');
  assert.strictEqual(run({ call: 'J88IH', text: 'CQ DX J88IH FK93' }).went, 'J88IH');
  assert.strictEqual(run({ call: 'W1ABC' }).went, 'W1ABC', 'an older app that sends no text is unchanged');
});

console.log(`\nCQ with no callsign: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
