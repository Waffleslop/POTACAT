#!/usr/bin/env node
'use strict';
const { readSrc } = require('./_src');
// The JTCAT map pop-out draws the QSO arcs the JTCAT window's inline map does
// (TacticalIndex 2026-10-26: the pop-out had no "transmission routes"). It
// never registered our own station, so every arc to or from us returned early.
// Drives the real pop-out script against a fake Leaflet and a fake window.api.
// Run: node test/jtcat-map-popout-arcs-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}

function harness() {
  const polylines = [];
  const layer = () => ({ addTo() { return this; }, removeLayer() {} });
  const shape = (kind) => function () {
    const o = { kind, el: { classList: { add() {}, remove() {} }, style: {} },
      addTo() { return o; }, bindTooltip() { return o; }, setTooltipContent() {}, bindPopup() { return o; }, setPopupContent() {}, on() { return o; }, setBounds() {}, setStyle() {},
      setLatLngs(ll) { o.latlngs = ll; }, getLatLngs() { return []; }, getElement() { return o.el; } };
    o.latlngs = arguments[0];
    if (kind === 'polyline') polylines.push(o);
    return o;
  };
  const L = {
    map: () => ({ setView() { return this; } }),
    tileLayer: () => ({ addTo() {} }),
    layerGroup: layer,
    rectangle: shape('rect'),
    polyline: shape('polyline'),
  };
  const h = {};
  const api = {
    minimize() {}, maximize() {}, close() {}, onPopoutTheme() {},
    getSettings: () => Promise.resolve({ myCallsign: 'K3SBP', grid: 'FN20jb' }),
    onJtcatDecode: (f) => { h.decode = f; },
    onJtcatQsoState: (f) => { h.qso = f; },
    onJtcatTxStatus: (f) => { h.tx = f; },
  };
  const el = () => ({ addEventListener() {}, style: {}, setAttribute() {}, removeAttribute() {} });
  const sandbox = {
    window: { api, JtcatParser: require('../renderer/jtcat-parser.js'), MapArc: require('../lib/map-arc.js') },
    document: { getElementById: el, addEventListener() {}, documentElement: el() },
    QrzLink: require('../lib/qrz-link.js'), StationQrz: require('../lib/station-qrz.js'),
    L, setTimeout, Date, Promise, console, JtcatParser: require('../renderer/jtcat-parser.js'),
    MapArc: require('../lib/map-arc.js'),
  };
  sandbox.window.window = sandbox.window;
  vm.createContext(sandbox);
  vm.runInContext(readSrc(path.join(__dirname, '..', 'renderer', 'jtcat-map-popout.js')), sandbox);
  return { h, polylines };
}

(async () => {
  console.log('JTCAT map pop-out arcs');
  await test('an arc to the station we are working is drawn', async () => {
    const { h, polylines } = harness();
    await new Promise((r) => setTimeout(r, 0)); // settings → home station
    h.decode({ results: [{ text: 'CQ W1AW FN31' }] });
    h.qso({ phase: 'reply', call: 'W1AW', grid: 'FN31' });
    assert.strictEqual(polylines.length, 1, 'one arc us -> W1AW');
    h.tx({ state: 'tx' });
    assert.strictEqual(polylines.length, 1, 'the same arc is reused, not stacked');
  });
  await test('an arc between two other stations still draws', async () => {
    const { h, polylines } = harness();
    await new Promise((r) => setTimeout(r, 0));
    h.decode({ results: [{ text: 'CQ W1AW FN31' }, { text: 'W1AW N0KAH EN34' }] });
    assert.strictEqual(polylines.length, 1);
  });
  // #1187 (VK4KTW): Brisbane to Texas went the long way, west across Africa.
  // The line must cross the Pacific, and any piece cut at the 180 line must
  // never jump across the map.
  function pieces(latlngs) {
    return Array.isArray(latlngs[0]) && Array.isArray(latlngs[0][0]) ? latlngs : [latlngs];
  }
  function assertShortWay(latlngs) {
    const segs = pieces(latlngs);
    for (const seg of segs) {
      for (let i = 0; i < seg.length; i++) {
        const lon = seg[i][1];
        assert.ok(!(lon > -60 && lon < 60), 'point at longitude ' + lon.toFixed(1) + ' crosses Africa or the Atlantic');
        if (i) assert.ok(Math.abs(lon - seg[i - 1][1]) < 180, 'a piece jumps ' + Math.abs(lon - seg[i - 1][1]).toFixed(0) + ' degrees');
      }
    }
  }
  await test('#1187: a Brisbane (QG62) to Texas (EM12) arc crosses the Pacific', async () => {
    const { h, polylines } = harness();
    await new Promise((r) => setTimeout(r, 0));
    h.decode({ results: [{ text: 'CQ VK4KTW QG62' }, { text: 'VK4KTW W5AAA EM12' }] });
    assert.strictEqual(polylines.length, 1);
    assertShortWay(polylines[0].latlngs);
  });
  await test('#1187: the shared arc cuts at the 180 line and meets the edge', () => {
    const MapArc = require('../lib/map-arc.js');
    for (const [n, bulge] of [[32, 0.2], [1, 0]]) {
      const segs = MapArc.segments(-27.5, 153, 32.5, -97, n, bulge);
      assertShortWay(segs);
      assert.strictEqual(segs.length, 2, 'two pieces, one each side of the 180 line');
      assert.strictEqual(segs[0][segs[0].length - 1][1], 180);
      assert.strictEqual(segs[1][0][1], -180);
      assert.strictEqual(segs[0][segs[0].length - 1][0], segs[1][0][0], 'the pieces meet');
      assert.deepStrictEqual(segs[0][0], [-27.5, 153]);
      const last = segs[1][segs[1].length - 1];
      assert.ok(Math.abs(last[0] - 32.5) < 1e-9 && Math.abs(last[1] + 97) < 1e-9);
    }
  });
  await test('#1187: a short path is one piece with the same points as before', () => {
    const MapArc = require('../lib/map-arc.js');
    // The old JTCAT arc, for a path that does not cross the 180 line.
    function oldArc(lat1, lon1, lat2, lon2) {
      const points = [];
      const dLat = lat2 - lat1, dLon = lon2 - lon1;
      const dist = Math.sqrt(dLat * dLat + dLon * dLon);
      const bulge = dist * 0.2;
      const perpLat = -dLon / (dist || 1), perpLon = dLat / (dist || 1);
      for (let i = 0; i <= 32; i++) {
        const t = i / 32;
        const offset = 4 * t * (1 - t) * bulge;
        points.push([lat1 + dLat * t + perpLat * offset, lon1 + dLon * t + perpLon * offset]);
      }
      return points;
    }
    for (const [a, b, c, d] of [[40.5, -74, 51.5, 0], [-27.5, 153, 51.5, 0], [35, 139, -33.9, 151]]) {
      const segs = MapArc.segments(a, b, c, d, 32, 0.2);
      assert.strictEqual(segs.length, 1);
      const old = oldArc(a, b, c, d);
      assert.strictEqual(segs[0].length, old.length);
      segs[0].forEach((p, i) => { assert.ok(Math.abs(p[0] - old[i][0]) < 1e-9 && Math.abs(p[1] - old[i][1]) < 1e-9); });
    }
    assert.deepStrictEqual(MapArc.segments(10, 20, 30, 40, 1, 0), [[[10, 20], [30, 40]]]);
  });
  await test('#1187: both JTCAT maps and the WSPR lines use the shared arc', () => {
    for (const page of ['jtcat-popout', 'jtcat-map-popout']) {
      const html = readSrc(path.join(__dirname, '..', 'renderer', page + '.html'));
      assert.ok(html.includes('<script src="../lib/map-arc.js"></script>'), page + '.html loads lib/map-arc.js');
      const js = readSrc(path.join(__dirname, '..', 'renderer', page + '.js'));
      assert.ok(!/dLon = lon2 - lon1/.test(js), page + '.js has no unwrapped longitude gap');
      assert.ok(/MapArc\.segments\(/.test(js), page + '.js draws with MapArc.segments');
    }
    const js = readSrc(path.join(__dirname, '..', 'renderer', 'jtcat-popout.js'));
    assert.ok(!/L\.polyline\(\[\[home\.lat, home\.lon\]/.test(js), 'WSPR lines are not plain two-point lines');
  });
  await test('the pop-out loads the shared CQ parser', () => {
    const html = readSrc(path.join(__dirname, '..', 'renderer', 'jtcat-map-popout.html'));
    // Before the page script; the QRZ helpers (#1343) may sit between them.
    const parser = html.indexOf('<script src="jtcat-parser.js"></script>');
    assert.ok(parser > 0 && parser < html.indexOf('<script src="jtcat-map-popout.js">'));
  });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
