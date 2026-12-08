// JS8 activity-tail entry (#1216): the entry main.js sends to ECHOCAT as
// `js8-activity` must pass the wire contract, which declares `submode` an
// optional string. The native addon reports the submode as a number (0 NORMAL),
// and the phone's validator drops a message with a wrong-typed field, so a raw
// id left the ECHOCAT JS8 Activity tab empty.
//
// Run: node test/js8-activity-entry-test.js
'use strict';
const { readSrc } = require('./_src');
const P = require('../lib/echocat-protocol');
const { buildJs8ActivityEntry, submodeName } = require('../lib/js8-activity-entry');

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { passed++; console.log('  ok ' + label); }
  else { failed++; console.log('  FAIL: ' + label); }
}

const hb = { directed: null, compound: 'K1ABC', message: 'K1ABC: HB FN42', snr: -12, freq: 1523.4, mode: 0 };
const e = buildJs8ActivityEntry(hb, { forMe: false, dialHz: 7078000, now: 1700000000000 });
const v = P.validate({ type: 'js8-activity', ...e }, P.Dir.S2C);
check(v.ok, 'entry from a mode-0 frame passes the js8-activity contract' + (v.ok ? '' : ` (${v.error} ${v.field || ''})`));
check(e.submode === 'NORMAL', 'mode 0 -> submode NORMAL');
check(e.kind === 'activity' && e.from === 'K1ABC' && e.to === '' && e.offset === 1523
  && e.dial === 7078000 && e.utc === 1700000000000 && e.snr === -12 && e.text === hb.message,
  'other fields unchanged');

const dm = { directed: ['W2XYZ', 'K3SBP'], message: 'W2XYZ: K3SBP SNR?', snr: 3, freq: 1000, mode: 8 };
const e2 = buildJs8ActivityEntry(dm, { forMe: true, dialHz: 0 });
check(e2.kind === 'to-me' && e2.from === 'W2XYZ' && e2.to === 'K3SBP', 'directed to me');
check(e2.submode === 'ULTRA', 'mode 8 -> ULTRA');
check(P.validate({ type: 'js8-activity', ...e2 }, P.Dir.S2C).ok, 'directed entry passes the contract');

check(buildJs8ActivityEntry({ ...dm, mode: 1 }, { forMe: false }).kind === 'directed', 'directed, not for me');
check(submodeName(1) === 'FAST' && submodeName(2) === 'TURBO' && submodeName(4) === 'SLOW', 'FAST/TURBO/SLOW ids');
const unk = buildJs8ActivityEntry({ ...hb, mode: 99 });
check(!('submode' in unk) && P.validate({ type: 'js8-activity', ...unk }, P.Dir.S2C).ok, 'unknown id: submode omitted, still valid');

// main.js builds the tail entry through the helper, not by hand.
const main = readSrc(require('path').join(__dirname, '..', 'main.js'));
const fn = main.slice(main.indexOf('function js8HandleRx('), main.indexOf('const msg = js8RxAssembler.ingest(d);'));
check(/buildJs8ActivityEntry\(d,/.test(fn), 'js8HandleRx uses buildJs8ActivityEntry');
check(!/submode:\s*d\.mode/.test(fn), 'js8HandleRx no longer sends the raw submode id');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
