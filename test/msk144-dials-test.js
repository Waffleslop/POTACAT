'use strict';
/**
 * MSK144 dials, T/R periods and regions (#685, lib/msk144-dials.js).
 * Dials are WSJT-X 3.0.2's default frequency list; T/R defaults are its
 * band defaults (15 s on 6 m and 4 m, 30 s above); Sh on 2 m and up only.
 */
const D = require('../lib/msk144-dials');

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS:', name); }
  else { failed++; console.log('  FAIL:', name, detail !== undefined ? '— ' + detail : ''); }
}

check('R1 6 m is 50.380', D.dialMHz('6m', 'R1') === 50.380);
check('R2 6 m is 50.260', D.dialMHz('6m', 'R2') === 50.260);
check('R3 6 m uses R2\'s value', D.dialMHz('6m', 'R3') === 50.260);
check('4 m only in R1', D.dialMHz('4m', 'R1') === 70.230 && D.dialMHz('4m', 'R2') === null && D.dialMHz('4m', 'R3') === null);
check('R1 2 m is 144.360', D.dialMHz('2m', 'R1') === 144.360);
check('R2 2 m is 144.150', D.dialMHz('2m', 'R2') === 144.150);
check('no 2 m dial listed for R3', D.dialMHz('2m', 'R3') === null);
check('70 cm is 432.360 everywhere', ['R1', 'R2', 'R3'].every((r) => D.dialMHz('70cm', r) === 432.360));
check('an unknown region reads as R2', D.dialMHz('6m', 'X') === 50.260 && D.dialMHz('6m', '') === 50.260);
check('dialsFor returns a copy', (() => { const a = D.dialsFor('R2'); a['6m'] = 1; return D.dialMHz('6m', 'R2') === 50.260; })());

check('15 s on 6 m and 4 m', D.defaultTrSec('6m') === 15 && D.defaultTrSec('4m') === 15);
check('30 s on 2 m and 70 cm', D.defaultTrSec('2m') === 30 && D.defaultTrSec('70cm') === 30);
check('an explicit 15 or 30 wins', D.trSecFor(30, '6m') === 30 && D.trSecFor('15', '2m') === 15);
check('Auto or junk means the band default', D.trSecFor('auto', '2m') === 30 && D.trSecFor(20, '6m') === 15);

check('Sh is offered on 2 m and up', D.shOffered('2m') && D.shOffered('70cm'));
check('Sh is not offered on 6 m or 4 m', !D.shOffered('6m') && !D.shOffered('4m'));

check('USA is R2', D.regionForEntity({ name: 'United States', continent: 'NA' }) === 'R2');
check('England is R1', D.regionForEntity({ name: 'England', continent: 'EU' }) === 'R1');
check('South Africa is R1', D.regionForEntity({ name: 'South Africa', continent: 'AF' }) === 'R1');
check('Japan is R3', D.regionForEntity({ name: 'Japan', continent: 'AS' }) === 'R3');
check('Australia is R3', D.regionForEntity({ name: 'Australia', continent: 'OC' }) === 'R3');
check('Israel (Asia in cty) is R1', D.regionForEntity({ name: 'Israel', continent: 'AS' }) === 'R1');
check('Asiatic Russia is R1', D.regionForEntity({ name: 'Asiatic Russia', continent: 'AS' }) === 'R1');
check('Hawaii (Oceania in cty) is R2', D.regionForEntity({ name: 'Hawaii', continent: 'OC' }) === 'R2');
check('Brazil is R2', D.regionForEntity({ name: 'Brazil', continent: 'SA' }) === 'R2');
check('no entity reads as R2', D.regionForEntity(null) === 'R2');

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
