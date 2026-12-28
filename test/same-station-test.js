#!/usr/bin/env node
'use strict';
// Which two calls are one station (#1391, lib/same-station.js), and what that
// does to the park lookup Hunt and the log share.
// Run: node test/same-station-test.js
const { test } = require('node:test');
const assert = require('node:assert');
const { sameStation } = require('../lib/same-station');
const { findHuntedRefs } = require('../lib/hunted-park');
const { freshSpotOf } = require('../lib/jtcat-auto-respot');

const NOW = Date.parse('2026-12-27T16:00:00Z');
const spot = (callsign, reference, over) => ({ source: 'pota', callsign, reference, frequency: '14074', spotTime: '2026-12-27T15:55:00', ...over });
const OPTS = { freqKhz: 14074, myCall: 'K3SBP', now: NOW };

const both = (a, b, want) => {
  assert.strictEqual(sameStation(a, b), want, `${a} and ${b}`);
  assert.strictEqual(sameStation(b, a), want, `${b} and ${a}`);
};

test('one station, however it signs', () => {
  both('K1ABC', 'K1ABC', true);
  both('K1ABC', 'K1ABC/P', true);
  both('K1ABC/M', 'K1ABC/P', true);
  both('K1ABC/QRP', 'k1abc', true);
  both('K1ABC/4', 'K1ABC', true);
  both('K1ABC/4/P', 'K1ABC/4', true);
  both('VE3/K1ABC', 'K1ABC', true);
  both('VE3/K1ABC', 'K1ABC/VE3', true);
  both('<W1AW/4AL>', 'W1AW/4AL', true);
  both('W1AW/4AL/P', 'W1AW/4AL', true);
  both('W1AW', 'W1AW/P', true);
});

test('not one station', () => {
  both('W1AW/4AL', 'W1AW/8MI', false);
  both('W1AW/4AL', 'W1AW', false);
  both('W1AW/4', 'W1AW/4AL', false);
  both('W1AW/KH6', 'W1AW/KP4', false);
  both('W1AW/KH6', 'W1AW', false);
  both('K4A/4AL', 'K4A/4GA', false);
  both('K1ABC/7OR', 'K1ABC', false);
  both('K1ABC/KH6', 'K1ABC/KP4', false);
  both('K1ABC', 'K1ABD', false);
  both('', '', false);
  both(null, 'K1ABC', false);
  both(undefined, undefined, false);
});

const PARKS = [spot('W1AW/8MI', 'US-1111'), spot('W1AW/1MA', 'US-2222'), spot('W1AW/2NY', 'US-3333')];

test('a W1AW/ contact is never logged at another W1AW/ station\'s park, and Hunt does not call it', () => {
  assert.strictEqual(findHuntedRefs(PARKS, 'W1AW/4AL', OPTS), null);
  assert.strictEqual(findHuntedRefs(PARKS, 'W1AW', OPTS), null);
  assert.strictEqual(findHuntedRefs(PARKS, 'W1AW/4AL', { band: '20m', sameBandOnly: true, now: NOW }), null, 'the Park column');
});

test('a W1AW/ station that is at a park still gets its own park, and only that', () => {
  const r = findHuntedRefs(PARKS, '<W1AW/1MA>', OPTS);
  assert.deepStrictEqual(r.refs.map((x) => x.ref), ['US-2222']);
});

test('our own call is still never matched, whatever it is signed with', () => {
  assert.strictEqual(findHuntedRefs([spot('K3SBP/P', 'US-1')], 'K3SBP/P', OPTS), null);
  assert.strictEqual(findHuntedRefs([spot('K3SBP/3PA', 'US-1')], 'K3SBP/3PA', OPTS), null);
});

test('another W1AW/ station\'s fresh spot does not hold back a re-spot', () => {
  const spots = [spot('W1AW/8MI', 'US-1111')];
  assert.strictEqual(freshSpotOf(spots, 'W1AW/4AL', 'POTA', 'US-1111', '20m', NOW), null);
  assert.ok(freshSpotOf(spots, 'W1AW/8MI', 'POTA', 'US-1111', '20m', NOW));
  assert.ok(freshSpotOf([spot('K1ABC', 'US-1')], 'K1ABC/P', 'POTA', 'US-1', '20m', NOW));
});
