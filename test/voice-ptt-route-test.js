// Voice PTT route (lib/voice-ptt-route.js): driving a remote shack wins over
// the local radio's LAN audio routes, and main.js asks it before either LAN
// route on the VFO window's PTT and the ECHOCAT phone's PTT (SQ5ROB, FTDX101
// on the SCU-LAN10: the VFO window's PTT never reached the remote shack).
// Run: node test/voice-ptt-route-test.js
'use strict';
const { readSrc } = require('./_src');

const fs = require('fs');
const path = require('path');
const { voicePttRoute } = require('../lib/voice-ptt-route');

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { passed++; console.log('  ok ' + label); }
  else { failed++; console.log('  FAIL: ' + label); }
}

console.log('=== the route ===');
check(voicePttRoute({ remoteMode: true, yaesuLan: true }) === 'remote', 'remote mode wins over the SCU-LAN10 route');
check(voicePttRoute({ remoteMode: true, icomLan: true }) === 'remote', 'remote mode wins over the Icom network route');
check(voicePttRoute({ remoteMode: true }) === 'remote', 'remote mode alone is remote');
check(voicePttRoute({ icomLan: true, yaesuLan: true }) === 'icom-lan', 'local: Icom network first, as before');
check(voicePttRoute({ yaesuLan: true }) === 'yaesu-lan', 'local: SCU-LAN10');
check(voicePttRoute({}) === 'local', 'no LAN route: local');
check(voicePttRoute() === 'local', 'no argument: local');

console.log('\n=== main.js asks it first ===');
const main = readSrc(path.join(__dirname, '..', 'main.js'));
function body(marker, len) {
  const i = main.indexOf(marker);
  return i < 0 ? '' : main.slice(i, i + len);
}
{
  const b = body("ipcMain.on('naked-ptt'", 2500);
  check(!!b, 'the VFO window PTT handler is found');
  const r = b.indexOf('voicePttRoute(');
  check(r > 0, 'the VFO window PTT asks voicePttRoute');
  check(r < b.indexOf('icomNetworkVoiceTx(') && r < b.indexOf('yaesuLanVoicePtt('), '...before either LAN route');
  check(/route === 'remote'[\s\S]{0,400}handleRemotePtt\(/.test(b), '...and remote goes to handleRemotePtt (which keys the shack)');
  check(/route === 'remote'[\s\S]{0,400}_loggerCatLan\.refused\(/.test(b), '...and a Logger CAT key-down in remote mode is refused, never left pending');
}
{
  const b = body("icomNetworkVoiceTx(state, 'ECHOCAT phone PTT')", 1);
  const i = main.indexOf("icomNetworkVoiceTx(state, 'ECHOCAT phone PTT')");
  const before = main.slice(Math.max(0, i - 600), i);
  check(!!b, 'the ECHOCAT phone PTT is found');
  check(/voicePttRoute\(/.test(before) && /'remote'/.test(before), 'the ECHOCAT phone PTT asks voicePttRoute before the LAN routes');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
