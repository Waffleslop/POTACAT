#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
/**
 * #1152: on a desktop driving a shack, the shack's dial reached the main, JS8,
 * SSTV and Band Scope windows but not the JTCAT window, so its dial readout
 * (top left) never filled, the off-the-dial warning and the band hint did not
 * work, and only the TX audio offset showed.
 *
 * Run: node test/remote-jtcat-dial-test.js
 */
const assert = require('assert');
const path = require('path');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');

test('the remote snapshot passes the dial and mode to the JTCAT window too', () => {
  const m = main.match(/for \(const w of \[([^\]]*)\]\) \{\n\s*if \(!w \|\| w\.isDestroyed\(\)\) continue;\n\s*if \(typeof snap\.freq === 'number' && snap\.freq > 0\) w\.webContents\.send\('cat-frequency', snap\.freq\);\n\s*if \(snap\.mode\) w\.webContents\.send\('cat-mode', snap\.mode\);/);
  assert.ok(m, 'the remote snapshot fan-out');
  const list = m[1].split(',').map((x) => x.trim());
  assert.ok(list.includes('jtcatPopoutWin'), 'JTCAT window in the list: ' + m[1]);
  for (const w of ['win', 'js8PopoutWin', 'sstvPopoutWin', 'scopePopoutWin']) assert.ok(list.includes(w), w + ' still there');
});
test('the JTCAT window fills its dial readout from cat-frequency', () => {
  const jp = readSrc(path.join(__dirname, '..', 'renderer', 'jtcat-popout.js'));
  assert.ok(/onCatFrequency\(function\(hz\) \{\s*if \(!radioFreqEl/.test(jp));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
