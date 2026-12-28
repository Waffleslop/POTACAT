'use strict';
// Copying a picture (Activation window) and copying text, in a real Electron.
// Electron 44 replaced the clipboard API; a call that no longer exists only
// shows when a button is pressed. It overwrites the clipboard of the machine
// it runs on, so it runs in CI (LAYOUT_REQUIRED=1) and is skipped elsewhere.
const { readSrc } = require('./_src');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const main = readSrc(path.join(ROOT, 'main.js'));
let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); } };
const done = () => { console.log(`\nclipboard: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); };

t('main.js uses no clipboard call Electron 44 removed', () => {
  assert.deepStrictEqual(main.match(/\bclipboard\.(?:write|read)(?:Image|HTML|RTF|Bookmark|Buffer|FindText)\(|\bclipboard\.availableFormats\(/g), null);
});
t('every clipboard write is awaited, so a failure reaches the caller', () => {
  const calls = main.match(/^.*\bclipboard\.write(?:Text)?\(.*$/gm).filter((l) => !l.trim().startsWith('//'));
  assert.ok(calls.length >= 2, 'found the calls');
  for (const l of calls) assert.ok(/await clipboard\./.test(l), l.trim());
});
if (process.env.LAYOUT_REQUIRED !== '1') {
  console.log('  SKIP the live copy (it would replace your clipboard; CI runs it)');
  done();
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-clipboard-'));
const out = path.join(dir, 'result.json');
const res = spawnSync(require('electron'), [path.join(__dirname, 'clipboard', 'harness.js'), '--no-sandbox', '--out=' + out], { cwd: ROOT, encoding: 'utf8', timeout: 90000 });
const r = fs.existsSync(out) ? JSON.parse(readSrc(out)) : { error: 'no result; exit ' + res.status + '\n' + (res.stderr || '').slice(-1500) };
t('a copied picture comes back with its size and colour, and copied text as typed', () => {
  assert.strictEqual(r.error, undefined, r.error);
  assert.deepStrictEqual(r.size, { width: 8, height: 4 });
  assert.deepStrictEqual(r.pixel, [10, 200, 90, 255]);
  assert.strictEqual(r.text, 'K3SBP 14.074');
});
done();
