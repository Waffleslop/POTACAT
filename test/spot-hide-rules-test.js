// #1291: ECHOCAT follows the desktop's own spot-hiding choices (Hide QRT,
// Hide worked parks, Max distance). The operator's devices get the hidden
// list; a Guest Pass device gets the full list. Run: node test/spot-hide-rules-test.js
'use strict';
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const R = require('../lib/spot-hide-rules');

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}

const qrt = { source: 'pota', callsign: 'K1A', reference: 'US-0001', comments: 'QRT thanks all', distance: 100 };
const worked = { source: 'pota', callsign: 'K1B', reference: 'US-0002', comments: '', distance: 100 };
const far = { source: 'dxc', callsign: 'JA1A', comments: '', distance: 6000 };
const plain = { source: 'pota', callsign: 'K1C', reference: 'US-0003', comments: 'cq', distance: 100 };
const net = { source: 'net', callsign: 'NET', comments: 'qrt soon', distance: 9999 };

t('rules from settings: Hide QRT on by default; others off', () => {
  const r = R.rulesFromSettings({}, []);
  assert.strictEqual(r.hideQrt, true);
  assert.strictEqual(r.hideWorkedParks, false);
  assert.strictEqual(r.maxDistMi, 0);
  assert.deepStrictEqual(R.filterForOwner([qrt, worked, far, plain], r).map((s) => s.callsign), ['K1B', 'JA1A', 'K1C']);
});
t('Hide QRT off keeps a QRT spot', () => {
  const r = R.rulesFromSettings({ hideQrt: false }, []);
  assert.ok(!R.hiddenByOperator(qrt, r));
});
t('Hide worked parks hides a worked POTA park only', () => {
  const r = R.rulesFromSettings({ hideWorkedParks: true, hideQrt: false }, ['US-0002']);
  assert.ok(R.hiddenByOperator(worked, r));
  assert.ok(!R.hiddenByOperator(plain, r));
  assert.ok(!R.hiddenByOperator({ ...worked, source: 'wwff' }, r), 'POTA only, as on the desktop');
});
t('Max distance in miles and in km', () => {
  assert.ok(R.hiddenByOperator(far, R.rulesFromSettings({ maxDist: '3000' }, [])));
  assert.ok(!R.hiddenByOperator(plain, R.rulesFromSettings({ maxDist: '3000' }, [])));
  const km = R.rulesFromSettings({ maxDist: '200', distUnit: 'km' }, []); // 200 km = 124 mi
  assert.ok(!R.hiddenByOperator({ ...plain, distance: 120 }, km));
  assert.ok(R.hiddenByOperator({ ...plain, distance: 130 }, km));
  assert.ok(!R.hiddenByOperator({ ...plain, distance: null }, km), 'no distance: shown');
});
t('net spots always show', () => {
  assert.ok(!R.hiddenByOperator(net, R.rulesFromSettings({ maxDist: '10', hideWorkedParks: true }, [])));
});

const root = path.join(__dirname, '..');
const app = readSrc(path.join(root, 'renderer', 'app.js')).replace(/\r\n/g, '\n');
t('the desktop table applies the same three conditions (renderer/app.js getFiltered)', () => {
  const g = app.slice(app.indexOf('function getFiltered('), app.indexOf('// --- Sorting ---'));
  assert.ok(/if \(hideQrt && s\.comments && s\.comments\.toLowerCase\(\)\.includes\('qrt'\)\) return false;/.test(g));
  assert.ok(/if \(hideWorkedParks && s\.source === 'pota' && s\.reference && workedParksSet\.has\(s\.reference\)\) return false;/.test(g));
  assert.ok(/distUnit === 'km' \? maxDistMi \/ MI_TO_KM : maxDistMi/.test(g));
  assert.ok(/if \(s\.source === 'net'\) return true;/.test(g));
});
t('Hide QRT is saved and loaded, so main knows it', () => {
  assert.ok(/hideQrt = settings\.hideQrt !== false;/.test(app));
  const save = app.slice(app.indexOf('// Save and let main process handle connect/disconnect'));
  assert.ok(/hideOutOfBand, hideQrt,/.test(save.slice(0, 600)));
});
const main = readSrc(path.join(root, 'main.js')).replace(/\r\n/g, '\n');
t('main sends the owner list beside the full list', () => {
  assert.ok(/remoteServer\.broadcastSpots\(spotsWithinMaxAge\(merged\), \(list\) => SpotHideRules\.filterForOwner\(list, SpotHideRules\.rulesFromSettings\(settings, currentWorkedParks\(\)\.keys\(\)\)\)\)/.test(main));
});

console.log('\nper-device lists (lib/remote-server.js)');
const RemoteServer = require('../lib/remote-server');
const Ctor = RemoteServer.RemoteServer || RemoteServer;
function fake(pass) { return { readyState: 1, _passSession: pass ? { code: 'X' } : null, sent: [] }; }
t('the owner device gets the hidden list; a guest gets the full list; hydration matches', () => {
  const srv = Object.create(Ctor.prototype);
  const owner = fake(false), guest = fake(true);
  srv._client = owner;
  srv._openClients = () => [owner, guest];
  srv._sendTo = (ws, obj) => ws.sent.push(obj);
  srv.broadcastSpots([qrt, plain], (l) => l.filter((s) => s.callsign !== 'K1A'));
  assert.deepStrictEqual(owner.sent[0].data.map((s) => s.callsign), ['K1C']);
  assert.deepStrictEqual(guest.sent[0].data.map((s) => s.callsign), ['K1A', 'K1C']);
  assert.deepStrictEqual(srv._spotsFor(owner).map((s) => s.callsign), ['K1C']);
  assert.deepStrictEqual(srv._spotsFor(guest).map((s) => s.callsign), ['K1A', 'K1C']);
  srv.broadcastSpots([qrt, plain]);
  assert.strictEqual(srv._spotsFor(owner).length, 2, 'no owner list: the full list');
  srv.broadcastSpots([qrt, plain], () => { throw new Error('x'); });
  assert.strictEqual(srv._spotsFor(owner).length, 2, 'a filter that throws: the full list, never none');
});
t('_hydrateClient sends the device its own list', () => {
  const src = readSrc(path.join(root, 'lib', 'remote-server.js'));
  const h = src.slice(src.indexOf('  _hydrateClient(ws) {'), src.indexOf('  _hydrateClient(ws) {') + 300);
  assert.ok(/data: this\._spotsFor\(ws\)/.test(h));
});

console.log(`\nSpot hide rules: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
