// lib/rig-delete-confirm.js (#1201): deleting a rig asks first, names the rig,
// and Cancel is the safe default.
//
// Run:  node test/rig-delete-confirm-test.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { readSrc } = require('./_src');

let failures = 0;
function test(name, fn) {
  try { fn(); console.log('  ok   ' + name); }
  catch (e) { failures++; console.error('  FAIL ' + name + '\n       ' + (e && e.message)); }
}

const C = require('../lib/rig-delete-confirm');
const root = path.join(__dirname, '..');
const app = readSrc(path.join(root, 'renderer', 'app.js'));
const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');

console.log('rig-delete-confirm');

test('names the rig in the title', () => {
  const d = C.rigDeleteConfirm({ name: 'IC-7300 Shack' }, { description: 'Icom IC-7300 on COM3' });
  assert.strictEqual(d.title, 'Delete the rig "IC-7300 Shack"?');
  assert.ok(d.lines[0].indexOf('Icom IC-7300 on COM3') >= 0, 'says what it connects to');
});

test('buttons say what they do; Cancel is the default', () => {
  const d = C.rigDeleteConfirm({ name: 'FT-710' });
  assert.strictEqual(d.goLabel, 'Delete rig');
  assert.strictEqual(d.cancelLabel, 'Cancel');
  assert.strictEqual(d.defaultChoice, 'cancel');
});

test('an unnamed rig still gets a name', () => {
  assert.strictEqual(C.rigDeleteConfirm({}).title, 'Delete the rig "Unnamed Rig"?');
  assert.strictEqual(C.rigDeleteConfirm(null).title, 'Delete the rig "Unnamed Rig"?');
  assert.strictEqual(C.rigDeleteConfirm({ name: '   ' }).title, 'Delete the rig "Unnamed Rig"?');
});

test('the radio in use says so', () => {
  const d = C.rigDeleteConfirm({ name: 'Flex' }, { isActive: true });
  assert.ok(d.lines.some((l) => /using now/.test(l)), 'mentions it is in use');
  const e = C.rigDeleteConfirm({ name: 'Flex' }, { isActive: false });
  assert.ok(!e.lines.some((l) => /using now/.test(l)));
});

test('no emoji in the words', () => {
  const d = C.rigDeleteConfirm({ name: 'X' }, { description: 'd', isActive: true });
  const all = [d.title, d.goLabel, d.cancelLabel].concat(d.lines).join(' ');
  assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(all));
});

// ── The renderer glue ───────────────────────────────────────────────────
test('the delete button asks before deleting', () => {
  const i = app.indexOf("deleteBtn.addEventListener('click'");
  assert.ok(i >= 0, 'delete button handler found');
  const body = app.slice(i, i + 600);
  assert.ok(/askRigDelete\(/.test(body), 'handler asks first');
  assert.ok(!/^\s*deleteRig\(rig\.id\);\s*$/m.test(body), 'no bare one-click delete');
});

test('askRigDelete uses the shared words and focuses Cancel', () => {
  const i = app.indexOf('function askRigDelete(');
  assert.ok(i >= 0, 'askRigDelete defined');
  const body = app.slice(i, i + 2500);
  assert.ok(/RigDeleteConfirm\.rigDeleteConfirm\(/.test(body), 'words from lib');
  assert.ok(/cancel\.focus\(\)/.test(body), 'Cancel has the focus');
});

test('the dialog sits outside Settings so it opens above it; Cancel autofocus', () => {
  const dlg = html.indexOf('<dialog id="rig-delete-dialog"');
  assert.ok(dlg >= 0, 'dialog present');
  const settingsStart = html.indexOf('<dialog id="settings-dialog"');
  const settingsEnd = html.indexOf('</dialog>', settingsStart); // Settings holds no nested <dialog>
  assert.ok(settingsStart >= 0 && dlg > settingsEnd, 'not nested in settings-dialog');
  const block = html.slice(dlg, html.indexOf('</dialog>', dlg));
  assert.ok(/id="rig-delete-cancel"[^>]*autofocus/.test(block), 'Cancel autofocus');
  assert.ok(/id="rig-delete-go"/.test(block), 'Delete button present');
});

test('lib loaded before app.js', () => {
  const lib = html.indexOf('../lib/rig-delete-confirm.js');
  assert.ok(lib >= 0 && lib < html.indexOf('src="app.js"'), 'loaded before app.js');
});

if (failures) { console.error(`\n${failures} rig-delete-confirm test(s) FAILED`); process.exit(1); }
console.log('\nrig-delete-confirm: all passed');
