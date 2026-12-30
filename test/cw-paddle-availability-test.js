// CW paddle availability — will a remote key-press make real CW, or dead-key PTT?
// Regression for G5HOW (FTDx10): the paddle route on Yaesu/Kenwood serial rigs
// is bare PTT (TX1;/TX0;) — transmitter keys with no CW output or sidetone. The
// desktop must know this proactively at rig-connect so the phone blocks the
// press instead of dead-keying. Run: node test/cw-paddle-availability-test.js
'use strict';
const { readSrc } = require('./_src');

const assert = require('assert');
const { cwPaddleAvailability } = require('../lib/cw-paddle-availability');

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.log('  ✗ FAIL: ' + label); }
}
function expect(input, wantAvail, wantReason, label) {
  const r = cwPaddleAvailability(input);
  check(r.available === wantAvail && r.reason === wantReason,
    `${label} → available=${r.available} reason=${r.reason}`);
}

console.log('Yaesu/Kenwood serial txrx dead-keys:');
// FTDX10 / FT-991 / FTDX101 etc: paddleKey 'txrx', protocol 'kenwood'.
expect({ transportType: 'serial', paddleKey: 'txrx', protocol: 'kenwood', hasKeyPort: false },
  false, 'txrx-ptt-only', 'Yaesu txrx, no key port');
// paddleKey may be unset on some kenwood models → defaults to 'txrx'.
expect({ transportType: 'serial', paddleKey: undefined, protocol: 'kenwood', hasKeyPort: false },
  false, 'txrx-ptt-only', 'kenwood default (no paddleKey), no key port');

console.log('A dedicated CW Key Port always keys for real:');
expect({ transportType: 'serial', paddleKey: 'txrx', protocol: 'kenwood', hasKeyPort: true },
  true, null, 'Yaesu txrx WITH key port configured');
expect({ transportType: 'rigctld', paddleKey: 'txrx', protocol: 'kenwood', hasKeyPort: true },
  true, null, 'rigctld WITH key port configured');

console.log('rigctld has no per-element CW keying:');
expect({ transportType: 'rigctld', paddleKey: 'dtr', protocol: 'civ', hasKeyPort: false },
  false, 'rigctld-no-per-element-cw', 'rigctld, no key port (any model)');

// A remote rigctld (type 'rigctldnet', generic model protocol 'rigctld') used to
// read as available: its paddleKey is false, so the 'txrx' default met a
// protocol that was not kenwood. A paddle press there is T 1, a dead key.
expect({ transportType: 'rigctldnet', paddleKey: false, protocol: 'rigctld', hasKeyPort: false },
  false, 'rigctld-no-per-element-cw', 'rigctld Network, no key port');

console.log('flrig has no per-element CW keying either (its own reason, the phone words it):');
expect({ transportType: 'flrig', paddleKey: false, protocol: 'flrig', hasKeyPort: false },
  false, 'flrig-no-per-element-cw', 'flrig, no key port');
expect({ transportType: 'flrig', paddleKey: false, protocol: 'flrig', hasKeyPort: true },
  true, null, 'flrig WITH key port configured');

console.log('DXLab Commander keys only PTT (CmdTX), so a paddle is the bare-PTT case:');
expect({ transportType: 'dxlab-commander', paddleKey: false, protocol: 'commander', hasKeyPort: false },
  false, 'txrx-ptt-only', 'DXLab Commander, no key port');
expect({ transportType: 'dxlab-commander', paddleKey: false, protocol: 'commander', hasKeyPort: true },
  true, null, 'DXLab Commander WITH key port configured');

console.log('Real key-line routes stay available:');
// Icom's real key route is 'dtr' (or CW text 0x17); 'txrx' isn't flagged dead
// because Icom never routes paddles through it. (0x1C 0x01 is the ATU, not a key.)
expect({ transportType: 'serial', paddleKey: 'txrx', protocol: 'civ', hasKeyPort: false },
  true, null, 'Icom txrx (not the Kenwood dead-PTT route)');
expect({ transportType: 'serial', paddleKey: 'dtr', protocol: 'civ', hasKeyPort: false },
  true, null, 'Icom DTR keying');
expect({ transportType: 'serial', paddleKey: 'dtr', protocol: 'kenwood', hasKeyPort: false },
  true, null, 'Kenwood DTR keying (not the txrx route)');
// Flex via SmartSDR keys through the TCP API, not CAT.
expect({ transportType: 'flex', paddleKey: 'txrx', protocol: 'smartsdr', hasKeyPort: false },
  true, null, 'Flex/SmartSDR');

console.log('Kenwood TA route keys only when the model has taKey (#1170):');
// TS-2000: paddleKey 'ta', taKey false. Its paddle route is bare PTT, so the
// phone must hear "unavailable" at connect, not after the first press.
expect({ transportType: 'serial', paddleKey: 'ta', taKey: false, protocol: 'kenwood', hasKeyPort: false },
  false, 'txrx-ptt-only', 'TS-2000 ta without taKey, no key port');
expect({ transportType: 'serial', paddleKey: 'ta', taKey: false, protocol: 'kenwood', hasKeyPort: true },
  true, null, 'TS-2000 ta without taKey WITH key port configured');
// TS-480/590/890/990: taKey true keeps today's behaviour.
expect({ transportType: 'serial', paddleKey: 'ta', taKey: true, protocol: 'kenwood', hasKeyPort: false },
  true, null, 'Kenwood ta with taKey, no key port (unchanged)');
{
  // The real model rows, as main.js passes them.
  const { RIG_MODELS } = require('../lib/rig-models');
  const fromRow = (name) => {
    const m = RIG_MODELS[name];
    return cwPaddleAvailability({ transportType: 'serial', paddleKey: m.cw.paddleKey, protocol: m.protocol, hasKeyPort: false, taKey: !!m.cw.taKey });
  };
  check(fromRow('TS-2000').available === false, 'TS-2000 model row reads unavailable with no key port');
  check(fromRow('TS-590S/SG').available === true, 'TS-590S/SG model row unchanged (available)');
}
{
  // main.js must pass taKey, or the rule above never sees it.
  const src = readSrc(require('path').join(__dirname, '..', 'main.js'));
  const call = src.slice(src.indexOf('const _pa = cwPaddleAvailability({'), src.indexOf('_setCwPaddleAvailability(_pa.available'));
  check(call.includes('taKey: !!(_newRigModel && _newRigModel.cw && _newRigModel.cw.taKey)'), 'main.js passes the model taKey at rig connect');
}

console.log('Precedence: key port beats rigctld beats kenwood-txrx:');
expect({ transportType: 'rigctld', paddleKey: 'txrx', protocol: 'kenwood', hasKeyPort: false },
  false, 'rigctld-no-per-element-cw', 'Yaesu-over-rigctld reports the rigctld reason');
expect({}, true, null, 'empty input defaults available (older/unknown desktops assume OK)');

console.log(`\n${passed} passed, ${failed} failed`);
assert.strictEqual(failed, 0, 'cw-paddle-availability tests failed');
