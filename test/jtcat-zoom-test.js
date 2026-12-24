'use strict';
// #684: the JTCAT window remembers its zoom, and a remembered zoom never opens
// a window with less room than it had when the zoom was chosen.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { readSrc } = require('./_src');

const read = (f) => readSrc(path.join(__dirname, '..', f)).replace(/\r\n/g, '\n');
const js = read('renderer/jtcat-popout.js');
const start = js.indexOf('// --- Zoom (Ctrl+/Ctrl-) ---');
const block = js.slice(start, js.indexOf('// --- VFO Lock', start));

// The window's own zoom code, run against a stand-in page. One call = one opening.
function open(store, size) {
  let zoom = 1;
  let onKey = null;
  let picks = 0;
  let painted = 0;
  const win = {
    api: { getZoom: () => zoom, setZoom: (z) => { zoom = z; } },
    get innerWidth() { return size[0] / zoom; },
    get innerHeight() { return size[1] / zoom; },
  };
  const doc = { addEventListener: (type, fn) => { if (type === 'keydown') onKey = fn; } };
  const localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  };
  let Z;
  try { Z = require('../lib/jtcat-zoom'); } catch { Z = undefined; }
  new Function('window', 'document', 'localStorage', 'JtcatZoom', 'scheduleJpLayout', 'resizeWaterfall', block)(
    win, doc, localStorage, Z, () => { picks++; }, () => { painted++; });
  return {
    zoom: () => Math.round(zoom * 100) / 100,
    picks: () => picks,
    key: (key, mod = { ctrlKey: true }) => {
      let prevented = false;
      onKey({ key, ...mod, preventDefault: () => { prevented = true; } });
      return prevented;
    },
  };
}

test('the zoom comes back the next time the window opens', () => {
  const store = {};
  const a = open(store, [1100, 700]);
  assert.strictEqual(a.zoom(), 1);
  a.key('+'); a.key('='); a.key('+');
  assert.strictEqual(a.zoom(), 1.3);
  assert.strictEqual(open(store, [1100, 700]).zoom(), 1.3);
  const b = open(store, [1100, 700]);
  for (let i = 0; i < 5; i++) b.key('-');
  assert.strictEqual(b.zoom(), 0.8);
  assert.strictEqual(open(store, [1100, 700]).zoom(), 0.8);
});

test('Ctrl and 0 is remembered too, and the keys stop at 50 and 200 percent', () => {
  const store = {};
  const a = open(store, [1100, 700]);
  for (let i = 0; i < 20; i++) a.key('+');
  assert.strictEqual(a.zoom(), 2);
  for (let i = 0; i < 30; i++) a.key('-');
  assert.strictEqual(a.zoom(), 0.5);
  a.key('0');
  assert.strictEqual(a.zoom(), 1);
  assert.strictEqual(open(store, [1100, 700]).zoom(), 1);
});

test('a chosen zoom comes back in the same window, however tight; a smaller window gets less of it', () => {
  const store = {};
  const small = open(store, [760, 480]);
  for (let i = 0; i < 10; i++) small.key('+');
  assert.strictEqual(open(store, [760, 480]).zoom(), 2, 'the operator chose it at this size');

  const wide = {};
  const big = open(wide, [2560, 1400]);
  for (let i = 0; i < 10; i++) big.key('+');
  assert.strictEqual(open(wide, [1100, 700]).zoom(), 1.4, 'room for 760 x 480');
  assert.strictEqual(open(wide, [760, 480]).zoom(), 1);
  assert.strictEqual(open(wide, [2560, 1400]).zoom(), 2, 'and in full again on the large one');
});

test('a damaged saved value opens at 100 percent', () => {
  for (const bad of ['', 'abc', 'null', '{}', '{"zoom":"x"}', '{"zoom":0}', '{"zoom":-3}']) {
    assert.strictEqual(open({ 'potacat-jtcat-popout-zoom': bad }, [1100, 700]).zoom(), 1, bad);
  }
  assert.strictEqual(open({ 'potacat-jtcat-popout-zoom': '{"zoom":99,"w":760,"h":480}' }, [3840, 2100]).zoom(), 2);
});

test('other keys pass through, and every zoom key re-picks the layout', () => {
  const a = open({}, [1100, 700]);
  const before = a.picks();
  assert.strictEqual(a.key('a'), false);
  assert.strictEqual(a.key('+', {}), false);
  assert.strictEqual(a.picks(), before);
  for (const k of ['+', '-', '0']) assert.strictEqual(a.key(k), true);
  assert.strictEqual(a.picks(), before + 3);
});

test('wiring: the window loads the module, and its minimum is the one main.js sets', () => {
  const html = read('renderer/jtcat-popout.html');
  assert.ok(html.indexOf('lib/jtcat-zoom.js') !== -1 && html.indexOf('lib/jtcat-zoom.js') < html.indexOf('src="jtcat-popout.js"'));
  assert.ok(/rememberWindowPlace\(jtcatPopoutWin, 'jtcatPopoutBounds', \{ minWidth: 760, minHeight: 480 \}\)/.test(read('main.js')));
  assert.ok(/ROOM_W = 760, ROOM_H = 480/.test(read('lib/jtcat-zoom.js')));
});
