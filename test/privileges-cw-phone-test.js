#!/usr/bin/env node
'use strict';
/**
 * GitHub #1139: CW keyed in the phone part of a band was refused. ECHOCAT, US
 * Extra, CW at 28.393 MHz: "28.393 MHz CW is outside US Extra privileges. Not
 * transmitted." FCC Part 97.305(a) permits CW on every amateur frequency,
 * phone segments included, so a US class's 'phone' ranges now pass CW too
 * (CLASSES[k].cwInPhone). CW is still refused where the class has no range at
 * all, and phone and data are judged exactly as before.
 *
 * Run: node test/privileges-cw-phone-test.js
 */
const assert = require('assert');
const path = require('path');
const vm = require('vm');
const { readSrc } = require('./_src');
const P = require('../lib/privileges');
const { PassEnforcement } = require('../lib/pass-enforcement');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
const refuse = (hz, mode, cls) => P.txPrivilegeRefusal({ freqHz: hz, mode, licenseClass: cls });
const US = ['us_extra', 'us_advanced', 'us_general', 'us_technician'];

test('the reported case: US Extra CW at 28.393 MHz is allowed (key-down and spot filter)', () => {
  assert.strictEqual(refuse(28393000, 'CW', 'us_extra'), null);
  assert.strictEqual(P.isOutOfPrivilege(28393, 'CW', 'us_extra'), false);
});
test('US General CW at 14.250 MHz (General phone segment) is allowed', () => {
  assert.strictEqual(refuse(14250000, 'CW', 'us_general'), null);
  assert.strictEqual(P.isOutOfPrivilege(14250, 'CW', 'us_general'), false);
});
test('every US class: CW passes in each of its own phone ranges, with every CW name', () => {
  for (const k of US) {
    assert.strictEqual(P.CLASSES[k].cwInPhone, true, k);
    for (const [lo, hi, allowed] of P.CLASSES[k].ranges) {
      if (allowed !== 'phone') continue;
      const mid = (lo + hi) / 2;
      for (const m of ['CW', 'CW-R', 'CW-L', 'CW-U', 'cw']) {
        assert.strictEqual(refuse(mid * 1000, m, k), null, `${k} ${mid} ${m}`);
        assert.strictEqual(P.isOutOfPrivilege(mid, m, k), false, `${k} ${mid} ${m} filter`);
      }
    }
  }
  assert.strictEqual(refuse(7250000, 'CW', 'us_extra'), null, '40 m phone, Extra');
  assert.strictEqual(refuse(28400000, 'CW', 'us_technician'), null, '10 m phone, Technician');
});
test('CW where the class has no privileges at all is still refused', () => {
  assert.ok(refuse(7021000, 'CW', 'us_general'), 'General below 7.025');
  assert.ok(refuse(14200000, 'CW', 'us_general'), 'General in the Extra/Advanced-only phone segment');
  assert.ok(refuse(3650000, 'CW', 'us_advanced'), 'Advanced 3.600-3.700 gap');
  assert.ok(refuse(14250000, 'CW', 'us_technician'), 'Technician has no 20 m');
  assert.ok(refuse(7200000, 'CW', 'us_technician'), 'Technician 40 m phone is not theirs');
  assert.ok(refuse(28600000, 'CW', 'us_technician'), 'Technician above 28.500');
  assert.ok(refuse(10200000, 'CW', 'us_extra'), 'outside any band');
  assert.ok(/28\.600 MHz CW is outside US Technician privileges/.test(refuse(28600000, 'CW', 'us_technician')));
  assert.strictEqual(P.isOutOfPrivilege(14200, 'CW', 'us_technician'), true);
  assert.strictEqual(P.isOutOfPrivilege(14200, 'CW', 'us_general'), true);
});
test('phone and data results are unchanged', () => {
  assert.ok(refuse(28393000, 'FT8', 'us_extra'), 'data in the 10 m phone segment');
  assert.ok(refuse(14250000, 'DIGU', 'us_general'), 'data in the 20 m phone segment');
  assert.ok(refuse(14100000, 'USB', 'us_extra'), 'phone in the 20 m CW/data segment');
  assert.ok(refuse(28100000, 'USB', 'us_technician'), 'phone in the 10 m CW/data segment');
  assert.strictEqual(refuse(28393000, 'USB', 'us_extra'), null);
  assert.strictEqual(refuse(14074000, 'FT8', 'us_general'), null);
  assert.strictEqual(P.isOutOfPrivilege(28393, 'FT8', 'us_extra'), true);
  assert.strictEqual(P.isOutOfPrivilege(14100, 'SSB', 'us_extra'), true);
});
test('Canada: no cwInPhone flag (its tables have no phone-only ranges); CW already passes in its "all" ranges', () => {
  for (const k of ['ca_basic', 'ca_honours']) {
    assert.notStrictEqual(P.CLASSES[k].cwInPhone, true, k);
    assert.ok(!P.CLASSES[k].ranges.some(([, , a]) => a === 'phone'), k + ' has no phone range');
  }
  assert.strictEqual(refuse(28393000, 'CW', 'ca_honours'), null);
  assert.ok(refuse(14050000, 'CW', 'ca_basic'), 'Basic has no HF');
});
test('a class without cwInPhone keeps its phone ranges phone-only', () => {
  const sandbox = { module: { exports: {} } };
  const LIB = path.join(__dirname, '..', 'lib', 'privileges.js');
  vm.runInNewContext(readSrc(LIB), sandbox, { filename: LIB });
  const M = sandbox.module.exports;
  const ranges = [[14000, 14100, 'cw_digi'], [14100, 14350, 'phone']];
  M.CLASSES.xx_fake = { label: 'XX Fake', country: 'XX', ranges, verified: true, source: 'test fixture' };
  M.PRIVILEGE_MAP.xx_fake = ranges;
  M.CLASS_LABELS.xx_fake = 'XX Fake';
  assert.strictEqual(M.isOutOfPrivilege(14250, 'CW', 'xx_fake'), true);
  assert.ok(M.txPrivilegeRefusal({ freqHz: 14250000, mode: 'CW', licenseClass: 'xx_fake' }));
  M.CLASSES.xx_fake.cwInPhone = true;
  assert.strictEqual(M.txPrivilegeRefusal({ freqHz: 14250000, mode: 'CW', licenseClass: 'xx_fake' }), null);
});

function activePass(cls) {
  const pe = new PassEnforcement({ revalidateMs: 0, log: () => {} });
  pe._state = 'active';
  pe._pass = { code: 'TEST', guest_callsign: 'N0CALL', privilege_class: cls, max_power_w: 100 };
  pe._expiresAtMs = Date.now() + 3600_000;
  pe._rigPowerReadable = () => true;
  return pe;
}
test('Guest Pass: an Extra pass keys CW at 28.393 MHz; a Technician pass still cannot key CW on 20 m', () => {
  const tx = (pe, hz) => pe.interceptCatCommand({ type: 'tx_enable', freqHz: hz, mode: 'CW', currentWatts: 50, powerAgeMs: 0 });
  assert.strictEqual(tx(activePass('us_extra'), 28393000).allowed, true);
  assert.strictEqual(tx(activePass('us_general'), 14250000).allowed, true);
  const r = tx(activePass('us_technician'), 14250000);
  assert.strictEqual(r.allowed, false);
  assert.strictEqual(r.reason, 'out_of_band');
});
test('the CW key-down paths ask the check with a CW emission (CW text, paddle, ECHOCAT CW text)', () => {
  const MAIN = readSrc(path.join(__dirname, '..', 'main.js'));
  assert.ok(/if \(text && ownTxPrivilegeRefused\('CW'\)\) return;/.test(MAIN), 'CW text sink');
  assert.ok(/if \(down && !passTxAllowed\('CW'\)\) return;/.test(MAIN), 'paddle');
  assert.ok(/remoteServer\.on\('cw-text'[\s\S]{0,120}if \(!passTxAllowed\('CW'\)\) return;/.test(MAIN), 'ECHOCAT CW text');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
