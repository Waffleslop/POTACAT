#!/usr/bin/env node
'use strict';
/**
 * A Flex plays a CW text message from its own CWX buffer (`cwx send`), so
 * key-up alone does not stop it. Stop sends `cwx clear` ("Clear the current
 * CWX buffer", Flex's SmartSDR TCP/IP API documentation, cwx page), then
 * key-up and the CW PTT release.
 *
 * Every way of stopping CW reaches SmartSdrClient.cwStop(): the Stop button,
 * the phone's stop and emergency stop, a rig switch, closing, the end of a
 * Guest Pass and an SWR trip.
 *
 * The clear goes out only when this client queued text since the last clear,
 * so CWX run from another program is left alone. `atu clear` is never sent.
 * A fake socket records the commands; no radio is used.
 *
 * Run: node test/flex-cwx-stop-test.js
 */
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const { SmartSdrClient } = require('../lib/smartsdr');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}

/** A connected client on a fake socket; `sent` holds each command without its C<seq>| prefix. */
function flex() {
  const c = new SmartSdrClient();
  const sent = [];
  c._sock = { write: (line) => sent.push(String(line).replace(/^C\d+\|/, '').replace(/\n$/, '')) };
  c.connected = true;
  const log = console.log; console.log = () => {};
  c.quietly = (fn) => { console.log = () => {}; try { return fn(); } finally { console.log = log; } };
  console.log = log;
  return { c, sent };
}
const noStamp = (cmd) => cmd.replace(/ time=0x[0-9A-F]+ index=\d+.*$/, '');

test('Stop after a text message clears the radio\'s CWX buffer, then lets the key go', () => {
  const { c, sent } = flex();
  c.quietly(() => c.sendCwText('CQ TEST'));
  assert.deepStrictEqual(sent, ['cwx send "CQ\x7FTEST"']);
  c.quietly(() => c.cwStop());
  assert.deepStrictEqual(sent.slice(1).map(noStamp), ['cwx clear', 'cw key 0']);
});

test('the clear comes before the key-up, and before the CW PTT release when the paddle held it', () => {
  const { c, sent } = flex();
  c.quietly(() => { c.sendCwText('K'); c._cwPttActive = true; c.cwStop(); });
  assert.deepStrictEqual(sent.slice(1).map(noStamp), ['cwx clear', 'cw key 0', 'cw ptt 0']);
  if (c._cwPttTimer) clearTimeout(c._cwPttTimer);
});

test('several messages queued: one clear', () => {
  const { c, sent } = flex();
  c.quietly(() => { c.sendCwText('A'); c.sendCwText('B'); c.sendCwText('C'); c.cwStop(); });
  assert.strictEqual(sent.filter((s) => s === 'cwx clear').length, 1);
});

test('a second Stop does not clear again', () => {
  const { c, sent } = flex();
  c.quietly(() => { c.sendCwText('A'); c.cwStop(); c.cwStop(); });
  assert.strictEqual(sent.filter((s) => s === 'cwx clear').length, 1);
});

test('text sent after a Stop is cleared by the next Stop', () => {
  const { c, sent } = flex();
  c.quietly(() => { c.sendCwText('A'); c.cwStop(); c.sendCwText('B'); c.cwStop(); });
  assert.strictEqual(sent.filter((s) => s === 'cwx clear').length, 2);
});

test('Stop with nothing of ours queued sends no clear: another program\'s CWX is left alone', () => {
  const { c, sent } = flex();
  c.quietly(() => c.cwStop());
  assert.deepStrictEqual(sent.map(noStamp), ['cw key 0']);
});

test('not connected: nothing is written, and the clear is still owed', () => {
  const { c, sent } = flex();
  c.quietly(() => c.sendCwText('A'));
  c.connected = false;
  c.quietly(() => c.cwStop());
  assert.deepStrictEqual(sent, ['cwx send "A"']);
  c.connected = true;
  c.quietly(() => c.cwStop());
  assert.deepStrictEqual(sent.slice(1).map(noStamp), ['cwx clear', 'cw key 0'], 'the next Stop on a live link clears');
});

test('`atu clear` is never sent to a Flex', () => {
  const { c, sent } = flex();
  c.quietly(() => { c.sendCwText('A'); c.cwStop(); });
  assert.ok(!sent.some((s) => /atu clear/i.test(s)));
  assert.ok(!/atu clear/.test(readSrc(path.join(__dirname, '..', 'lib', 'smartsdr.js')).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '')));
});

// --- every stop route reaches cwStop() ---------------------------------------------
const MAIN = readSrc(path.join(__dirname, '..', 'main.js'));
function fnBody(header) {
  const i = MAIN.indexOf(header);
  assert.ok(i >= 0, 'missing: ' + header);
  let depth = 0;
  for (let k = MAIN.indexOf('{', MAIN.indexOf(')', i)); k < MAIN.length; k++) {
    if (MAIN[k] === '{') depth++;
    else if (MAIN[k] === '}') { depth--; if (depth === 0) return MAIN.slice(i, k + 1); }
  }
  throw new Error('unbalanced: ' + header);
}

test('cancelAllCwSends stops the Flex through cwStop()', () => {
  assert.ok(/if \(smartSdr && smartSdr\.connected\) \{\s*try \{ smartSdr\.cwStop\(\); \} catch \{\}/.test(fnBody('\nfunction cancelAllCwSends(')));
});

test('Stop, the phone\'s stop, a rig switch, closing, a Guest Pass end and an SWR trip all stop CW that way', () => {
  const routes = {
    'the Stop button (cw-stop)': fnBody("ipcMain.on('cw-stop'"),
    'ESC in the CW macro bar (cw-cancel)': fnBody("ipcMain.on('cw-cancel'"),
    'the phone\'s CW Stop': fnBody("remoteServer.on('cw-cancel-text'"),
    'the phone\'s emergency stop': fnBody("remoteServer.on('estop'"),
    'a rig switch': fnBody('\nfunction releaseTxBeforeRigSwitch('),
    'closing (disconnectKeyer)': fnBody('\nfunction disconnectKeyer('),
    'a Guest Pass end': fnBody('\nfunction passLeaseStopTransmitters('),
    'an SWR trip': fnBody('\nfunction tripSwrGuard('),
  };
  for (const [name, body] of Object.entries(routes)) {
    assert.ok(/cancelAllCwSends\(\)|smartSdr\.cwStop\(\)/.test(body), name);
  }
  assert.ok(/disconnectKeyer\(\)/.test(fnBody('\nfunction gracefulCleanup(')), 'closing runs disconnectKeyer');
});

console.log(`\nFlex CW stop: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
