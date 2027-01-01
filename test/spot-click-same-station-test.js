#!/usr/bin/env node
'use strict';
// #1430: a click on an FT8 spot of W1AW/2NJ could answer a CQ from W1AW/8OH,
// because the calls were compared without what follows the slash. A click now
// calls the station that was clicked and no other.
// Run: node test/spot-click-same-station-test.js
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const vm = require('node:vm');
const { readSrc } = require('./_src');
const ST = require('../lib/jtcat-spot-target');
const S = require('../lib/same-station');
const { usAreaState } = require('../lib/us-state-zones');

const ROOT = path.join(__dirname, '..');
const read = (f) => readSrc(path.join(ROOT, f)).replace(/\r\n/g, '\n');
const ME = 'K3SBP';
const calls = (spotted, text) => (ST.openingFor({ call: spotted }, text, ME) || {}).call || null;

test('another W1AW/ station\'s CQ or last message is not answered', () => {
  for (const text of ['CQ W1AW/8OH', 'CQ <W1AW/8OH> EN80', 'CQ W1AW', 'CQ W1AW/2NY', 'W1XYZ <W1AW/8OH> RR73', '<W1XYZ> W1AW/8OH 73']) {
    assert.strictEqual(calls('W1AW/2NJ', text), null, text);
  }
  assert.strictEqual(calls('W1AW', 'CQ W1AW/8OH'), null);
  assert.strictEqual(calls('K1ABC/KH6', 'CQ K1ABC/KP4'), null);
});

test('the station that was clicked is still answered, in every form a decode shows it', () => {
  assert.strictEqual(calls('W1AW/2NJ', 'CQ W1AW/2NJ'), 'W1AW/2NJ');
  assert.strictEqual(calls('W1AW/2NJ', 'CQ <W1AW/2NJ> FN20'), 'W1AW/2NJ', 'hashed');
  assert.strictEqual(calls('W1AW/2NJ', '<W1XYZ> W1AW/2NJ RR73'), 'W1AW/2NJ');
  assert.strictEqual(calls('W1AW/2NJ', 'W1XYZ <W1AW/2NJ> 73'), 'W1AW/2NJ');
  assert.strictEqual(calls('K1ABC', 'CQ K1ABC/P FN42'), 'K1ABC/P');
  assert.strictEqual(calls('K1ABC/P', 'CQ POTA K1ABC FN42'), 'K1ABC');
  assert.strictEqual(calls('K1ABC/4', 'CQ K1ABC FM18'), 'K1ABC', 'the short form is what often gets spotted');
  assert.strictEqual(calls('VE3/K1ABC', 'CQ <K1ABC/VE3>'), 'K1ABC/VE3');
  assert.strictEqual(calls('PJ4/K1ABC', 'W1XYZ <PJ4/K1ABC> RR73'), 'PJ4/K1ABC');
  assert.strictEqual(calls('GB13COL', 'CQ GB13COL'), 'GB13COL');
});

test('a call the decoder could not read, a message to us and a mid-contact message are still not answered', () => {
  for (const text of ['CQ <...> FN20', 'W1XYZ <...> RR73', `${ME} <W1AW/2NJ> RR73`, 'W1XYZ <W1AW/2NJ> -10', '']) {
    assert.strictEqual(calls('W1AW/2NJ', text), null, text);
  }
  assert.strictEqual(ST.openingFor(null, 'CQ W1AW/2NJ', ME), null);
});

test('only the clicked station counts as heard, so Call Now never uses another one\'s time slot', () => {
  const t = { call: 'W1AW/2NJ' };
  assert.strictEqual(ST.isTarget(t, '<W1AW/2NJ>'), true);
  for (const c of ['W1AW/8OH', 'W1AW', '<...>', '', undefined, null]) assert.strictEqual(ST.isTarget(t, c), false, String(c));
  assert.strictEqual(ST.isTarget({ call: 'K1ABC' }, 'K1ABC/P'), true);
});

test('working another W1AW/ station leaves the click standing; a Hound contact under the bare call ends it', () => {
  const t = { call: 'W1AW/2NJ', status: 'engaged' };
  assert.strictEqual(ST.qsoEndClearsTarget(t, 'W1AW/8OH'), false);
  assert.strictEqual(ST.qsoEndClearsTarget(t, 'W1AW/2NJ'), true);
  assert.strictEqual(ST.qsoEndClearsTarget(t, 'W1AW'), true, 'or it would be called again');
  assert.strictEqual(ST.qsoEndClearsTarget({ call: 'KH1/KH7Z' }, 'KH7Z'), true);
  assert.strictEqual(ST.qsoEndClearsTarget({ call: 'K1ABC' }, 'K1ABC/P'), true);
});

test('main.js asks these rules, and nothing in the watcher compares base calls', () => {
  const main = read('main.js');
  const at = main.indexOf('// --- Spot Target watcher ---');
  const block = main.slice(at, main.indexOf('// --- Auto-CQ Response ---', at));
  assert.match(block, /tgtResults\.find\(isTgt\)/);
  assert.match(block, /JtcatSpotTarget\.isTarget\(tgt, r\.call\)/);
  assert.match(block, /JtcatSpotTarget\.openingFor\(tgt, d\.text, onAirCall\(\)\)/);
  assert.doesNotMatch(block, /normalizeCall|classifySpotTargetTrigger/);
});

test('ECHOCAT Web: the page gets the rule after the parser it needs, and its hunt uses it', () => {
  const html = read('renderer/remote.html');
  const p = html.indexOf('<!-- jtcat-parser-js -->');
  assert.ok(p > 0 && html.indexOf('<!-- same-station-js -->') > p);
  assert.match(read('lib/remote-server.js'), /\['same-station-js', 'same-station\.js'\]/);
  const page = { console };
  page.self = page;
  vm.createContext(page);
  vm.runInContext(read('renderer/jtcat-parser.js'), page);
  vm.runInContext(read('lib/same-station.js'), page);
  const js = read('renderer/remote.js');
  const from = js.indexOf('const sameCall = call && (call === ft8HuntCall');
  const expr = js.slice(from + 'const sameCall = '.length, js.indexOf(';', from));
  const hunts = (tapped, heard) => vm.runInContext(`((call, ft8HuntCall) => !!(${expr}))`, page)(heard, tapped);
  assert.strictEqual(hunts('W1AW', 'W1AW/8OH'), false);
  assert.strictEqual(hunts('W1AW/2NJ', 'W1AW/8OH'), false);
  assert.strictEqual(hunts('W1AW/2NJ', 'W1AW/2NJ'), true);
  assert.strictEqual(hunts('K1ABC', 'K1ABC/P'), true);
});

test('same-station.js and us-state-zones.js agree on every digit with two letters', () => {
  const L = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
  for (let d = 0; d < 10; d++) for (const a of L) for (const b of L) {
    const place = `${d}${a}${b}`;
    assert.strictEqual(S.isSharedCall(`K1ABC/${place}`), !!usAreaState(place), place);
  }
});
