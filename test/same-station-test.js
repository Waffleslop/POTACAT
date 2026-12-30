#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// Which two calls are one station (#1391, lib/same-station.js), and what that
// does to the park lookup Hunt and the log share.
// Run: node test/same-station-test.js
const { test } = require('node:test');
const assert = require('node:assert');
const { sameStation, isSharedCall } = require('../lib/same-station');
const { findHuntedRefs } = require('../lib/hunted-park');
const { freshSpotOf, planAutoRespot } = require('../lib/jtcat-auto-respot');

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

// Several operators sign one state's W1AW call at once, one to a band and mode.
const NJ_SSB = spot('W1AW/2NJ', 'US-1630', { frequency: '14282', mode: 'SSB' });
const on40 = { freqKhz: 7074, mode: 'FT8', myCall: 'K3SBP', now: NOW };

test('calls that several stations sign at once', () => {
  for (const c of ['W1AW', 'W1AW/2NJ', '<W1AW/2NJ>', 'W1AW/2NJ/P', 'W1AW/KH6', 'K4A/4AL']) assert.strictEqual(isSharedCall(c), true, c);
  for (const c of ['K1ABC', 'K1ABC/P', 'K1ABC/4', 'VE3/K1ABC', '', null]) assert.strictEqual(isSharedCall(c), false, String(c));
});

test('W1AW/2NJ on 40 m is not at the park W1AW/2NJ is spotted at on 20 m, so it is not logged or re-spotted there', () => {
  assert.strictEqual(findHuntedRefs([NJ_SSB], 'W1AW/2NJ', on40), null);
  assert.strictEqual(findHuntedRefs([NJ_SSB], 'W1AW/8OH', on40), null, 'the pota.app report: 26 December, 7074');
  const r = findHuntedRefs([NJ_SSB, spot('W1AW/2NJ', 'US-0001', { frequency: '7074', mode: 'FT8' })], 'W1AW/2NJ', on40);
  assert.deepStrictEqual(r.refs.map((x) => x.ref), ['US-0001'], 'one park, not both');
  const plan = planAutoRespot({ settings: { jtcatAutoRespot: true }, refs: r.refs, spots: [NJ_SSB], callsign: 'W1AW/2NJ', band: '40m', now: NOW });
  assert.strictEqual(plan.pota, 'US-0001');
});

test('the same band in another kind of mode is another station too; a spot with no mode is not judged', () => {
  const ft8 = { ...on40, freqKhz: 14074 };
  assert.strictEqual(findHuntedRefs([NJ_SSB], 'W1AW/2NJ', ft8), null);
  assert.ok(findHuntedRefs([{ ...NJ_SSB, mode: '' }], 'W1AW/2NJ', ft8));
  assert.ok(findHuntedRefs([{ ...NJ_SSB, frequency: '14080', mode: 'FT4' }], 'W1AW/2NJ', ft8));
  assert.strictEqual(findHuntedRefs([NJ_SSB], 'W1AW/2NJ', { mode: 'FT8', now: NOW }), null, 'no band known, no park');
});

test('a two-fer by one W1AW/ operator still logs both parks, and other calls match across bands as before', () => {
  const two = [spot('W1AW/2NJ', 'US-1', { mode: 'FT8' }), spot('W1AW/2NJ', 'US-2', { mode: 'FT8' })];
  assert.strictEqual(findHuntedRefs(two, 'W1AW/2NJ', { ...on40, freqKhz: 14074 }).refs.length, 2);
  assert.ok(findHuntedRefs([{ ...NJ_SSB, callsign: 'K1ABC' }], 'K1ABC', on40));
});

test('every park lookup in main.js says which mode the contact is in', () => {
  const src = readSrc(require('node:path').join(__dirname, '..', 'main.js'));
  const calls = src.match(/HuntedPark\.findHuntedRefs\([\s\S]*?\}\)/g) || [];
  assert.ok(calls.length >= 4);
  for (const c of calls) assert.match(c, /\bmode\b/, c);
});
