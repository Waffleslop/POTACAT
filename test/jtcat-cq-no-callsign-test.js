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
const NOBODY = ['CQ DX EU-OC-A', 'CQ DX', 'CQ', 'CQ POTA', 'CQ TEST FN42', 'CQ EU-OC-A', 'CQ <...> KO02',
  'CQ IOTA EU005', 'CQ EU OC005', 'CQ DX 100W', 'CQ DX 20M', 'CQ 70CM', 'CQ QRP 5W'];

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
    jtcatHuntCallers: { skips: () => false }, // nobody cancelled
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
    ['CQ IOTA EU005 G4ABC', 'G4ABC'], ['CQ EU1AA KO33', 'EU1AA'], ['CQ OC4SS FH17', 'OC4SS'], ['CQ 4W6A PI21', '4W6A'], ['CQ 3W9A OK20', '3W9A'], ['CQ S2024X', 'S2024X'],
  ]) {
    assert.strictEqual(P.parseCq(t).call, call, t);
    assert.strictEqual(extractCallsigns(t).dxCall, call, t);
  }
});

// The phone app has its own copy of the old fallback and sends call: 'DX'.
test('a phone that asks to answer it is refused, told why, and its TX slice does not move', () => {
  const h = main.slice(main.indexOf("remoteServer.on('jtcat-reply'"), main.indexOf("remoteServer.on('jtcat-enable-tx'"));
  const block = h.slice(h.indexOf('let { call, df'), h.indexOf('const myCall = '));
  assert.ok(/requestTx/.test(block), 'the start of the handler was not found');
  const run = (data) => {
    const seen = { log: [], told: [], slice: [] };
    const ctx = {
      JtcatParser: P, data, ft8Engine: {}, sendCatLog: (l) => seen.log.push(l),
      jtcatManager: { getEngine: () => ({}), setTxSlice: (s) => seen.slice.push(s), requestTx: () => {} },
      remoteServer: { sendToAsker: (m) => seen.told.push(m) },
    };
    vm.createContext(ctx);
    seen.went = vm.runInContext(`(function () { ${block}\n return true; })()`, ctx);
    return seen;
  };
  const bad = run({ call: 'DX', text: 'CQ DX EU-OC-A', nextStep: 'reply-cq', sliceId: 'B' });
  assert.strictEqual(bad.went, undefined, 'the handler must stop');
  assert.ok(/no callsign/.test(bad.log.join()));
  assert.strictEqual(bad.told.length, 1, 'only the device that asked, and no QSO state: a running QSO keeps its display');
  assert.strictEqual(bad.told[0].type, 'tune-blocked');
  assert.ok(/no callsign/.test(bad.told[0].reason));
  assert.deepStrictEqual(bad.slice, []);
  for (const d of [{ call: 'J88IH', text: 'CQ DX J88IH FK93' }, { call: 'W1ABC' }, { call: 'W1ABC', text: 'K3SBP W1ABC -10' }]) {
    const ok = run({ ...d, sliceId: 'B' });
    assert.strictEqual(ok.went, true, JSON.stringify(d));
    assert.deepStrictEqual(ok.slice, ['B']);
  }
});

console.log(`\nCQ with no callsign: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
