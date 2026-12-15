'use strict';
// lib/log-fields.js and the Logbook's New QSO form (Casey 2026-12-15): each
// report box says what it is, the report follows the mode, and a Grid box
// whose typed (or heard) grid reaches the record ahead of QRZ's.
// Run: node test/log-fields-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const LogFields = require('../lib/log-fields');
const QsoExpand = require('../lib/qso-expand');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}
const R = (p) => readSrc(path.join(__dirname, '..', p));

test('defaultRst: phone 59, CW 599, digital a dB report', () => {
  for (const m of ['SSB', 'USB', 'LSB', 'AM', 'FM', 'DV', '']) assert.strictEqual(LogFields.defaultRst(m), '59', m);
  for (const m of ['CW', 'cw', 'CW-R']) assert.strictEqual(LogFields.defaultRst(m), '599', m);
  for (const m of ['FT8', 'FT4', 'MSK144', 'PSK31', 'PSK', 'RTTY', 'DIGI']) assert.strictEqual(LogFields.defaultRst(m), '-00', m);
});

test('qso-expand uses the same rule, not a copy', () => {
  assert.strictEqual(QsoExpand.defaultRst, LogFields.defaultRst);
  const src = R('lib/qso-expand.js');
  assert.ok(/require\('\.\/log-fields'\)/.test(src));
  assert.ok(!/function defaultRst\(/.test(src), 'no second definition in qso-expand');
});

test('rstOnModeChange follows the mode until the operator types a report', () => {
  assert.strictEqual(LogFields.rstOnModeChange('59', '59', 'FT8'), '-00');
  assert.strictEqual(LogFields.rstOnModeChange('-00', '-00', 'CW'), '599');
  assert.strictEqual(LogFields.rstOnModeChange('', '59', 'CW'), '599', 'a cleared box takes the default');
  assert.strictEqual(LogFields.rstOnModeChange('57', '59', 'FT8'), '57', 'a typed report stays');
  assert.strictEqual(LogFields.rstOnModeChange('-12', '-00', 'SSB'), '-12');
  assert.strictEqual(LogFields.rstOnModeChange('599', '59', 'FT8'), '599', 'typed 599 on SSB is the operator\'s');
});

test('gridField: 4 or 6 characters, upper-cased; blank allowed; anything else refused', () => {
  assert.deepStrictEqual(LogFields.gridField(''), { grid: '', ok: true });
  assert.deepStrictEqual(LogFields.gridField('  '), { grid: '', ok: true });
  assert.deepStrictEqual(LogFields.gridField('bl11'), { grid: 'BL11', ok: true });
  assert.deepStrictEqual(LogFields.gridField(' fn42ab '), { grid: 'FN42AB', ok: true });
  for (const bad of ['FN4', 'FN42A', 'SN42', 'FN42AZ', '42FN', 'FN42AB12', 'K1ABC']) {
    assert.deepStrictEqual(LogFields.gridField(bad), { grid: '', ok: false }, bad);
  }
});

test('a typed grid reaches the record and wins over QRZ (no park)', () => {
  const ctx = { callInfo: () => ({ name: 'Test', grid: 'BK29' }), now: Date.UTC(2026, 11, 15, 12, 0) };
  const [rec] = QsoExpand.expandContact({ callsign: 'WH6S', mode: 'FT8', gridsquare: 'BL11', gridHeard: true }, ctx);
  assert.strictEqual(rec.gridsquare, 'BL11');
  assert.ok(!('gridHeard' in rec), 'gridHeard is not written to the record');
  const [qrzOnly] = QsoExpand.expandContact({ callsign: 'WH6S', mode: 'FT8' }, ctx);
  assert.strictEqual(qrzOnly.gridsquare, 'BK29', 'blank box: QRZ fills it as before');
});

test('a typed grid wins over the park\'s at a park', () => {
  const ctx = { callInfo: () => null, parkInfo: () => ({ states: ['HI'], grid: 'BL01' }), now: Date.UTC(2026, 11, 15, 12, 0) };
  const [rec] = QsoExpand.expandContact({ callsign: 'WH6S', mode: 'FT8', sig: 'POTA', sigInfo: 'US-0001', gridsquare: 'BL11AB', gridHeard: true }, ctx);
  assert.strictEqual(rec.gridsquare, 'BL11AB');
});

test('the form: labelled boxes, a Grid box, the shared rules', () => {
  const html = R('renderer/qso-popout.html');
  assert.ok(/<label class="qso-new-lbl" for="qso-new-rst-s">RST Sent<\/label>/.test(html));
  assert.ok(/<label class="qso-new-lbl" for="qso-new-rst-r">RST Rcvd<\/label>/.test(html));
  assert.ok(/<label class="qso-new-lbl" for="qso-new-grid">Grid<\/label>/.test(html));
  assert.ok(/id="qso-new-rst-s" placeholder="RST S"/.test(html) && /id="qso-new-rst-r" placeholder="RST R"/.test(html), 'placeholders kept');
  assert.ok(/id="qso-new-grid"[^>]*maxlength="6"/.test(html));
  assert.ok(/<script src="\.\.\/lib\/log-fields\.js"><\/script>[\s\S]*<script src="qso-popout\.js">/.test(html), 'lib loads before the form');
  const css = html.slice(html.indexOf('.qso-new-lbl'), html.indexOf('.qnt-chip {'));
  assert.ok(!/#[0-9a-f]{3,6}\b/i.test(css), 'label and hint use theme variables only');

  const js = R('renderer/qso-popout.js');
  assert.ok(!/function newQsoDefaultRst\(/.test(js), 'no copy of the RST rule in the form');
  assert.ok(/LogFields\.rstOnModeChange\(/.test(js) && /LogFields\.defaultRst\(/.test(js));
  const save = js.slice(js.indexOf("document.getElementById('qso-new-save').addEventListener"));
  assert.ok(/LogFields\.gridField\(newQsoGrid\.value\)/.test(save));
  assert.ok(/if \(!grid\.ok\) \{[\s\S]{0,200}return;/.test(save), 'a bad grid is never saved');
  assert.ok(/qsoData\.gridsquare = grid\.grid;\s*qsoData\.gridHeard = true;/.test(save));
  assert.ok(/window\.api\.getHeardGrid\(call\)/.test(js), 'a grid heard on the air fills the box');
});

test('main answers the form\'s heard-grid ask from jtcatHeardGrids', () => {
  const pre = R('preload-qso-popout.js');
  assert.ok(/getHeardGrid: \(call\) => ipcRenderer\.invoke\('heard-grid', call\)/.test(pre));
  const main = R('main.js');
  assert.ok(/ipcMain\.handle\('heard-grid', \(_e, call\) => jtcatHeardGrids\.get\(/.test(main));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
