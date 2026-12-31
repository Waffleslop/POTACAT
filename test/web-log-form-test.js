#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// Web log form + CW macro {call} (LZ3AW 2026-08-29).
//
// Three defects, all "the form doesn't follow what the operator is doing":
//   1. The log sheet snapshotted the frequency at OPEN and never updated, so
//      a QSO logged after any retune was written on the wrong frequency.
//   2. No date/time at all — invisible, and unusable for a QSO written up
//      later, even though the desktop's log-qso has accepted `qsoAt` since
//      the JS8 logging work.
//   3. {call} in CW macros only ever expanded to the TUNED SPOT. Running a
//      frequency, you answer callers you were never tuned to; N1MM sends
//      what is in the entry field. The desktop had the same hole through a
//      different door: its expander reads the in-window log dialog, and a
//      spot's Log button routes to the POP-OUT (a separate BrowserWindow)
//      whenever it is open — so {call} came out empty there.
// Source-level assertions: this logic lives in renderers that cannot be
// require()'d (no Node in the renderer; remote.js is inlined at serve time).
// Run: node test/web-log-form-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}

const P = (...f) => path.join(__dirname, '..', ...f);
const REMOTE = readSrc(P('renderer', 'remote.js'));
const REMOTE_HTML = readSrc(P('renderer', 'remote.html'));
const APP = readSrc(P('renderer', 'app.js'));
const REMOTE_CSS = readSrc(P('renderer', 'remote.css'));
const PRELOAD = readSrc(P('preload.js'));
const PRELOAD_POPOUT = readSrc(P('preload-log-popout.js'));
const POPOUT_JS = readSrc(P('renderer', 'log-popout.js'));
const MAIN = readSrc(P('main.js'));

// --- 1. The open log sheet follows the radio -------------------------------

test('the open log sheet re-reads the radio frequency on status pushes', () => {
  assert.ok(/function logSheetFollowRadio\(\)/.test(REMOTE), 'no follow function');
  // It must be DRIVEN — a helper nobody calls is the same bug.
  const inStatus = REMOTE.indexOf('currentFreqKhz = s.freq / 1000;');
  assert.notStrictEqual(inStatus, -1, 'status handler moved');
  const window = REMOTE.slice(inStatus, inStatus + 400);
  assert.ok(/logSheetFollowRadio\(\)/.test(window), 'follow not called from the status push');
});

test('a frequency the operator typed is never overwritten', () => {
  assert.ok(/logFreqDirty = true;/.test(REMOTE), 'no dirty flag on input');
  assert.ok(/if \(!logFreqDirty && currentFreqKhz\)/.test(REMOTE), 'follow ignores the dirty flag');
});

test("a spot's prefilled frequency counts as the operator's choice", () => {
  // Opening from a spot must keep the SPOT's frequency, not snap to the dial.
  assert.ok(/logFreqDirty = !!p\.freqKhz;/.test(REMOTE), 'prefill does not protect the spot frequency');
});

// --- 2. Visible, editable UTC date/time ------------------------------------

test('the form has UTC date and time inputs', () => {
  assert.ok(/id="log-date"/.test(REMOTE_HTML), 'no date input');
  assert.ok(/id="log-time"/.test(REMOTE_HTML), 'no time input');
  assert.ok(/type="date"/.test(REMOTE_HTML) && /type="time"/.test(REMOTE_HTML), 'wrong input types');
});

test('date/time track the clock until touched, then stop', () => {
  assert.ok(/logTimeDirty = true;/.test(REMOTE), 'no dirty flag');
  assert.ok(/if \(!logTimeDirty\) logStampNow\(\);/.test(REMOTE), 'clock overwrites an edited time');
});

test('an edited time is SENT as qsoAt (the exchange time, not the tap time)', () => {
  assert.ok(/function logQsoAt\(\)/.test(REMOTE), 'no qsoAt builder');
  assert.ok(/if \(qsoAt\) baseData\.qsoAt = qsoAt;/.test(REMOTE), 'qsoAt never reaches the payload');
  // And the desktop must still accept it.
  assert.ok(/const at = Number\(data\.qsoAt\);/.test(MAIN), 'desktop no longer honours qsoAt');
});

test('qsoAt is parsed as UTC, not local time', () => {
  // A Z-less Date.parse of "YYYY-MM-DDTHH:MM" is LOCAL — that would log every
  // QSO off by the operator's UTC offset, which is worse than no field.
  assert.ok(/Date\.parse\(logDate\.value \+ 'T' \+ logTime\.value \+ ':00Z'\)/.test(REMOTE),
    'date/time parsed without an explicit Z');
});

// --- 3. {call} follows the callsign being worked ---------------------------

test('web {call} prefers a typed callsign over the tuned spot', () => {
  assert.ok(/function macroCallsign\(\)/.test(REMOTE), 'no macroCallsign helper');
  // sendCwText expands through lib/cw-remote-expand.js expandForCall, with
  // the call from macroCallsign() (#524: name and state follow that call).
  const i = REMOTE.indexOf('function sendCwText(text)');
  assert.notStrictEqual(i, -1);
  const body = REMOTE.slice(i, REMOTE.indexOf('\n  }\n', i));
  assert.ok(/var call = macroCallsign\(\);/.test(body) && /CwRemoteExpand\.expandForCall\(text, call,/.test(body),
    '{call} still expands straight from tunedCallsign');
});

test('web PSK $CALL falls back to the log field too', () => {
  const i = REMOTE.indexOf('function pskSubstituteMacro');
  assert.notStrictEqual(i, -1);
  assert.ok(/logCall && logCall\.value/.test(REMOTE.slice(i, i + 500)), 'PSK ignores the log field');
});

test('the Log POP-OUT reports its callsign to the main window', () => {
  // Separate BrowserWindow: the desktop expander cannot read its DOM, so the
  // value has to travel preload -> main -> renderer.
  assert.ok(/reportCallsign:/.test(PRELOAD_POPOUT), 'popout preload exposes nothing');
  assert.ok(/window\.api\.reportCallsign/.test(POPOUT_JS), 'popout never reports');
  assert.ok(/ipcMain\.on\('log-popout-callsign'/.test(MAIN), 'main does not relay');
  assert.ok(/onLogPopoutCallsign:/.test(PRELOAD), 'main preload exposes no listener');
});

// Since 2026-09-18 (LZ3AW #13) main merges EVERY call field on every surface
// (lib/typed-call.js: the most recently changed non-empty one wins) and
// relays the winner on 'log-popout-callsign'; the desktop's own fields report
// there too, so the relayed value comes first and the live local read is the
// offline fallback ahead of the tuned spot.
test('desktop {call} prefers the merged winner, then its own live fields, then the tuned spot', () => {
  const i = APP.indexOf('function expandDesktopCwMacros');
  assert.notStrictEqual(i, -1);
  const body = APP.slice(i, i + 1200);
  assert.ok(/const call = _logPopoutCallsign \|\| live/.test(body), 'merged winner not first in the chain');
  assert.ok(/lastTunedSpot \? lastTunedSpot\.callsign/.test(body), 'lost the tuned-spot fallback');
});

// --- 4. The meter strip must never clip a meter off-screen ----------------
// LZ3AW's phone screenshot (2026-08-29): five meters at ~150px each in one
// non-wrapping flex row. ALC ran off the right edge and PWR / TX audio were
// unreachable, so a mobile operator could never see the power meter at all —
// including the one just fixed to read real forward power.
test('the meter strip wraps instead of clipping', () => {
  const at = REMOTE_CSS.indexOf('.echo-meter-strip {');
  assert.notStrictEqual(at, -1, 'meter strip CSS moved');
  const rule = REMOTE_CSS.slice(at, REMOTE_CSS.indexOf('}', at));
  assert.ok(/flex-wrap:\s*wrap/.test(rule), 'strip cannot wrap — meters will clip');
});

test('a meter breaks as ONE unit (label + bar + value)', () => {
  // A wrap that separates "SWR:" from its bar is worse than the overflow.
  assert.ok(/\.em-group\s*\{[^}]*white-space:\s*nowrap/.test(REMOTE_CSS), 'em-group can split');
  // "em-group hidden" counts: the TX audio group starts hidden (LZ3AW round 11),
  // and the supply voltage (#763), which is a value without a bar.
  const groups = (REMOTE_HTML.match(/class="em-group( hidden)?"/g) || []).length;
  assert.strictEqual(groups, 6, 'expected 6 grouped meters, found ' + groups);
});

test('every meter canvas still lives inside a group', () => {
  for (const id of ['echo-smeter-bar', 'echo-swr-bar', 'echo-alc-bar', 'echo-pwr-bar', 'echo-tx-bar']) {
    const at = REMOTE_HTML.indexOf('id="' + id + '"');
    assert.notStrictEqual(at, -1, 'missing canvas ' + id);
    const open = REMOTE_HTML.lastIndexOf('em-group', at);
    const shut = REMOTE_HTML.lastIndexOf('</span></span>', at);
    assert.ok(open !== -1 && open > shut, id + ' is outside any em-group');
  }
});

test('narrow-viewport rules keep the S/M/L text-size multiplier', () => {
  // Android's display-size slider shrinks the CSS viewport, so the narrow
  // rules fire exactly when someone has made text bigger on purpose. A bare
  // px font-size there would silently cancel the text-size control that was
  // built for this same operator (LZ3AW item 10, round 1).
  const at = REMOTE_CSS.indexOf('@media (max-width: 480px)');
  assert.notStrictEqual(at, -1, 'narrow-phone media query missing');
  const block = REMOTE_CSS.slice(at, REMOTE_CSS.indexOf('}', REMOTE_CSS.indexOf('.em-val', at)));
  const freq = block.match(/#freq-display\s*\{[^}]*\}/);
  assert.ok(freq, 'no #freq-display rule in the narrow block');
  assert.ok(/var\(--ui-scale\)/.test(freq[0]),
    'narrow #freq-display drops --ui-scale: ' + freq[0]);
});

test('tab labels shrink on narrow viewports instead of colliding', () => {
  assert.ok(/@media \(max-width: 400px\)/.test(REMOTE_CSS), 'no 400px tab rule');
  assert.ok(/#tab-bar \.tab \{[^}]*text-overflow:\s*ellipsis/.test(REMOTE_CSS),
    'a too-long tab label can still overlap its neighbour');
});

test('status-bar badges are not allowed to shrink into truncation', () => {
  // His mode badge rendered as a bare "C" because .status-left clips.
  assert.ok(/#mode-badge,\s*#solar-pills,\s*#freq-other-display\s*\{[^}]*flex-shrink:\s*0/.test(REMOTE_CSS),
    'badges can still be squeezed and clipped');
  assert.ok(/@media \(max-width: 480px\)/.test(REMOTE_CSS), 'no narrow-phone rules');
});
// KW4FM: in the ECHOCAT app a signal report field has both digits selected on
// focus, so typing replaces "59"; on the web they were not.
test('every web signal-report field selects its whole value on focus', () => {
  const at = REMOTE.indexOf('function isRstField(');
  assert.ok(at > 0, 'no RST focus helper');
  const block = REMOTE.slice(at, at + 2500);
  assert.ok(block.includes('rst-(sent|rcvd)$/'), 'id match covers lt-/ql-/log- rst fields');
  assert.ok(block.includes("'RST_SENT'") && block.includes("'RST_RCVD'"), 'logbook editor data-field inputs covered');
  assert.ok(block.includes("document.addEventListener('focusin'"), 'one delegated listener (fields rendered later are covered)');
  assert.ok(block.includes('setSelectionRange(0, el.value.length)'), 'deferred selection for iOS Safari');
  for (const id of ['lt-rst-sent', 'lt-rst-rcvd', 'ql-rst-sent', 'ql-rst-rcvd', 'log-rst-sent', 'log-rst-rcvd']) {
    assert.ok(REMOTE_HTML.includes(`id="${id}"`), `${id} still exists`);
  }
});
// KW4FM: "Could it move from report sent to report received automatically
// like POTACAT" — the desktop's setupRstAutoAdvance.
test('typing a full report in RST Sent moves to RST Rcvd, on every web log form', () => {
  const at = REMOTE.indexOf("/^(lt|ql|log)-rst-sent$/");
  assert.ok(at > 0, 'no auto-advance for the three forms');
  const block = REMOTE.slice(at - 200, at + 800);
  assert.ok(block.includes("inputType.startsWith('insert')"), 'deleting never jumps');
  assert.ok(block.includes("/^(SSB|USB|LSB|AM|FM)/.test(mode) ? 2 : 3"), '2 on phone modes, 3 on CW/digital (desktop rule)');
  assert.ok(block.includes("-rst-rcvd'"), 'focus moves to the matching Rcvd field');
  for (const p of ['lt', 'ql', 'log']) {
    assert.ok(REMOTE_HTML.includes(`id="${p}-mode"`), `${p}-mode exists`);
  }
});
console.log(`\nWeb log form / {call}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
