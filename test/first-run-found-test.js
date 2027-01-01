#!/usr/bin/env node
'use strict';
// The first run's "which radio" screen with the radio POTACAT found
// (renderer/first-run-radio.js + lib/radio-detect.js), run for real in a
// window with made-up ports (test/layout/found-harness.js): every state, live
// updates that never touch typing or focus, no connection before the press,
// the looking that stops with the screen, and every theme.
// The rules that need no window are in test/radio-detect-test.js and
// test/first-run-radio-test.js.
// Needs Electron; CI's layout-tests job runs it with LAYOUT_REQUIRED=1.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const required = process.env.LAYOUT_REQUIRED === '1';
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

let electronPath = null;
try { electronPath = require('electron'); } catch { electronPath = null; }
let d = null, skip = '';
if (!electronPath || typeof electronPath !== 'string' || !fs.existsSync(electronPath)) {
  skip = 'Electron binary not installed';
} else {
  const res = spawnSync(electronPath, [path.join(__dirname, 'layout', 'found-harness.js'), '--no-sandbox'], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 180000, maxBuffer: 1 << 24, env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
  });
  const lines = String(res.stdout || '').split(/\r?\n/);
  const line = lines.find((l) => l.startsWith('FOUND_JSON:'));
  if (line) d = JSON.parse(line.slice('FOUND_JSON:'.length));
  else skip = (lines.find((l) => l.startsWith('FOUND_ERROR:')) || ('no result; exit ' + res.status + ' ' + String(res.stderr || '').slice(-400))).trim();
}
if (!d) {
  console.log((required ? 'FAIL' : 'SKIP') + ': the found-radio screen was not rendered: ' + skip);
  process.exit(required ? 1 : 0);
}

const titles = (s) => s.cards.map((c) => c.title);
const FOUND = 'Found: Icom IC-7300';

test('nothing found: says so, keeps the list one press away', () => {
  const s = d.live.nothing;
  assert.strictEqual(s.line, 'No radio found yet. Plug in the USB cable and turn the radio on.');
  assert.ok(s.listButton && !s.list && !s.cards.length);
  assert.strictEqual(s.focus, 'welcome-radio-title');
});
test('one radio plugged in appears by itself, with Connect it', () => {
  assert.deepStrictEqual(d.live.one.cards, [{ kind: 'found', title: FOUND, where: 'Plugged in by USB (COM5).', buttons: ['Connect it', 'Not this one'] }]);
  assert.strictEqual(d.live.one.live, 'Found: Icom IC-7300. Plugged in by USB (COM5).', 'a screen reader is told');
  assert.ok(d.live.one.listButton);
});
test('several: one card each, the sure ones first, and the button in use keeps the focus', () => {
  assert.deepStrictEqual(titles(d.live.two), [FOUND, 'Found: FlexRadio FLEX-6600M']);
  assert.deepStrictEqual(titles(d.live.three), [FOUND, 'Found: FlexRadio FLEX-6600M', 'This looks like a Yaesu radio']);
  assert.strictEqual(d.live.two.focus, 'card:' + FOUND + ':Connect it');
  assert.strictEqual(d.live.three.focus, 'card:' + FOUND + ':Connect it');
});
test('unplugged: its card goes; the focus moves only because its button is gone', () => {
  assert.deepStrictEqual(titles(d.live.focusedGone), ['Found: FlexRadio FLEX-6600M', 'This looks like a Yaesu radio']);
  assert.strictEqual(d.live.focusedGone.focus, 'welcome-radio-title');
  assert.deepStrictEqual(d.live.gone.cards, []);
});
test('a port that says nothing about a radio: could be, never found, and no second list button', () => {
  assert.deepStrictEqual(titles(d.live.cable), ['Something that could be a radio is on COM24']);
  assert.deepStrictEqual(d.live.cable.cards[0].buttons, ['Pick my radio', 'Not this one']);
  assert.ok(!d.live.cable.listButton);
});
test('a device name is text, never markup', () => {
  assert.ok(d.live.nasty.cards[0].where.includes('<img src=x'));
  assert.deepStrictEqual([d.live.nasty.imgs, d.live.nasty.xss], [0, 0]);
});
test('looking changes nothing, never twice at once, and ends with the screen', () => {
  assert.deepStrictEqual(d.live.sent, []);
  assert.strictEqual(d.live.most, 1);
  assert.strictEqual(d.live.afterClose, 0, 'closed');
  assert.strictEqual(d.connect.stillLooking, 0, 'on to the check');
  assert.strictEqual(d.pick.stillLooking, 0, 'a model chosen');
});
test('radios coming and going never touch the typing, the caret, the results or their place', () => {
  const { before, after } = d.typing;
  assert.deepStrictEqual([after.search, after.focus, d.typing.caret, after.searchTop], ['ts-5', 'wfr-search', 2, before.searchTop]);
  assert.strictEqual(d.typing.results, 1);
  assert.ok(after.list && !after.cards.length && after.showButton);
  assert.deepStrictEqual(titles(d.typing.shown), [FOUND, 'This looks like a Yaesu radio']);
});
test('Connect it: nothing before the press; then saved, connected once, and the check', () => {
  assert.deepStrictEqual(d.connect.before, []);
  assert.deepStrictEqual(d.connect.calls.map((c) => c[0]), ['saveSettings', 'connectCat', 'saveSettings'], 'two quick presses are one');
  const t = d.connect.calls[1][1];
  assert.deepStrictEqual([t.type, t.path, t.baudRate, t.civAddress, t.civModel], ['icom', 'COM5', 115200, 0x94, 'IC-7300']);
  assert.ok(d.connect.after.check);
});
test('Connect it, a FlexRadio: its model and address', () => {
  assert.deepStrictEqual([d.connectFlex.rig.model, d.connectFlex.rig.flexApiHost], ['FLEX-6600/6600M', '192.168.1.50']);
  assert.ok(d.connectFlex.look.check);
});
test('a save that fails says so and connects nothing', () => {
  assert.strictEqual(d.saveFails.look.setup.error, 'The radio could not be saved: disk full');
  assert.strictEqual(d.saveFails.look.setup.port, 'COM5');
  assert.deepStrictEqual(d.saveFails.connects, []);
});
test('Pick my radio: the list, and the port that was found is chosen for the model', () => {
  assert.deepStrictEqual([d.pick.list.line, d.pick.list.search, d.pick.list.focus], ['The radio you pick will be on COM8.', 'Yaesu', 'wfr-search']);
  assert.deepStrictEqual([d.pick.setup.setup.name, d.pick.setup.setup.port], ['Yaesu FT-710', 'COM8']);
  assert.deepStrictEqual(d.pick.connects, []);
});
test('Not this one: the next best, then none; plugged in again, it is offered again', () => {
  assert.deepStrictEqual(titles(d.notThis.first), [FOUND], 'the plain cable waits while a real radio shows');
  assert.deepStrictEqual(titles(d.notThis.second), ['Something that could be a radio is on COM24']);
  assert.deepStrictEqual(d.notThis.none.cards, []);
  assert.strictEqual(d.notThis.none.focus, 'wfr-open-list');
  assert.deepStrictEqual(titles(d.notThis.again), [FOUND]);
});
test('a radio already set up is not offered as new', () => {
  assert.deepStrictEqual(d.saved.cards, []);
  assert.strictEqual(d.saved.line, 'No other radio found yet. The one on COM5 is already set up.');
});
test('another shack\'s screen: the list only, and nothing is looked for here', () => {
  assert.ok(d.remote.look.list && !d.remote.look.line && !d.remote.look.cards.length);
  assert.strictEqual(d.remote.asked, 0);
});
test('a small window: nothing off the edge', () => {
  assert.deepStrictEqual(d.small.wide, []);
  assert.strictEqual(d.small.cards[0].where, 'Plugged in by USB (/dev/ttyUSB0).');
});
for (const [id, lines] of Object.entries(d.themes)) {
  test(id + ': every line reads (contrast 4.5 or more, 15 px or more)', () => {
    assert.ok(Object.keys(lines).length >= 8);
    for (const [k, v] of Object.entries(lines)) assert.ok(v.ratio >= 4.5 && v.px >= 15, k + ' ' + JSON.stringify(v));
  });
}

console.log(`\nFirst run, found radio: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
