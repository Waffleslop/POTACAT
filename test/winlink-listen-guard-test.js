#!/usr/bin/env node
'use strict';
// Pat listens only from the listening policy path (Casey 2026-12-08: "allow
// listen" for the per-rig setting "Answer Winlink calls when idle", off by
// default). Every other Pat POTACAT starts is a client. Source guards:
//   - the --listen flag is written in exactly one place,
//     lib/winlink-auto-control.js patListenArgs, behind the 97.221 check;
//   - main.js calls patListenArgs only from winlinkListenPat, which builds the
//     grant from the legal check first;
//   - spawnPat gets listen arguments only from winlinkRestartPat, and
//     winlinkRestartPat gets them only from winlinkListenPat;
//   - Pat's config always says listen: [] (and schedule: {});
//   - the listener's own PTT is not the operator, every other key-down is.
// Run: node test/winlink-listen-guard-test.js

const { readSrc } = require('./_src');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (f) => readSrc(path.join(ROOT, f));
const main = read('main.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message || e)); }
}
function fnBody(src, name) {
  const i = src.search(new RegExp(`(async )?function ${name}\\(`));
  assert.ok(i >= 0, `${name} exists`);
  let depth = 0, j = src.indexOf(') {', i) + 2;
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}' && --depth === 0) return src.slice(i, k + 1);
  }
  throw new Error(`${name}: unbalanced`);
}
/** Code without comments (good enough for these files: no '//' inside strings that matter here). */
function code(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/(^|[^:'"`])\/\/.*$/, '$1')).join('\n');
}
/** The name of the function a source offset sits in. */
function enclosingFn(src, at) {
  const re = /(?:async )?function (\w+)\(/g;
  let m, name = null;
  while ((m = re.exec(src)) && m.index < at) name = m[1];
  return name;
}
function jsFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/node_modules|_native|vendor/.test(e.name)) out.push(...jsFiles(rel)); }
    else if (e.name.endsWith('.js')) out.push(rel);
  }
  return out;
}

test('--listen is written only in lib/winlink-auto-control.js', () => {
  const files = ['main.js', ...fs.readdirSync(ROOT).filter((f) => /^preload.*\.js$/.test(f)), ...jsFiles('lib'), ...jsFiles('renderer')];
  const hits = [];
  for (const f of files) {
    const c = code(read(f));
    if (/['"`]--listen['"`]|['"`]-l['"`]\s*,\s*['"`]ardop/.test(c)) hits.push(f.replace(/\\/g, '/'));
  }
  assert.deepStrictEqual(hits, ['lib/winlink-auto-control.js']);
});

test('patListenArgs adds --listen only for a grant that passes the 97.221 check again', () => {
  const A = require('../lib/winlink-auto-control');
  const base = ['--config', 'c', 'http'];
  assert.strictEqual(A.patListenArgs(base, null), null);
  assert.strictEqual(A.patListenArgs(base, { granted: true, dialKhz: 5357, bwHz: 500, licenseClass: 'us_extra' }), null, '60 m');
  assert.strictEqual(A.patListenArgs(base, { granted: true, dialKhz: 14140, bwHz: 2000, licenseClass: 'us_extra' }), null, 'wide outside a segment');
  const g = A.listenGrant({ dialKhz: 14105, bwHz: 2000, licenseClass: 'us_extra' });
  assert.deepStrictEqual(A.patListenArgs(base, g), ['--config', 'c', '--listen', 'ardop', 'http']);
});

test('main.js asks for listen arguments only in winlinkListenPat, from the legal grant', () => {
  const c = code(main);
  const calls = [...c.matchAll(/WinlinkAutoControl\.patListenArgs\(/g)].map((m) => enclosingFn(c, m.index));
  assert.deepStrictEqual(calls, ['winlinkListenPat']);
  const body = fnBody(c, 'winlinkListenPat');
  assert.ok(/WinlinkAutoControl\.listenGrant\(\{ dialKhz: cfg\.dialKhz, bwHz: cfg\.bwHz, licenseClass: settings\.licenseClass \}\)/.test(body), 'the grant comes from the legal check on the running channel');
  assert.ok(/if \(!on\) return winlinkRestartPat\('[^']*'\);/.test(body), 'off: a plain restart, no listen arguments');
});

test('spawnPat gets listen arguments only from winlinkRestartPat, and that only from winlinkListenPat', () => {
  const c = code(main);
  const withArgs = [...c.matchAll(/spawnPat\(([^)]+)\)/g)].filter((m) => !/^\s*$/.test(m[1]));
  const where = withArgs.map((m) => `${enclosingFn(c, m.index)}:${m[1].trim()}`).filter((s) => !/^spawnPat:/.test(s));
  assert.deepStrictEqual(where, ['winlinkRestartPat:listenArgs']);
  const restarts = [...c.matchAll(/winlinkRestartPat\(([^;]*)\);?/g)].filter((m) => /listenArgs/.test(m[1]));
  const by = restarts.map((m) => enclosingFn(c, m.index)).filter((n) => n !== 'winlinkRestartPat');
  assert.deepStrictEqual(by, ['winlinkListenPat']);
  // The client start (connectWinlink) and a plain restart never pass any.
  assert.ok(/await spawnPat\(\);/.test(fnBody(c, 'connectWinlink')));
  // spawnPat's own default is the client builder.
  assert.ok(/const args = listenArgs \|\| WinlinkPat\.buildPatArgs\(/.test(fnBody(c, 'spawnPat')));
});

test('Pat\'s config always says listen: [] and schedule: {}', () => {
  const W = require('../lib/winlink-pat');
  for (const o of [{ mycall: 'K3SBP', httpPort: 1 }, { mycall: 'K3SBP', httpPort: 1, shimPort: 2, transport: { ardopBw: 2000 } }]) {
    const cfg = W.buildPatConfig(o);
    assert.deepStrictEqual(cfg.listen, []);
    assert.deepStrictEqual(cfg.schedule, {});
  }
  // Nothing else writes a listen list into a Pat config.
  for (const f of ['main.js', ...jsFiles('lib')]) {
    const c = code(read(f));
    assert.ok(!/\blisten\s*:\s*\[\s*['"`]/.test(c), f + ': a non-empty listen list');
    assert.ok(!/\.listen\s*=\s*\[/.test(c), f + ': a listen list assigned');
  }
});

test('the listening policy starts only from Idle Mode, and only with the setting on', () => {
  const c = code(main);
  const starts = [...c.matchAll(/winlinkListenStartIdle\(\)/g)].map((m) => enclosingFn(c, m.index)).filter((n) => n !== 'winlinkListenStartIdle');
  assert.deepStrictEqual(starts, ['triggerAutoSstv']);
  assert.ok(/if \(winlinkListenSettings\(\)\.on\) \{ winlinkListenStartIdle\(\); return; \}/.test(fnBody(c, 'triggerAutoSstv')));
  const go = [...c.matchAll(/winlinkListenGo\(\)/g)].map((m) => enclosingFn(c, m.index)).filter((n) => n !== 'winlinkListenGo');
  assert.deepStrictEqual(go, ['winlinkListenApply']);
  assert.ok(/legalOk: legal\.ok/.test(fnBody(c, 'winlinkListenStartIdle')), 'the legal check holds it off');
  const L = require('../lib/winlink-idle-listen');
  assert.strictEqual(L.normalizeSettings(undefined).on, false, 'off by default');
});

test('the listener\'s own key-down is not the operator coming back; every other one is', () => {
  const body = fnBody(code(main), 'handleRemotePtt');
  assert.ok(/if \(state && !\(autoIdleWinlinkActive && opts\.txKind === 'winlink'\)\) idleRxOperatorTook\('a transmit started'\);/.test(body));
});

test('the transmit guards reach the listener', () => {
  const c = code(main);
  assert.ok(fnBody(c, 'txLimitTrip').includes("stopStationTx('stuck-TX limit', t.message)"));
  assert.ok(fnBody(c, 'stopStationTx').includes('winlinkListenTxFault(message)'));
  assert.ok(/winlinkListenTxFault\('the SWR guard tripped'\)/.test(fnBody(c, 'tripSwrGuard')));
  assert.ok(/winlinkListenTxFault\('the transmitter stayed keyed for 30 s'\)/.test(fnBody(c, 'armWinlinkTxFailsafe')));
  assert.ok(/winlinkListenOverPower\(\)/.test(c), 'the power limit is checked at key-down');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
