// Propagation map: a path that crosses the 180 line is cut at the map edge,
// not drawn as a line right across the map (2026-12-09, K3SBP: FT8 spots to
// VK/ZL drew bands across the southern map). lib/map-arc.js splitPath.
// Run:  node test/prop-map-dateline-test.js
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

// The great circle the two Propagation views draw (renderer/app.js).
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
const maxStep = (seg) => seg.slice(1).reduce((m, p, i) => Math.max(m, Math.abs(p[1] - seg[i][1])), 0);
const near = (a, b) => Math.abs(a - b) < 1e-9;

console.log('prop-map-dateline');

t('PA to Sydney: two pieces that meet at the map edge, no step across the map', () => {
  const arc = greatCircleArc(40.2, -76.9, -33.9, 151.2, 50);
  assert.ok(maxStep(arc) > 180, 'fixture: the raw arc must jump the 180 line');
  const pieces = MapArc.splitPath(arc);
  assert.strictEqual(pieces.length, 2);
  for (const seg of pieces) assert.ok(maxStep(seg) < 30, 'a piece still jumps across the map');
  const endA = pieces[0][pieces[0].length - 1], startB = pieces[1][0];
  assert.ok(near(Math.abs(endA[1]), 180) && near(Math.abs(startB[1]), 180), 'pieces must end on the 180 line');
  assert.ok(near(endA[0], startB[0]), 'pieces must meet at the same latitude');
  assert.deepStrictEqual(pieces[0][0], arc[0]);
  assert.deepStrictEqual(pieces[1][pieces[1].length - 1], arc[arc.length - 1]);
});
t('a path that does not cross comes back as one piece, the same points', () => {
  const arc = greatCircleArc(40.2, -76.9, 51.5, -0.1, 50);
  assert.deepStrictEqual(MapArc.splitPath(arc), [arc]);
});
t('Sydney to PA (the other way) also cuts cleanly', () => {
  const pieces = MapArc.splitPath(greatCircleArc(-33.9, 151.2, 40.2, -76.9, 50));
  assert.strictEqual(pieces.length, 2);
  for (const seg of pieces) assert.ok(maxStep(seg) < 30);
});
t('segments() is unchanged by sharing the cut', () => {
  const pieces = MapArc.segments(-27.5, 153.0, 31.0, -97.0, 20, 0.2);
  assert.strictEqual(pieces.length, 2);
  assert.deepStrictEqual(MapArc.segments(40, -76, 51, 0, 1, 0), [[[40, -76], [51, 0]]]);
});
t('empty and one-point input', () => {
  assert.deepStrictEqual(MapArc.splitPath([]), []);
  assert.deepStrictEqual(MapArc.splitPath([[1, 2]]), [[[1, 2]]]);
});

const root = path.join(__dirname, '..');
const read = (f) => readSrc(path.join(root, f));
t('both Propagation views cut their arcs and load lib/map-arc.js first', () => {
  const app = read('renderer/app.js');
  const i = app.indexOf('greatCircleArc(rbnHomePos.lat');
  assert.ok(i > 0 && /MapArc\.splitPath\(arcPoints\)/.test(app.slice(i, i + 400)), 'main window Propagation arcs must go through MapArc.splitPath');
  const pop = read('renderer/prop-popout.js');
  const j = pop.indexOf('greatCircleArc(homePos.lat');
  assert.ok(j > 0 && /MapArc\.splitPath\(arcPoints\)/.test(pop.slice(j, j + 400)), 'Propagation pop-out arcs must go through MapArc.splitPath');
  const html = read('renderer/index.html');
  assert.ok(html.indexOf('../lib/map-arc.js') > 0 && html.indexOf('../lib/map-arc.js') < html.indexOf('<script src="app.js"'));
  const ph = read('renderer/prop-popout.html');
  assert.ok(ph.indexOf('../lib/map-arc.js') > 0 && ph.indexOf('../lib/map-arc.js') < ph.indexOf('prop-popout.js"'));
});

if (failures) { console.error(`\n${failures} prop-map-dateline test(s) FAILED`); process.exit(1); }
console.log('\nprop-map-dateline: all passed');
