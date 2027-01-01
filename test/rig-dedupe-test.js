'use strict';
const { readSrc } = require('./_src');
// #1236: the startup clean-up removes only exact copies of a rig. Two rigs on
// one connection (an IC-7300 and an IC-7610 behind one DXLab Commander
// address) are both kept, and a removal is logged.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { dedupeRigs, dedupeLogLine } = require('../lib/rig-migration');

const commander = { type: 'rigctldnet', host: '127.0.0.1', port: 50000 };

test('two different rigs on one connection are both kept', () => {
  const rigs = [
    { id: 'a', name: 'IC-7300 DX Commander', model: 'IC-7300', catTarget: { ...commander } },
    { id: 'b', name: 'IC-7610 DX Commander', model: 'IC-7610', catTarget: { ...commander } },
  ];
  const out = dedupeRigs(rigs);
  assert.strictEqual(out.rigs.length, 2);
  assert.strictEqual(out.removed.length, 0);
});

test('an exact copy (all but its id) is removed, whatever its key order', () => {
  const a = { id: 'a', name: 'FT-891', model: 'FT-891', catTarget: { type: 'serial', path: 'COM4', baud: 38400 } };
  const copy = { catTarget: { baud: 38400, path: 'COM4', type: 'serial' }, model: 'FT-891', name: 'FT-891', id: 'z' };
  const out = dedupeRigs([a, copy]);
  assert.deepStrictEqual(out.rigs.map((r) => r.id), ['a']);
  assert.deepStrictEqual(out.removed.map((r) => r.id), ['z']);
  assert.match(dedupeLogLine(copy, 'FT-891'), /Removed a duplicate rig at startup: "FT-891"/);
});

test('one setting different keeps both', () => {
  const a = { id: 'a', name: 'X', catTarget: { ...commander }, txPowerDefault: 10 };
  const b = { id: 'b', name: 'X', catTarget: { ...commander }, txPowerDefault: 100 };
  assert.strictEqual(dedupeRigs([a, b]).rigs.length, 2);
});

test('startup uses dedupeRigs and logs removals, not a catTarget-only key', () => {
  const src = readSrc(path.join(__dirname, '..', 'main.js'));
  const fn = src.slice(src.indexOf('function migrateRigSettings('), src.indexOf('function migrateRigSettings(') + 6000);
  assert.ok(fn.includes('RigMigration.dedupeRigs(s.rigs)'));
  assert.ok(fn.includes('RigMigration.dedupeLogLine('));
  assert.ok(!fn.includes('JSON.stringify(r.catTarget)'), 'no dedupe on the connection alone');
});
