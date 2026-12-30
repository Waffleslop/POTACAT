// Activation maps: an arc from the park to a contact across the 180 line
// (US park to VK/ZL) ends on the contact's marker, which sits on the world
// copy nearest the park, instead of jumping across the map to the other copy
// (2026-12-09, K3SBP). lib/map-arc.js unwrapPath.
// Run:  node test/activation-map-dateline-test.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { readSrc } = require('./_src');
const MapArc = require('../lib/map-arc');

let failures = 0;
function t(name, fn) {
  try { fn(); console.log('  ok  ' + name); }
  catch (e) { failures++; console.error('  FAIL ' + name + '\n    ' + e.message); }
}

// The great circle the Activation map draws (renderer/app.js).
function greatCircleArc(lat1, lon1, lat2, lon2, n) {
  const r = Math.PI / 180, g = 180 / Math.PI;
  const p1 = lat1 * r, l1 = lon1 * r, p2 = lat2 * r, l2 = lon2 * r;
  const d = Math.acos(Math.min(1, Math.max(-1, Math.sin(p1) * Math.sin(p2) + Math.cos(p1) * Math.cos(p2) * Math.cos(l2 - l1))));
  if (d < 1e-10) return [[lat1, lon1], [lat2, lon2]];
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const f = i / n, a = Math.sin((1 - f) * d) / Math.sin(d), b = Math.sin(f * d) / Math.sin(d);
    const x = a * Math.cos(p1) * Math.cos(l1) + b * Math.cos(p2) * Math.cos(l2);
    const y = a * Math.cos(p1) * Math.sin(l1) + b * Math.cos(p2) * Math.sin(l2);
    const z = a * Math.sin(p1) + b * Math.sin(p2);
    pts.push([Math.atan2(z, Math.sqrt(x * x + y * y)) * g, Math.atan2(y, x) * g]);
  }
  return pts;
}
// renderer/app.js wrapLon: the copy of lon nearest the park, where the marker goes.
function wrapLon(refLon, lon) {
  let best = lon, bestDist = Math.abs(lon - refLon);
  for (const offset of [-360, 360]) {
    if (Math.abs(lon + offset - refLon) < bestDist) { best = lon + offset; bestDist = Math.abs(best - refLon); }
  }
  return best;
}
const maxStep = (seg) => seg.slice(1).reduce((m, p, i) => Math.max(m, Math.abs(p[1] - seg[i][1])), 0);
const near = (a, b) => Math.abs(a - b) < 1e-6;

console.log('activation-map-dateline');

// [park lat, park lon, contact lat, contact lon]
const crossing = {
  'PA park to Sydney (VK2)': [40.2, -76.9, -33.9, 151.2],
  'Oregon park to Auckland (ZL1)': [45.5, -122.7, -36.8, 174.8],
  'Texas park to Tokyo (JA1)': [30.3, -97.7, 35.7, 139.7],
  'Sydney park to PA contact': [-33.9, 151.2, 40.2, -76.9],
  'Alaska park to Kamchatka (UA0)': [61.2, -149.9, 53.0, 158.7],
};
for (const [name, [pLat, pLon, lat, lon]] of Object.entries(crossing)) {
  t(name + ': one line from the park to the marker, no step across the map', () => {
    const cLon = wrapLon(pLon, lon);
    const raw = greatCircleArc(pLat, pLon, lat, cLon, 50);
    assert.ok(maxStep(raw) > 180, 'fixture: the raw arc must jump the 180 line');
    const arc = MapArc.unwrapPath(raw);
    assert.strictEqual(arc.length, raw.length);
    assert.ok(maxStep(arc) < 30, 'the arc still jumps across the map');
    assert.ok(near(arc[0][0], pLat) && near(arc[0][1], pLon), 'the arc must start on the park');
    const end = arc[arc.length - 1];
    assert.ok(near(end[0], lat) && near(end[1], cLon), `the arc must end on the marker (${lat}, ${cLon}), got (${end[0]}, ${end[1]})`);
  });
}
t('a jittered marker past the 180 line still gets its arc', () => {
  const cLon = wrapLon(-76.9, 151.2) - 0.9; // golden-angle jitter moves the marker, not the arc rule
  const arc = MapArc.unwrapPath(greatCircleArc(40.2, -76.9, -33.6, cLon, 50));
  assert.ok(near(arc[arc.length - 1][1], cLon));
  assert.ok(maxStep(arc) < 30);
});
t('an arc that does not cross comes back with the same points', () => {
  const raw = greatCircleArc(40.2, -76.9, 51.5, -0.1, 50);
  assert.deepStrictEqual(MapArc.unwrapPath(raw), raw);
});
t('empty and one-point input; splitPath unchanged', () => {
  assert.deepStrictEqual(MapArc.unwrapPath([]), []);
  assert.deepStrictEqual(MapArc.unwrapPath([[1, 2]]), [[1, 2]]);
  assert.strictEqual(MapArc.splitPath(greatCircleArc(40.2, -76.9, -33.9, 151.2, 50)).length, 2);
});

const root = path.join(__dirname, '..');
const read = (f) => readSrc(path.join(root, f));
function usesUnwrap(file, anchor) {
  const src = read(file);
  const i = src.indexOf(anchor);
  assert.ok(i > 0, `${file}: anchor not found: ${anchor}`);
  const line = src.slice(src.lastIndexOf('\n', i), src.indexOf('\n', i));
  assert.ok(/MapArc\.unwrapPath\(greatCircleArc\(/.test(line), `${file}: the arc at "${anchor}" must go through MapArc.unwrapPath`);
}
t('every activation map unwraps its arcs to the marker copy', () => {
  usesUnwrap('renderer/app.js', 'const arcPoints = MapArc.unwrapPath(greatCircleArc(parkLat');
  usesUnwrap('renderer/app.js', 'const arcPts = MapArc.unwrapPath(greatCircleArc(parkLat');
  usesUnwrap('renderer/remote.js', 'greatCircleArc([data.park.lat, data.park.lon], ll');
  usesUnwrap('renderer/actmap-popout.js', 'greatCircleArc(lat1, lon1, lat2, lon2, 50)');
  assert.ok(!/greatCircleArc\(parkLat, parkLon, cLat, cLon, 50\);/.test(read('renderer/app.js').replace(/MapArc\.unwrapPath\(greatCircleArc\(parkLat, parkLon, cLat, cLon, 50\)\);/g, '')),
    'renderer/app.js: an activation arc is drawn without MapArc.unwrapPath');
});
t('the pages that draw them load lib/map-arc.js first', () => {
  const html = read('renderer/index.html');
  assert.ok(html.indexOf('../lib/map-arc.js') > 0 && html.indexOf('../lib/map-arc.js') < html.indexOf('<script src="app.js"'));
  const pop = read('renderer/actmap-popout.html');
  assert.ok(pop.indexOf('../lib/map-arc.js') > 0 && pop.indexOf('../lib/map-arc.js') < pop.indexOf('actmap-popout.js"'));
  const remote = read('renderer/remote.html');
  assert.ok(remote.includes('<!-- map-arc-js -->'), 'ECHOCAT Web needs the map-arc marker');
  assert.ok(remote.indexOf('<!-- map-arc-js -->') < remote.indexOf('<script src="remote.js">'));
  assert.ok(read('lib/remote-server.js').includes("['map-arc-js', 'map-arc.js']"), 'remote-server must inline lib/map-arc.js');
});

if (failures) { console.error(`\n${failures} activation-map-dateline test(s) FAILED`); process.exit(1); }
console.log('\nactivation-map-dateline: all passed');
