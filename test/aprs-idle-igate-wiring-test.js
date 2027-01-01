#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// APRS phase 4: the APRS idle mode and the iGate, as wired in main.js, the
// Settings window and the APRS window (source-text guards; CRLF and LF both
// pass). The rules themselves are tested in test/aprs-igate-test.js.
// Run: node test/aprs-idle-igate-wiring-test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
const read = (f) => readSrc(path.join(__dirname, '..', f)).replace(/\r\n/g, '\n');
const main = read('main.js');
const html = read('renderer/index.html');
const app = read('renderer/app.js');
const fnBody = (src, name) => {
  const i = src.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name + ' exists');
  const j = src.indexOf('\n}\n', i);
  return src.slice(i, j);
};

test('Idle Mode lists APRS, next to the others, in Settings (the Welcome no longer carries Idle Mode)', () => {
  assert.ok(/IDLE_RX_MODES = \['sstv', 'wspr', 'psk31', 'js8', 'jtty', 'aprs'\]/.test(main));
  const sel = html.slice(html.indexOf('id="set-idle-rx-mode"'), html.indexOf('</select>', html.indexOf('id="set-idle-rx-mode"')));
  assert.ok(/<option value="js8">JS8<\/option>\s*<option value="aprs">APRS<\/option>/.test(sel), 'Settings');
  assert.ok(!/id="welcome-idle-rx-mode"/.test(html), 'Idle Mode left the Welcome (a shorter first run)');
  // load and save keep 'aprs' (every list of idle modes in app.js names it)
  const lists = app.match(/\['wspr', 'psk31', 'js8', 'jtty'[^\]]*\]/g) || [];
  assert.ok(lists.length >= 2, 'idle mode lists found'); // Settings load + save; the Welcome's two left with it
  for (const l of lists) assert.ok(l.includes("'aprs'"), l);
});

test('on idle, APRS starts the window\'s listen path (2 m, else 30 m) without the window', () => {
  const t = fnBody(main, 'triggerAutoSstv');
  const i = t.indexOf("idleMode === 'aprs'");
  assert.ok(i > 0 && i < t.indexOf("idleMode === 'js8'"), 'an APRS branch');
  const branch = t.slice(i, t.indexOf('return;', i));
  assert.ok(/autoIdleAprsActive = true/.test(branch));
  assert.ok(/autoIdleAprsOwnsListen = !aprsListen\.on/.test(branch), 'the operator\'s own switch stays theirs');
  assert.ok(/aprsListenSet\(true\)/.test(branch));
  // the band choice is the listen path's (AprsListen.chooseBand): one rule for both
  assert.ok(/aprsListen\.band = AprsListen\.chooseBand\(bands, aprsListen\.bandWanted\)/.test(fnBody(main, 'aprsListenStart')));
});

test('any radio use ends it at once and the radio goes back, as the other idle modes', () => {
  // Answering Winlink calls when idle routes through its own rules first (a call may finish); every other idle mode is cancelled.
  assert.ok(/if \(autoSstvActive && !\(opts && opts\.selfDriven\)\) \{\s*(\/\/[^\n]*\n\s*)?if \(autoIdleWinlinkActive && _wlListen\) winlinkListenOperator\([^;]*\);\s*else cancelAutoSstv\(\{ operatorTook: opts && opts\.operatorTook \}\);/.test(fnBody(main, 'markUserActive')));
  const c = fnBody(main, 'cancelAutoSstv');
  const i = c.indexOf('if (autoIdleAprsActive)');
  assert.ok(i > 0, 'an APRS teardown');
  const branch = c.slice(i, c.indexOf('return;', i));
  assert.ok(/if \(owned\) aprsListenStop\(/.test(branch), 'listening stops');
  // aprsListenStop sends the radio back (lib/aprs-radio-return.js)
  assert.ok(/aprsReturn\.end\(_currentFreqHz\)/.test(fnBody(main, 'aprsListenStop')));
  // starting JTCAT ends it too (it is not an engine idle mode)
  assert.ok(/if \(autoSstvActive && !autoIdleJtcatActive && !autoIdleJs8Active\) cancelAutoSstv\(\{ operatorTook: 'JTCAT started' \}\);/.test(main));
  // the switch and the band chips in the window are the operator
  assert.ok(/ipcMain\.on\('aprs-listen-set', \(_e, on\) => \{ markUserActive\(\); aprsListenSet/.test(main));
  assert.ok(/ipcMain\.on\('aprs-listen-band', \(_e, band\) => \{ markUserActive\(\);/.test(main));
});

test('the SSTV day/night band switch never retunes an APRS idle session', () => {
  assert.ok(/if \(mayRetune && autoSstvActive && !autoIdleJtcatActive && !autoIdleJs8Active && !autoIdleAprsActive\) \{\n\s*const newBand = getSstvAutoFreq\(\);/.test(main));
});

test('closing the APRS window leaves an idle session listening', () => {
  assert.ok(/if \(!\(autoIdleAprsActive && autoIdleAprsOwnsListen\)\) aprsListenStop\('the APRS window closed'\);/.test(main));
});

test('ECHOCAT: an APRS idle session is its own kind, never SSTV or an FT8-engine receive', () => {
  assert.ok(/if \(autoIdleAprsActive\) return 'aprs';/.test(fnBody(main, 'autoRxKind')));
  // jtcat-status.idleRx never names aprs: starting JTCAT ends an APRS idle session first.
  assert.ok(/if \(autoSstvActive && !autoIdleJtcatActive && !autoIdleJs8Active\) cancelAutoSstv\(\{ operatorTook: 'JTCAT started' \}\);/.test(fnBody(main, 'startJtcat')));
});

// Casey 2026-11-20: "iGate should be a setting on the APRS window or APRS Settings, not
// hidden in idle mode." The switch moved to the APRS window's settings panel; Idle Mode
// keeps APRS as a choice and one line that shows the iGate, and Settings' save no longer
// writes aprsIgate (a stale checkbox there could undo a change made in the APRS window).
test('the iGate setting: one switch, in the APRS window, off by default, saved as aprsIgate; Idle Mode shows it', () => {
  const pop = read('renderer/aprs-popout.html');
  assert.ok(/<input type="checkbox" id="aprs-igate-on">Report what I hear to APRS-IS \(iGate\)<\/label>/.test(pop));
  assert.ok(!/id="set-aprs-igate"/.test(html) && /id="idle-aprs-igate-line"/.test(html));
  assert.ok(/<option value="aprs"/.test(html), 'APRS is still an Idle Mode choice');
  assert.ok(!/aprsIgate: document\.getElementById/.test(app));
  assert.ok(/settings\.aprsIgate = on === true;/.test(fnBody(main, 'aprsIgateSetFromWindow')));
  assert.ok(/return settings\.aprsIgate === true && aprsListen\.on/.test(fnBody(main, 'aprsIgateWanted')));
  assert.ok(!/aprsIgate:\s*true/.test(main), 'no default on');
});

test('RF frames reach the iGate; it sends through the one uplink, verified only', () => {
  assert.ok(/aprsIgateOfferRf\(heard\.line\)/.test(fnBody(main, 'aprsOnMonitorFrame')));
  const offer = fnBody(main, 'aprsIgateOfferRf');
  assert.ok(/if \(!aprsIgateWanted\(\) \|\| !aprsUplink\) return;/.test(offer));
  assert.ok(/send: \(l\) => !!\(aprsUplink && aprsUplink\.send\(l\)\)/.test(offer));
});

test('one APRS-IS connection: the JS8 gateway, the iGate and the beacon share it', () => {
  assert.strictEqual((main.match(/new AprsIsClient\(/g) || []).length, 1);
  assert.ok(/aprsUplinkWant\('js8', true\)/.test(main));
  assert.ok(/aprsUplinkWant\('igate', want\)/.test(main));
  assert.ok(!/\baprsGate\b(?!:|Up)/.test(main.replace(/js8AprsGate/g, '')), 'the old JS8-only client is gone');
  // its login is the Settings callsign with -10, refused for a placeholder
  assert.ok(/const login = AprsIgate\.uplinkLogin\(settings\.myCallsign\);/.test(fnBody(main, 'aprsUplinkWant')));
});

test('the dev server override exists only in a dev build; recorded frames never reach the real APRS-IS', () => {
  assert.ok(/if \(app\.isPackaged \|\| !process\.env\.POTACAT_APRS_IS_SERVER\) return null;/.test(main));
  assert.ok(/if \(!app\.isPackaged && process\.env\.POTACAT_APRS_DEV_FRAMES\) return null;/.test(fnBody(main, 'aprsIsServer')));
});

test('small marks, no pop-ups: the APRS window and Settings', () => {
  // The window redesign (2026-11-19): the iGate mark is a line on the APRS-IS card.
  const pop = read('renderer/aprs-popout.html');
  assert.ok(/id="card-is"/.test(pop) && /id="is-lines"/.test(pop));
  assert.ok(/igateLine\(ig\)/.test(read('lib/aprs-window-state.js')));
  assert.ok(/id="idle-aprs-igate-marks"/.test(html));
  const bar = read('renderer/aprs-window.js') + read('lib/aprs-window-state.js');
  assert.ok(!/alert\(|confirm\(|showMessageBox/.test(bar));
  assert.ok(!/showMessageBox|dialog\./.test(fnBody(main, 'aprsIgateOfferRf') + fnBody(main, 'aprsUplinkWant')));
});

test('the JS8 gateway gates only while JS8 itself holds the shared uplink (a Guest Pass drops it)', () => {
  // The uplink is shared with the iGate and the beacon. A Guest Pass lease
  // drops only the 'js8' user, so js8GateAprs must ask for that user, or a
  // guest's JS8 decodes would be gated as the owner while the iGate is up.
  const gate = fnBody(main, 'js8GateAprs');
  assert.ok(/_aprsUplinkUsers\.has\('js8'\)/.test(gate.split('\n').slice(0, 3).join('\n')), 'js8GateAprs checks the js8 user');
  const up = (main.match(/aprsGateUp: [^\n]*/) || [''])[0];
  assert.ok(/_aprsUplinkUsers\.has\('js8'\)/.test(up), 'the JS8 status shows the gate up only for its own use');
});

test('a Guest Pass pauses the iGate (any listening), the status says why, and the pass ending resumes it', () => {
  const on = fnBody(main, 'aprsGuestPassOn');
  assert.ok(/currentPassEnforcement\(\)\.getState\(\)/.test(on) && /currentPassEnforcement: \(\) => passEnforcement,/.test(main));
  assert.ok(/st !== 'idle' && st !== 'ended'/.test(on), 'active, expiring or the owner holding the radio back');
  assert.ok(/!aprsIgatePause\(\)/.test(fnBody(main, 'aprsIgateWanted')), 'not wanted while paused: the uplink is let go');
  assert.ok(/paused: \(\) => aprsIgatePause\(\)/.test(fnBody(main, 'aprsIgateOfferRf')), 'the iGate itself refuses too');
  const st = fnBody(main, 'aprsIgateStatus');
  assert.ok(/paused: pause \? pause\.sentence : ''/.test(st), 'the status carries the sentence');
  const sc = main.slice(main.indexOf("passEnforcement.on('state-change', (state) => {"), main.indexOf("passEnforcement.on('expiring'"));
  assert.ok(/aprsIgateSync\(\); aprsIgatePush\(\);/.test(sc), 'every pass state change re-decides the iGate');
  const bar = read('lib/aprs-window-state.js');
  assert.ok(/if \(ig\.paused\) return ig\.paused;/.test(bar), 'the APRS window shows it (the APRS-IS card)');
  assert.ok(/if \(s\.paused\) return s\.paused/.test(app), 'Settings shows it');
});

console.log(`\nAPRS idle mode and iGate wiring: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
