#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// The Flex CW sidetone is muted for CW text only when the text came from an
// ECHOCAT client (lib/cwx-sidetone-mute.js). CW sent on this computer keeps
// it: with Flex Direct the PC audio is the operator's only monitor, and a
// connected but idle phone used to silence every desktop send (2026-12).
// The WinKeyer checkbox still governs only WinKeyer keying.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { shouldMuteFlexSidetoneForCwx, shouldMuteFlexSidetoneForWinKeyer } = require('../lib/cwx-sidetone-mute');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ok  ${name}`);
}

console.log('cwx-sidetone-mute');

// --- the rule ---
test('desktop send keeps the sidetone (ECHOCAT connected or not)', () => {
  assert.strictEqual(shouldMuteFlexSidetoneForCwx({ fromRemote: false, flexUp: true }), false);
  assert.strictEqual(shouldMuteFlexSidetoneForCwx({ flexUp: true }), false);
  assert.strictEqual(shouldMuteFlexSidetoneForCwx(undefined), false);
});
test('ECHOCAT send on a connected Flex mutes', () => {
  assert.strictEqual(shouldMuteFlexSidetoneForCwx({ fromRemote: true, flexUp: true }), true);
});
test('no Flex: nothing to mute', () => {
  assert.strictEqual(shouldMuteFlexSidetoneForCwx({ fromRemote: true, flexUp: false }), false);
});
test('only a real true counts as from ECHOCAT', () => {
  assert.strictEqual(shouldMuteFlexSidetoneForCwx({ fromRemote: 'yes', flexUp: true }), false);
});
test('WinKeyer: mutes only with the box ticked and a Flex up (unchanged)', () => {
  assert.strictEqual(shouldMuteFlexSidetoneForWinKeyer({ settingOn: true, flexUp: true }), true);
  assert.strictEqual(shouldMuteFlexSidetoneForWinKeyer({ settingOn: false, flexUp: true }), false);
  assert.strictEqual(shouldMuteFlexSidetoneForWinKeyer({ settingOn: true, flexUp: false }), false);
  assert.strictEqual(shouldMuteFlexSidetoneForWinKeyer({}), false);
});

// --- the glue in main.js ---
const mainSrc = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} not found in main.js`);
  let i = src.indexOf('{', start);
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(`unbalanced ${name}`);
}

// Run the real _muteFlexCwSidetoneForCwx against a fake Flex and fake timers.
function harness({ sidetoneOn = true, settings = {}, clientConnected = true } = {}) {
  const calls = [];
  const timers = [];
  const env = {
    settings,
    smartSdr: { connected: true, setCwSidetone: (on) => calls.push(on) },
    remoteServer: { hasClient: () => clientConnected },
    detectRigType: () => 'flex',
    broadcastRigState: () => {},
    shouldMuteFlexSidetoneForCwx,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    console: { log: () => {} },
  };
  const body = extractFunction(mainSrc, '_muteFlexCwSidetoneForCwx');
  const factory = new Function(...Object.keys(env), `
    let _currentCwSidetoneState = ${sidetoneOn};
    let _flexCwSidetonePreCwxState = null;
    let _flexCwSidetoneMutedByCwx = false;
    let _flexCwSidetoneCwxRestoreTimer = null;
    ${body}
    return { mute: _muteFlexCwSidetoneForCwx, state: () => _currentCwSidetoneState };
  `);
  const h = factory(...Object.values(env));
  h.calls = calls;
  h.timers = timers;
  return h;
}

test('desktop send with ECHOCAT connected: radio never told to mute', () => {
  const h = harness({ settings: { muteFlexCwSidetoneOnWinKeyer: true }, clientConnected: true });
  h.mute(3000, false);
  assert.deepStrictEqual(h.calls, []);
  assert.strictEqual(h.timers.length, 0);
  assert.strictEqual(h.state(), true);
});
test('desktop send with no ECHOCAT: no mute', () => {
  const h = harness({ clientConnected: false });
  h.mute(3000, false);
  assert.deepStrictEqual(h.calls, []);
});
test('ECHOCAT send: mute, then restore to the earlier state', () => {
  const h = harness({ settings: { muteFlexCwSidetoneOnWinKeyer: false } });
  h.mute(3000, true);
  assert.deepStrictEqual(h.calls, [false]);
  assert.strictEqual(h.timers.length, 1);
  assert.strictEqual(h.timers[0].ms, 3000);
  h.timers[0].fn();
  assert.deepStrictEqual(h.calls, [false, true]);
  assert.strictEqual(h.state(), true);
});
test('ECHOCAT send with the sidetone already off: restored to off', () => {
  const h = harness({ sidetoneOn: false });
  h.mute(2000, true);
  h.timers[0].fn();
  assert.deepStrictEqual(h.calls, [false, false]);
  assert.strictEqual(h.state(), false);
});

test('the CWX mute no longer reads the WinKeyer setting', () => {
  const body = extractFunction(mainSrc, '_muteFlexCwSidetoneForCwx');
  assert.ok(!/muteFlexCwSidetoneOnWinKeyer/.test(body), 'CWX mute must not depend on the WinKeyer checkbox');
});
test('the WinKeyer mute still reads the WinKeyer setting', () => {
  const body = extractFunction(mainSrc, '_maybeMuteFlexCwSidetoneForWinKeyer');
  assert.ok(/shouldMuteFlexSidetoneForWinKeyer\(\{\s*settingOn:\s*settings\.muteFlexCwSidetoneOnWinKeyer/.test(body));
});
test('both cwx send paths pass the origin to the mute', () => {
  const impl = extractFunction(mainSrc, '_sendCwTextToRadioImpl');
  const n = (impl.match(/_muteFlexCwSidetoneForCwx\([^;]*opts && opts\.fromRemote[^;]*\);/g) || []).length;
  assert.strictEqual(n, 2, 'each _muteFlexCwSidetoneForCwx call passes opts.fromRemote');
});
test('ECHOCAT cw-text marks its text fromRemote; desktop IPC marks it not', () => {
  assert.ok(/sendCwTextToRadio\(expandRemoteCwText\(text\), \{ live: !!live, fromRemote: true \}\)/.test(mainSrc));
  const ipc = mainSrc.slice(mainSrc.indexOf("ipcMain.on('send-cw-text'"));
  const handler = ipc.slice(0, ipc.indexOf('});'));
  assert.ok(/sendCwTextToRadio\(text, Object\.assign\(\{\}, opts, \{ fromRemote: false \}\)\)/.test(handler));
});

console.log(`\n${passed} passed`);
