#!/usr/bin/env node
'use strict';
// The daily streak in the real main window, all six themes: the number beside TODAY, its block in the Today panel, the
// question about reminders and the switches in Settings (test/layout/streak-harness.js).
// Needs Electron; CI's layout-tests job runs it with LAYOUT_REQUIRED=1.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const required = process.env.LAYOUT_REQUIRED === '1';
let electronPath = null;
try { electronPath = require('electron'); } catch { electronPath = null; }
let d = null, skip = '';
if (!electronPath || typeof electronPath !== 'string' || !fs.existsSync(electronPath)) skip = 'Electron binary not installed';
else {
  const env = { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  const res = spawnSync(electronPath, [path.join(__dirname, 'layout', 'streak-harness.js'), '--no-sandbox'], { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 90000, env, maxBuffer: 1 << 26 });
  const lines = String(res.stdout || '').split(/\r?\n/);
  const line = lines.find((l) => l.startsWith('STREAK_JSON:'));
  if (line) d = JSON.parse(line.slice('STREAK_JSON:'.length));
  else skip = (lines.find((l) => l.startsWith('STREAK_ERROR:')) || ('no result; exit ' + res.status + ' ' + String(res.stderr || '').slice(-400))).trim();
}
if (!d) {
  console.log((required ? 'FAIL' : 'SKIP') + ': not rendered: ' + skip);
  process.exit(required ? 1 : 0);
}

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}
const look = (s) => (s.shown ? s.text + (s.waiting ? ' dimmed' : '') : 'hidden');

test('it shows from two days, dimmed until today has a contact, right of TODAY on the same line', () => {
  assert.strictEqual(d.before.shown, false, 'not before the log has loaded');
  assert.deepStrictEqual(Object.fromEntries(Object.entries(d.states).map(([k, s]) => [k, look(s)])),
    { '.': 'hidden', x: 'hidden', xx: '2', 'xx.': '2 dimmed', 'xxxxx.xxxxxxx': '12', 'xxx...': 'hidden', long: '1200' });
  for (const [k, s] of Object.entries(d.states)) if (s.shown) assert.ok(s.gap >= 0 && s.gap <= 20 && s.level < 1, `${k}: ${s.gap} px away, ${s.level} px off the line`);
  assert.strictEqual(d.states['xx.'].title, '2 days in a row with a contact, UTC. Best 2. Today is still open.');
});
test('the panel says current and best, the forgiven day and what a contact today does', () => {
  const p = d.themes['potacat-dark'].panel;
  assert.ok(p.shown && p.left >= 0 && p.right <= 1400);
  assert.deepStrictEqual([p.now, p.best], ['11 days in a row', 'Best 11']);
  assert.strictEqual(p.notes[0], 'A contact today makes it 12.');
  assert.match(p.notes[1], /^\d+ \w+ \d+ was missed and forgiven\.$/);
});
test('it asks once about reminders, in the app; yes and no are saved and nothing else is', () => {
  assert.deepStrictEqual(d.themes['potacat-dark'].panel.buttons, ['Yes, remind me', 'No thanks']);
  assert.match(d.panels.phone.ask, /^ECHOCAT on your phone can remind you each day\. Remind you on this computer too\?/);
  assert.match(d.answered, /^Reminders are on\. Settings > Display/);
  assert.deepStrictEqual(d.saved, [{ streakReminders: true }, { streakReminders: true, streakRemindHere: true }, { streakReminders: false }]);
});
test('switched off: no number and no block in the panel', () => {
  assert.strictEqual(d.panels.off.now, undefined);
  assert.strictEqual(d.hidden.shown, false);
  assert.strictEqual(d.closed, true, 'Escape closes the panel opened from the streak');
});
test('Settings: the streak is on and reminders off to begin with; a Save writes a reminder box only when it was changed', () => {
  assert.deepStrictEqual(d.form, {
    untouched: { showStreak: true }, yes: { showStreak: true, streakReminders: true },
    off: { showStreak: true, streakReminders: false }, hidden: { showStreak: false },
  });
  assert.deepStrictEqual(d.dialog, [true, true, false], 'the real Settings window shows what is saved');
  assert.deepStrictEqual([d.dialogSave, d.wrote], ['saved', { showStreak: true, streakReminders: false }], 'and its Save writes what was changed');
});
test('with TODAY switched off, the panel opened from the streak stays open and follows the log', () => {
  assert.deepStrictEqual(d.todayOff, { open: '2 days in a row', then: '3 days in a row' });
});

function luminance(rgb) {
  const [r, g, b] = rgb.match(/[\d.]+/g).map(Number).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
test('everything reads in all six themes, the dimmed number too (4.5 to 1 or better)', () => {
  assert.strictEqual(Object.keys(d.themes).length, 6);
  for (const [id, t] of Object.entries(d.themes)) {
    for (const [what, fg, bg] of [['dimmed', t.waiting.colour, t.waiting.header], ['number', t.done.colour, t.done.header], ...t.panel.colours.map((c) => ['panel', c, t.panel.back])]) {
      assert.ok(contrast(fg, bg) >= 4.5, `${id} ${what}: ${fg} on ${bg} is ${contrast(fg, bg).toFixed(1)}`);
    }
    assert.notStrictEqual(t.waiting.colour, t.done.colour, `${id}: dimmed looks different`);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
