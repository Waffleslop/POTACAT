'use strict';
// #1231: every FreeDV spot in a phone segment was marked out of privilege once
// a License Class was set. FreeDV is digital voice, so a spot is judged as
// phone. Only the marking changes: the lookup the transmit gates use, the
// key-down refusal and the Guest Pass answer exactly as before.
// Run: node test/privileges-freedv-spot-test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { readSrc } = require('./_src');
const P = require('../lib/privileges');
const BEFORE = require('./fixtures/privileges-before-250/lib-privileges');
const { PassEnforcement } = require('../lib/pass-enforcement');

const ROOT = path.join(__dirname, '..');
const NAMES = ['FREEDV', 'FREEDV-RADEV1', 'FREEDV-RADEV2', 'FREEDV-700D', 'freedv-1600', 'DV'];
const CLASSES = [...Object.keys(P.CLASSES), 'none', '', undefined, 'bogus_class'];
const freqs = new Set([0, 100, 30000, 70200]);
for (const c of Object.values(P.CLASSES)) for (const [lo, hi] of c.ranges) for (const f of [lo - 1, lo, (lo + hi) / 2, hi, hi + 1]) freqs.add(f);

test('the reported spots: FreeDV on 14.236 and 7.177 MHz', () => {
  for (const m of NAMES) {
    assert.strictEqual(P.isSpotOutOfPrivilege(14236, m, 'us_general'), false, m);
    assert.strictEqual(P.isSpotOutOfPrivilege(14236, m, 'us_extra'), false, m);
    assert.strictEqual(P.isSpotOutOfPrivilege(7177, m, 'us_extra'), false, m);
  }
});

test('FreeDV stays marked where phone is not allowed', () => {
  assert.strictEqual(P.isSpotOutOfPrivilege(14070, 'FREEDV', 'us_extra'), true, 'CW/data segment');
  assert.strictEqual(P.isSpotOutOfPrivilege(10130, 'FREEDV-RADEV1', 'us_extra'), true, '30 m');
  assert.strictEqual(P.isSpotOutOfPrivilege(14236, 'FREEDV', 'us_technician'), true, 'no 20 m for a Technician');
  assert.strictEqual(P.isSpotOutOfPrivilege(14160, 'FREEDV', 'us_general'), true, 'below the General phone segment');
});

test('a FreeDV spot is marked exactly as an SSB spot there, in every class', () => {
  for (const c of CLASSES) for (const f of freqs) for (const m of NAMES) {
    assert.strictEqual(P.isSpotOutOfPrivilege(f, m, c), P.isOutOfPrivilege(f, 'SSB', c), `${f} ${m} ${c}`);
  }
});

test('every other mode is marked as before', () => {
  const modes = [...P.CW_DIGI_MODES, ...P.PHONE_MODES, ...P.CW_MODES, 'SSTV', 'C4FM', 'DMR', 'XYZ', '', undefined, null];
  for (const c of CLASSES) for (const f of freqs) for (const m of modes) {
    assert.strictEqual(P.isSpotOutOfPrivilege(f, m, c), P.isOutOfPrivilege(f, m, c), `${f} ${m} ${c}`);
  }
});

test('transmit: the lookup, the emission and the key-down refusal answer for FreeDV as they always have', () => {
  for (const m of NAMES) {
    assert.strictEqual(P.emissionOf(m), null, m);
    assert.ok(!P.PHONE_MODES.has(m.toUpperCase()) && !P.CW_DIGI_MODES.has(m.toUpperCase()), m);
    for (const c of Object.keys(BEFORE.PRIVILEGE_MAP)) for (const f of freqs) {
      assert.strictEqual(P.isOutOfPrivilege(f, m, c), BEFORE.isOutOfPrivilege(f, m, c), `${f} ${m} ${c}`);
      assert.strictEqual(P.txPrivilegeRefusal({ freqHz: f * 1000, mode: m, licenseClass: c }), null, `${f} ${m} ${c}`);
    }
  }
});

test('Guest Pass: a FreeDV key-down is refused in a phone segment, as before', () => {
  const pe = new PassEnforcement({ revalidateMs: 0, log: () => {} });
  pe._state = 'active';
  pe._pass = { code: 'TEST', guest_callsign: 'N0CALL', privilege_class: 'us_extra', max_power_w: 100 };
  pe._expiresAtMs = Date.now() + 3600_000;
  pe._rigPowerReadable = () => true;
  const tx = (mode) => pe.interceptCatCommand({ type: 'tx_enable', freqHz: 14236000, mode, currentWatts: 50, powerAgeMs: 0 });
  assert.strictEqual(tx('USB').allowed, true);
  assert.strictEqual(tx('FREEDV').reason, 'out_of_band');
  assert.strictEqual(tx('FREEDV-RADEV1').reason, 'out_of_band');
});

test('the spot check is used by the main window only, never by main.js or a lib gate', () => {
  assert.strictEqual((readSrc(path.join(ROOT, 'renderer', 'app.js')).match(/Privileges\.isSpotOutOfPrivilege\(/g) || []).length, 4);
  const users = ['main.js', ...fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => f.endsWith('.js') && f !== 'privileges.js').map((f) => 'lib/' + f)]
    .filter((f) => readSrc(path.join(ROOT, f)).includes('isSpotOutOfPrivilege'));
  assert.deepStrictEqual(users, []);
});
