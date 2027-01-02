#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// Radio power on/off at the bottom of the VFO window (KQ5O 2026-10-26: an
// FTDX101MP driven from a laptop over a remote shack had no Power On anywhere —
// the main window's Rig button shows only while CAT answers, and a switched-off
// radio does not answer). Casey: "VFO, at the bottom, where someone can scroll to."
// Run: node test/vfo-power-button-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const html = readSrc(path.join(__dirname, '..', 'renderer', 'vfo-popout.html'));
const main = readSrc(path.join(__dirname, '..', 'main.js'));

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
console.log('VFO window: radio power');
test('the section exists with both buttons', () => {
  assert.ok(/id="sec-power"/.test(html));
  assert.ok(/id="vfo-power-on"/.test(html) && /id="vfo-power-off"/.test(html));
});
test('it moves like the other blocks (last by default)', () => {
  assert.ok(/const LARGE_EL = \{[\s\S]{0,600}power: 'sec-power',/.test(html), 'the block element');
  assert.ok(/const LARGE_SWITCH = \{[\s\S]{0,400}power: null,/.test(html), 'no switch: shown when the radio supports it');
  assert.ok(/function normalizeOrder\(saved\) \{ return VfoLayout\.normalizeLarge\(saved\); \}/.test(html));
  const apply = html.slice(html.indexOf('function applyOrder()'), html.indexOf('function moveOrder('));
  assert.ok(!/sec-power/.test(apply), 'applyOrder no longer pins it to the bottom');
});
test('shown from the model caps, never from the CAT link', () => {
  assert.ok(/power: vfoPowerAvailable\(\)/.test(main), 'vfo-radio-state carries power');
  assert.ok(/function vfoPowerAvailable\(\) \{\s*try \{ return !!getRigCapabilities\(detectRigType\(\)\)\.power;/.test(main));
  // #293: hidden too when neither button shows (off-only radio, Power Off not allowed).
  assert.ok(/if \(s\.power != null\) \{[\s\S]{0,260}const shown = !!s\.power && !\(s\.powerOn === false && s\.powerOff === false\);[\s\S]{0,80}sec\.style\.display = shown \? '' : 'none';\s*sec\.classList\.toggle\('visible', shown\);/.test(html), 'shown with the class a .tool-card needs');
  assert.ok(/\.tool-card \{[^}]*display: none;[\s\S]{0,80}\.tool-card\.visible \{ display: flex; \}/.test(html), 'the stylesheet rule the class answers');
});
test('a radio that does not answer shows dashes, not its last dial', () => {
  assert.ok(/radioLinkUp: vfoRadioLinkUp\(\),/.test(main), 'vfo-radio-state carries the link');
  assert.ok(/function vfoRadioLinkUp\(\) \{\s*if \(isRemoteMode\(\) \|\| sdrListen\.sdrHoldsDial\(\)\) return true;[^\n]*\n\s*return !_catLinkUpKnown \|\| _catLinkUpLast;/.test(main));
  assert.ok(/_catLinkUpLast = linkUp;\s*stationSetupNotify\(\);\s*sendVfoState\(\);/.test(main), 'a link change reaches the window at once');
  // #1100: except while only the SDR is tuned ("Radio off: SDR only"): then the SDR's dial shows.
  assert.ok(/renderFreqDisplay\(radioLinkUp \|\| sdrOnly \? currentFreqHz : 0\);/.test(html));
  assert.ok(/modeBadge\.textContent = !\(radioLinkUp \|\| sdrOnly\) \? '---'/.test(html));
});
test('Power On / Off say what is under way until the link shows it, or that it has not after 20 s', () => {
  assert.ok(/id="vfo-power-status"[^>]*aria-live="polite"/.test(html));
  assert.ok(/say\(want === 'on' \? 'Switching on\\u2026' : 'Switching off\\u2026'\)/.test(html));
  assert.ok(/'No answer from the radio yet' : 'The radio still answers'/.test(html) && /\}, 20000\);/.test(html));
  assert.ok(/if \(window\.vfoPowerLinkChanged\) window\.vfoPowerLinkChanged\(radioLinkUp\);/.test(html));
  assert.ok(/disarm\(\);\s*begin\('off'\);\s*window\.api\.rigControl\(\{ action: 'power-off' \}\);/.test(html), 'only the confirmed second press');
});
test('the buttons go through the one dispatcher; Off asks once', () => {
  assert.ok(/rigControl\(\{ action: 'power-on' \}\)/.test(html));
  assert.ok(/Press again to power off/.test(html));
  assert.ok(/rigControl\(\{ action: 'power-off' \}\)/.test(html));
  assert.ok(!/confirm\(/.test(html.slice(html.indexOf('wirePowerButtons'), html.indexOf('wirePowerButtons') + 1500)), 'no browser dialog');
});
test('remote mode forwards rig-control to the shack', () => {
  assert.ok(/ipcMain\.handle\('rig-control'[\s\S]{0,400}isRemoteMode\(\)[\s\S]{0,300}remoteClient\.sendRaw\(\{ type: 'rig-control', data \}\)/.test(main));
});
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
