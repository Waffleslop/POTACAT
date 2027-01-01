// lib/rig-editor-key-port.js (#1247): the rig editor never carries one rig's
// CW Key Port into another, and closing it puts the active key port back.
// Run:  node test/rig-editor-key-port-test.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { readSrc } = require('./_src');
const K = require('../lib/rig-editor-key-port');

let failures = 0;
function t(name, fn) {
  try { fn(); console.log('  ok  ' + name); }
  catch (e) { failures++; console.error('  FAIL ' + name + '\n    ' + e.message); }
}

console.log('rig-editor-key-port');

t('editing a rig with a port shows its port', () => {
  assert.strictEqual(K.keyPortForEditor('edit', { cwKeyPort: 'COM7' }), 'COM7');
});
t('editing a rig without a port shows an empty box (K9EZ)', () => {
  assert.strictEqual(K.keyPortForEditor('edit', {}), '');
  assert.strictEqual(K.keyPortForEditor('edit', { cwKeyPort: '' }), '');
});
t('a new rig starts with an empty box', () => {
  assert.strictEqual(K.keyPortForEditor('add', null), '');
});
t('cancel puts the active key port back', () => {
  assert.strictEqual(K.keyPortAfterEditor({ prior: 'COM5', current: '', saved: false, editedRigId: 'b', activeRigId: 'a' }), 'COM5');
});
t('saving another rig puts the active key port back', () => {
  assert.strictEqual(K.keyPortAfterEditor({ prior: 'COM5', current: 'COM7', saved: true, editedRigId: 'b', activeRigId: 'a' }), 'COM5');
});
t('saving a new rig puts the active key port back', () => {
  assert.strictEqual(K.keyPortAfterEditor({ prior: 'COM5', current: 'COM9', saved: true, editedRigId: null, activeRigId: 'a' }), 'COM5');
});
t('saving the rig in use keeps its new port', () => {
  assert.strictEqual(K.keyPortAfterEditor({ prior: 'COM5', current: 'COM7', saved: true, editedRigId: 'a', activeRigId: 'a' }), 'COM7');
});
t('no editor open: the box is left alone', () => {
  assert.strictEqual(K.keyPortAfterEditor({ prior: null, current: 'COM5', saved: false, editedRigId: null, activeRigId: 'a' }), 'COM5');
});

const app = readSrc(path.join(__dirname, '..', 'renderer', 'app.js'));
const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
t('the renderer loads the module before app.js', () => {
  const lib = html.indexOf('../lib/rig-editor-key-port.js');
  assert.ok(lib > 0 && lib < html.indexOf('app.js"'), 'index.html must load ../lib/rig-editor-key-port.js before app.js');
});
t('openRigEditor always sets the box from the edited rig', () => {
  assert.ok(!/if \(setCwKeyPort && rig\.cwKeyPort\) setCwKeyPort\.value = rig\.cwKeyPort;/.test(app), 'the old "only when the rig has a port" line is back');
  assert.ok(/RigEditorKeyPort\.keyPortForEditor\(/.test(app), 'openRigEditor must use keyPortForEditor');
});
t('closeRigEditor puts the key port back', () => {
  const i = app.indexOf('function closeRigEditor(');
  const body = app.slice(i, app.indexOf('\n}\n', i));
  assert.ok(/RigEditorKeyPort\.keyPortAfterEditor\(/.test(body), 'closeRigEditor must use keyPortAfterEditor');
});

if (failures) { console.error(`\n${failures} rig-editor-key-port test(s) FAILED`); process.exit(1); }
console.log('\nrig-editor-key-port: all passed');
