#!/usr/bin/env node
'use strict';
// Mirror shack settings: a desktop driving a remote shack can opt in per
// shack to overlay the shack's Custom CAT / CW macros / watchlist / display
// prefs (already sent in auth-ok + settings-update) while connected, the
// way ECHOCAT does. Local settings file never takes mirrored values.
// Run: node test/remote-settings-mirror-test.js
const assert = require('assert');
const M = require('../lib/remote-settings-mirror');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
}

const blob = {
  customCatButtons: [{ label: 'Split', type: 'toggle', on: 'FT3;', off: 'FT2;' }],
  remoteCwMacros: ['CQ', '599'],
  remoteCwBanks: { run: ['CQ POTA'], sp: ['599 TU'], esm: true },
  watchlist: 'K3SBP',
  watchlistGroups: [{ name: 'g', calls: ['W5XY'] }],
  licenseClass: 'extra',
  hideOutOfBand: true,
  cwFilterWidth: 500,
  ssbFilterWidth: 2400,
  digitalFilterWidth: 3000,
  enableSplit: true,
  // Machine-local / secret fields must never cross, even if a future
  // shack put them in the blob.
  remoteShackAudio: { output: 'Speakers' },
  deviceToken: 'secret',
  myCallsign: 'W5XY',
};

test('overlay maps the whitelist and nothing else', () => {
  const o = M.overlayFromBlob(blob);
  assert.deepStrictEqual(Object.keys(o).sort(), [
    'customCatButtons', 'cwEsmEnabled', 'cwFilterWidth', 'cwMacros',
    'cwMacrosRun', 'digitalFilterWidth', 'enableSplit', 'hideOutOfBand',
    'licenseClass', 'ssbFilterWidth', 'watchlist', 'watchlistGroups',
  ]);
  assert.deepStrictEqual(o.cwMacros, ['599 TU'], 'bank sp wins over legacy remoteCwMacros');
  assert.deepStrictEqual(o.cwMacrosRun, ['CQ POTA']);
});

test('apply swaps in place, restore returns local values', () => {
  const settings = { customCatButtons: [{ label: 'Mine' }], watchlist: 'LOCAL', licenseClass: 'general' };
  const { backup, changed } = M.applyMirror(settings, blob);
  assert.strictEqual(settings.customCatButtons[0].label, 'Split');
  assert.strictEqual(settings.watchlist, 'K3SBP');
  assert.ok(changed.includes('customCatButtons'));
  M.restoreMirror(settings, backup);
  assert.strictEqual(settings.customCatButtons[0].label, 'Mine');
  assert.strictEqual(settings.watchlist, 'LOCAL');
  assert.strictEqual(settings.licenseClass, 'general');
  assert.ok(!('cwMacrosRun' in settings), 'keys absent locally are removed again');
});

test('live update re-apply keeps the original local backup', () => {
  const settings = { watchlist: 'LOCAL' };
  const first = M.applyMirror(settings, blob);
  const second = M.applyMirror(settings, { ...blob, watchlist: 'NEW' }, first.backup);
  assert.strictEqual(settings.watchlist, 'NEW');
  M.restoreMirror(settings, second.backup);
  assert.strictEqual(settings.watchlist, 'LOCAL', 'mirrored value never becomes the local backup');
});

test('settingsForSave strips the overlay', () => {
  const settings = { watchlist: 'LOCAL', other: 1 };
  const { backup } = M.applyMirror(settings, blob);
  const out = M.settingsForSave(settings, backup);
  assert.strictEqual(out.watchlist, 'LOCAL');
  assert.strictEqual(out.other, 1);
  assert.ok(!('customCatButtons' in out));
  assert.strictEqual(settings.watchlist, 'K3SBP', 'in-memory overlay untouched');
});

test('opt-in: explicit choice wins, Guest Pass never, account-linked defaults on', () => {
  assert.strictEqual(M.mirrorAllowed({ mirrorSettings: true }), true);
  assert.strictEqual(M.mirrorAllowed({}), false);
  assert.strictEqual(M.mirrorAllowed({ kind: 'pass', mirrorSettings: true }), false);
  assert.strictEqual(M.mirrorDefault({ accountLinked: true }), true);
  assert.strictEqual(M.mirrorDefault({ trust: 'account' }), true);
  assert.strictEqual(M.mirrorDefault({ accountLinked: true, mirrorSettings: false }), false);
  assert.strictEqual(M.mirrorDefault({ kind: 'pass', accountLinked: true }), false);
  assert.strictEqual(M.mirrorDefault({}), false);
});

test('empty or missing blob is a no-op', () => {
  const settings = { watchlist: 'LOCAL' };
  const { backup, changed } = M.applyMirror(settings, null);
  assert.deepStrictEqual(changed, []);
  assert.deepStrictEqual(backup, {});
  assert.strictEqual(settings.watchlist, 'LOCAL');
});

test('writeback: edited Custom CAT and CW macros produce C2S messages', () => {
  const settings = { customCatButtons: [{ label: 'Mine' }], cwMacros: ['CQ'] };
  const { backup } = M.applyMirror(settings, blob);
  const msgs = M.applyWriteback(settings, {
    customCatButtons: [{ label: 'Split', type: 'toggle', on: 'FT3;', off: 'FT2;' }, { label: 'Moni', command: 'ML0000;' }],
    cwMacros: ['CQ POTA', '599 TU'],
  });
  assert.deepStrictEqual(msgs.map(m => m.type), ['save-custom-cat-buttons', 'save-cw-macros']);
  assert.strictEqual(msgs[0].buttons.length, 2);
  assert.deepStrictEqual(msgs[1].macros, ['CQ POTA', '599 TU']);
  assert.strictEqual(settings.customCatButtons[1].label, 'Moni', 'optimistic overlay');
  assert.deepStrictEqual(settings.cwMacros, ['CQ POTA', '599 TU']);
  M.restoreMirror(settings, backup);
  assert.deepStrictEqual(settings.customCatButtons, [{ label: 'Mine' }], 'local backup untouched by writeback');
  assert.deepStrictEqual(settings.cwMacros, ['CQ']);
});

test('writeback: unchanged values and non-writeback keys send nothing', () => {
  const settings = {};
  M.applyMirror(settings, blob);
  // A whole-Settings save carrying the shack's own values back, plus
  // watchlist / Run-bank edits (no C2S setter), must not write back.
  const msgs = M.applyWriteback(settings, {
    customCatButtons: JSON.parse(JSON.stringify(settings.customCatButtons)),
    cwMacros: JSON.parse(JSON.stringify(settings.cwMacros)),
    cwMacrosRun: ['EDITED RUN'],
    watchlist: 'EDITED',
  });
  assert.deepStrictEqual(msgs, []);
  assert.deepStrictEqual(M.writebackMessages(null, settings), []);
  assert.deepStrictEqual(M.writebackMessages({ customCatButtons: 'nope' }, settings), []);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
