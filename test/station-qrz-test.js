#!/usr/bin/env node
'use strict';
// #1343: a station's QRZ page from the JTCAT decode list (right-click menu),
// the JTCAT map (the JTCAT window's and the JTCAT Map pop-out's: call, name
// and grid, the call a QRZ link) and the JS8 window (right-click a call).
// lib/station-qrz.js holds the popup and the right-click lookup; the windows
// open the URL lib/qrz-link.js builds, through main's open-external allowlist.
// Run: node test/station-qrz-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { readSrc } = require('./_src');

const root = path.join(__dirname, '..');
const src = (p) => readSrc(path.join(root, p));
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.message || e)); }
}
function loadLib() {
  const p = path.join(root, 'lib', 'station-qrz.js');
  if (!fs.existsSync(p)) throw new Error('lib/station-qrz.js is missing');
  return require(p);
}
// A fake element: closest() walks up to the first one carrying the attribute.
function fakeEl(attrs, parent) {
  return {
    attrs: attrs || {}, parent: parent || null,
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    closest(sel) {
      const m = /^\[([a-z-]+)\]$/.exec(sel);
      for (let e = this; e; e = e.parent) if (m && e.getAttribute(m[1]) !== null) return e;
      return null;
    },
  };
}

(async () => {
  console.log('Station QRZ (#1343)');

  await test('popup: another station shows the call as a QRZ link, the grid and the name', () => {
    const S = loadLib();
    const h = S.popupHtml('W1AW', 'FN31', { name: 'Hiram', qsoButton: true });
    assert.ok(/<a href="#" class="jp-popup-qrz" data-call="W1AW"[^>]*>W1AW<\/a>/.test(h), h);
    assert.ok(h.includes('[FN31]') && h.includes('Hiram') && h.includes('jp-popup-qso'), h);
    assert.ok(h.includes('var(--accent-blue'), 'the link takes the theme link colour');
  });
  await test('popup: our own square has no link and no QSO button; no QSO button unless asked', () => {
    const S = loadLib();
    const me = S.popupHtml('K3SBP', 'FN20', { isMe: true, qsoButton: true });
    assert.ok(!me.includes('jp-popup-qrz') && !me.includes('jp-popup-qso') && me.includes('>K3SBP</b>'), me);
    assert.ok(!S.popupHtml('W1AW', 'FN31', {}).includes('jp-popup-qso'));
  });
  await test('popup: not a callsign gets no link; text is escaped', () => {
    const S = loadLib();
    assert.ok(!S.popupHtml('<...>', 'FN31', {}).includes('jp-popup-qrz'));
    const h = S.popupHtml('W1AW', 'FN31', { name: '<b>x</b>' });
    assert.ok(!h.includes('<b>x</b>') && h.includes('&lt;b&gt;x&lt;/b&gt;'));
  });
  await test('label and the QRZ name', () => {
    const S = loadLib();
    assert.strictEqual(S.label('W1AW', 'FN31', 'Hiram'), 'W1AW [FN31] Hiram');
    assert.strictEqual(S.label('W1AW', 'FN31', ''), 'W1AW [FN31]');
    assert.strictEqual(S.nameFromQrz({ fname: 'HIRAM P.', name: 'MAXIM' }), 'Hiram');
    assert.strictEqual(S.nameFromQrz({ nickname: 'Bud', fname: 'Hiram' }), 'Bud');
    assert.strictEqual(S.nameFromQrz({ name: 'MAXIM' }), 'Maxim');
    assert.strictEqual(S.nameFromQrz(null), '');
  });
  await test('right-click: the nearest data-qrz-call gives the QRZ page of the base call', () => {
    const S = loadLib();
    const btn = fakeEl({ 'data-qrz-call': 'W1AW/P' });
    assert.strictEqual(S.qrzUrlForTarget(fakeEl({}, btn)), 'https://www.qrz.com/db/W1AW');
    assert.strictEqual(S.qrzUrlForTarget(fakeEl({ 'data-qrz-call': '@ALLCALL' })), '');
    assert.strictEqual(S.qrzUrlForTarget(fakeEl({})), '');
    assert.strictEqual(S.qrzUrlForTarget(null), '');
  });

  await test('decode list: the right-click menu has "Open <call> on QRZ.com" and opens it', () => {
    const html = src('renderer/jtcat-popout.html');
    const js = src('renderer/jtcat-popout.js');
    assert.ok(/<div id="jp-row-menu"[^]*?id="jp-row-menu-qrz"[^]*?<\/div>/.test(html), 'menu item in the row menu');
    assert.ok(/\.jp-row-menu button\[hidden\] \{ display: none; \}/.test(html) || /\.jp-row-menu button\[hidden\]/.test(html), 'a hidden item stays hidden');
    assert.ok(/rowMenuQrz\.textContent = 'Open ' \+ call \+ ' on QRZ\.com'/.test(js));
    assert.ok(/rowMenuQrz\.addEventListener\('click'[\s\S]{0,200}QrzLink\.qrzUrl\(rowMenuCall\)[\s\S]{0,120}openExternal\(url\)/.test(js));
    // Double-click still answers; the menu stays on right-click.
    assert.ok(/row\.addEventListener\('dblclick'[\s\S]{0,120}onDecodeRowClick/.test(js));
    assert.ok(/row\.addEventListener\('contextmenu'[\s\S]{0,120}openRowMenu/.test(js));
  });

  // Script order: jtcat-parser.js, then qrz-link, then station-qrz, then the page.
  for (const page of ['jtcat-popout', 'jtcat-map-popout', 'js8call-popout']) {
    await test(page + '.html loads the QRZ helpers before its page script', () => {
      const html = src('renderer/' + page + '.html');
      const at = (s) => html.indexOf('<script src="' + s + '"></script>');
      const p = at('jtcat-parser.js'), q = at('../lib/qrz-link.js'), s = at('../lib/station-qrz.js'), pg = at(page + '.js');
      assert.ok(p > 0 && q > p && s > q && pg > s, [p, q, s, pg].join(','));
    });
  }

  await test('JTCAT Map pop-out: a station shows call, grid and name; the call opens QRZ', async () => {
    const S = loadLib();
    const rects = [];
    const opened = [];
    const shape = (kind) => function () {
      const o = { kind, handlers: {}, el: { classList: { add() {} }, style: {} },
        addTo() { return o; }, bindTooltip(t) { o.tooltip = t; return o; }, setTooltipContent(t) { o.tooltip = t; },
        bindPopup(h) { o.popup = h; return o; }, setPopupContent(h) { o.popup = h; },
        on(ev, f) { o.handlers[ev] = f; return o; }, setBounds() {}, setStyle() {}, setLatLngs() {},
        getElement() { return o.el; } };
      if (kind === 'rect') rects.push(o);
      return o;
    };
    const L = { map: () => ({ setView() { return this; } }), tileLayer: () => ({ addTo() {} }),
      layerGroup: () => ({ addTo() { return this; }, removeLayer() {} }), rectangle: shape('rect'), polyline: shape('polyline') };
    const h = {};
    const api = {
      minimize() {}, maximize() {}, close() {}, onPopoutTheme() {},
      getSettings: () => Promise.resolve({ myCallsign: 'K3SBP', grid: 'FN20jb' }),
      onJtcatDecode: (f) => { h.decode = f; }, onJtcatQsoState() {}, onJtcatTxStatus() {},
      qrzLookup: (c) => Promise.resolve(c === 'W1AW' ? { fname: 'HIRAM', name: 'MAXIM' } : null),
      openExternal: (u) => opened.push(u),
    };
    const el = () => ({ addEventListener() {}, style: {}, setAttribute() {}, removeAttribute() {} });
    const parser = require('../renderer/jtcat-parser.js');
    const sandbox = {
      window: { api }, document: { getElementById: el, addEventListener() {}, documentElement: el() },
      L, setTimeout, Date, Promise, console, JtcatParser: parser, MapArc: require('../lib/map-arc.js'),
      QrzLink: require('../lib/qrz-link.js'), StationQrz: S,
    };
    sandbox.window.window = sandbox.window;
    vm.createContext(sandbox);
    vm.runInContext(src('renderer/jtcat-map-popout.js'), sandbox);
    await new Promise((r) => setTimeout(r, 0));
    h.decode({ results: [{ text: 'CQ W1AW FN31' }] });
    await new Promise((r) => setTimeout(r, 0));
    const m = rects.find((r) => r.tooltip && r.tooltip.startsWith('W1AW'));
    assert.ok(m, 'a W1AW square');
    assert.strictEqual(m.tooltip, 'W1AW [FN31] Hiram');
    assert.ok(/class="jp-popup-qrz" data-call="W1AW"/.test(m.popup || '') && m.popup.includes('Hiram') && m.popup.includes('[FN31]'), m.popup);
    assert.ok(!m.popup.includes('jp-popup-qso'), 'the pop-out map only watches');
    // Open the popup and click the call.
    let click = null;
    const a = { dataset: { call: 'W1AW' }, addEventListener(ev, f) { if (ev === 'click') click = f; } };
    m.getPopup = () => ({ getElement: () => ({ querySelector: (s) => (s === '.jp-popup-qrz' ? a : null) }) });
    m.handlers.popupopen();
    click({ preventDefault() {} });
    assert.deepStrictEqual(opened, ['https://www.qrz.com/db/W1AW']);
  });

  await test('JS8 window: right-click a call opens its QRZ page', () => {
    const js = src('renderer/js8call-popout.js');
    assert.ok(/document\.addEventListener\('contextmenu'[\s\S]{0,200}StationQrz\.qrzUrlForTarget\(e\.target\)[\s\S]{0,160}openExternal\(url\)/.test(js));
    // Conversations, heard stations, the thread head and the band-activity sender carry the call.
    assert.ok(/b\.setAttribute\('data-qrz-call', t\.call \|\| ''\)/.test(js), 'conversation');
    assert.ok(/b\.setAttribute\('data-qrz-call', h\.call \|\| ''\)/.test(js), 'heard station');
    assert.ok(/headCall\.setAttribute\('data-qrz-call', th\.call \|\| ''\)/.test(js), 'thread head');
    assert.ok(/row\.querySelector\('\.f'\)\.setAttribute\('data-qrz-call', from\)/.test(js), 'band activity sender');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
