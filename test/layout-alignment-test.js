'use strict';
const { readSrc } = require('./_src');
// Rendered row-alignment test (2026-10-22). Two layout bugs reached users in
// 1.11.7–1.13.0 while every test passed, because no test looked at a page:
//   - a CW speed added a SECOND grid cell to some spot rows, shifting every
//     later column and the S/H/L buttons;
//   - FT4's dB reached the screen as "+10.9874995727539", widening its cell.
// This renders the real row builders (lib/spot-row.js, lib/decode-row.js)
// with the real stylesheets in hidden Electron windows (test/layout/harness.js)
// at stated viewports (390, 520, 900 and 1100 px wide, 900 px tall; the harness
// sets them, so the display of the machine running this plays no part)
// and checks that every column starts at the same x on every row, no row
// wraps, and every number on screen is formatted.
//
// Needs Electron (devDependency) and, on Linux CI, a display: the CI job runs
// it under xvfb-run with LAYOUT_REQUIRED=1, which turns "could not run" into a
// failure. Locally without Electron it says SKIP.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const SpotRow = require('../lib/spot-row');

const ROOT = path.join(__dirname, '..');
const required = process.env.LAYOUT_REQUIRED === '1';
let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failures.push(name); console.log('  FAIL ' + name + '\n       ' + String(e.message).split('\n').join('\n       ')); }
}

// ---------------------------------------------------------------------------
// 1. The pages must use the shared builders — a fork is a row the test cannot see.
// ---------------------------------------------------------------------------
const web = readSrc(path.join(ROOT, 'renderer', 'remote.js'));
const webHtml = readSrc(path.join(ROOT, 'renderer', 'remote.html'));
const pop = readSrc(path.join(ROOT, 'renderer', 'jtcat-popout.js'));
const popHtml = readSrc(path.join(ROOT, 'renderer', 'jtcat-popout.html'));
const server = readSrc(path.join(ROOT, 'lib', 'remote-server.js'));

test('ECHOCAT Web builds spot rows and decode rows only through the shared modules', () => {
  assert.ok(/SpotRow\.spotRowHtml\(/.test(web), 'renderSpots uses SpotRow.spotRowHtml');
  assert.ok(/DecodeRow\.webRowInner\(/.test(web), 'decode rows use DecodeRow.webRowInner');
  assert.strictEqual((web.match(/DecodeRow\.txRowInner\(/g) || []).length, 2, 'both TX rows use DecodeRow.txRowInner');
  assert.ok(!/class="spot-(freq|mode|dist|skip-btn)/.test(web.replace(/\/\/.*$/gm, '')), 'no hand-built spot cells left in remote.js');
  assert.ok(!/class="ft8-(db|dt|df)">/.test(web), 'no hand-built decode number cells left in remote.js');
  assert.ok(/<!-- spot-row-js -->/.test(webHtml) && /<!-- decode-row-js -->/.test(webHtml), 'placeholders in remote.html');
  assert.ok(/\['spot-row-js', 'spot-row\.js'\]/.test(server) && /\['decode-row-js', 'decode-row\.js'\]/.test(server), 'remote-server inlines both');
});

test('the JTCAT window builds Stations rows only through DecodeRow (#557)', () => {
  assert.ok(/<script src="\.\.\/lib\/jtcat-stations\.js"><\/script>/.test(popHtml), 'jtcat-popout.html loads lib/jtcat-stations.js');
  assert.ok(/DecodeRow\.stationRowInner\(/.test(pop) && /DecodeRow\.stationHeaderInner\(/.test(pop), 'rows and header from DecodeRow');
  assert.ok(!/class="jp-st-(call|need|calling|park|grid|country|state|db|df|age|mark[\w-]*)"/.test(pop), 'no hand-built station cells or marks');
});

test('the JTCAT window builds decode rows only through DecodeRow', () => {
  assert.ok(/<script src="\.\.\/lib\/decode-row\.js"><\/script>/.test(popHtml), 'jtcat-popout.html loads lib/decode-row.js');
  assert.strictEqual((pop.match(/DecodeRow\.popoutRowInner\(/g) || []).length, 2, 'Band Activity and My Activity rows');
  assert.ok(/DecodeRow\.txRowInner\(data\.message, 'jp'/.test(pop), 'TX row');
  assert.ok(!/class="jp-(db|dt|df)">' \+/.test(pop), 'no hand-built number cells left');
});

test('the server serves the page with both modules inlined (no placeholder left)', () => {
  // Rebuild the inline the way remote-server does, on the real files.
  let html = webHtml;
  for (const [mark, file] of [['freq-dots-js', 'freq-dots.js'], ['spot-row-js', 'spot-row.js'], ['decode-row-js', 'decode-row.js']]) {
    const js = readSrc(path.join(ROOT, 'lib', file));
    html = html.replace('<!-- ' + mark + ' -->', () => '<script>\n' + js + '\n</script>');
  }
  assert.ok(!/<!-- ((spot|decode)-row|freq-dots)-js -->/.test(html));
  assert.ok(html.indexOf('root.FreqDots = factory()') < html.indexOf('root.SpotRow = factory('), 'the frequency formatter loads before the spot rows that use it');
  assert.ok(html.indexOf('root.SpotRow = factory(') < html.indexOf('src="remote.js"') || !/src="remote\.js"/.test(html), 'modules load before remote.js');
});

test('the mode column keeps enough room for SSB and CW speed badges', () => {
  assert.ok(SpotRow.SPOT_COL_WIDTHS.mode >= 56,
    `mode track is ${SpotRow.SPOT_COL_WIDTHS.mode}px; SSB and CW speed need at least 56px`);
});

// ---------------------------------------------------------------------------
// 2. Render and measure.
// ---------------------------------------------------------------------------
let electronPath = null;
try { electronPath = require('electron'); } catch { electronPath = null; }
let data = null;
let skipReason = '';
if (!electronPath || typeof electronPath !== 'string' || !fs.existsSync(electronPath)) {
  skipReason = 'Electron binary not installed (npm install)';
} else {
  const res = spawnSync(electronPath, [path.join(__dirname, 'layout', 'harness.js'), '--no-sandbox'], {
    cwd: ROOT, encoding: 'utf8', timeout: 120000, env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
  });
  const line = String(res.stdout || '').split(/\r?\n/).find(l => l.startsWith('LAYOUT_JSON:'));
  const err = String(res.stdout || '').split(/\r?\n/).find(l => l.startsWith('LAYOUT_ERROR:'));
  if (line) data = JSON.parse(line.slice('LAYOUT_JSON:'.length));
  else skipReason = (err || ('harness produced no result; exit ' + res.status + ' ' + (res.error ? res.error.message : '') + '\n' + String(res.stderr || '').slice(-800))).trim();
}

const PX = 1; // tolerance in px

function columnsAligned(rows, label) {
  const n = rows[0].cells.length;
  for (const r of rows) assert.strictEqual(r.cells.length, n, `${label}: row "${r.id}" has ${r.cells.length} cells, the first row has ${n} — a cell was added or dropped`);
  for (let i = 0; i < n; i++) {
    const x0 = rows[0].cells[i].left;
    for (const r of rows) {
      assert.ok(Math.abs(r.cells[i].left - x0) <= PX,
        `${label}: column ${i + 1} ("${rows[0].cells[i].cls}") starts at x=${r.cells[i].left} on row "${r.id}" but x=${x0} on "${rows[0].id}"`);
    }
  }
}
function oneLine(rows, label) {
  const heights = rows.map(r => r.box.height).sort((a, b) => a - b);
  const median = heights[Math.floor(heights.length / 2)];
  for (const r of rows) {
    assert.ok(r.box.height <= median + PX, `${label}: row "${r.id}" is ${r.box.height}px tall, others ${median}px — something wrapped`);
    for (const c of r.cells) {
      assert.ok(c.top < r.box.top + r.box.height - 2, `${label}: cell "${c.cls}" on row "${r.id}" sits below the row's first line`);
    }
  }
}
function cellByPrefix(r, prefix, key) { return r.cells.find(c => c.cls.split(/\s+/).includes(prefix + '-' + key)); }
function decodeColumns(rows, prefix, label) {
  for (const key of ['db', 'dt', 'df', 'msg']) {
    const xs = rows.map(r => ({ id: r.id, c: cellByPrefix(r, prefix, key) }));
    for (const { id, c } of xs) assert.ok(c, `${label}: row "${id}" has no ${prefix}-${key} cell`);
    const x0 = xs[0].c.left;
    for (const { id, c } of xs) {
      assert.ok(Math.abs(c.left - x0) <= PX, `${label}: ${prefix}-${key} starts at x=${c.left} on row "${id}" but x=${x0} on "${xs[0].id}"`);
    }
  }
}
function decodeNumbers(rows, prefix, label) {
  for (const r of rows) {
    const db = cellByPrefix(r, prefix, 'db').text, dt = cellByPrefix(r, prefix, 'dt').text, df = cellByPrefix(r, prefix, 'df').text;
    assert.ok(/^([+-]\d{1,2}|TX)$/.test(db), `${label}: dB "${db}" on row "${r.id}" is not a whole signed number`);
    assert.ok(/^([+-]\d{1,2}\.\d)?$/.test(dt), `${label}: DT "${dt}" on row "${r.id}" is not one-decimal`);
    assert.ok(/^(\d{1,4}|--)?$/.test(df), `${label}: DF "${df}" on row "${r.id}" is not whole Hz`);
  }
}
function stationNumbers(rows, label) {
  for (const r of rows) {
    const db = cellByPrefix(r, 'jp', 'st-db').text, df = cellByPrefix(r, 'jp', 'st-df').text, age = cellByPrefix(r, 'jp', 'st-age').text;
    assert.ok(/^([+-]\d{1,2})?$/.test(db), `${label}: dB "${db}" on row "${r.id}" is not a whole signed number`);
    assert.ok(/^(\d{1,4})?$/.test(df), `${label}: Hz "${df}" on row "${r.id}" is not whole Hz`);
    assert.ok(/^\d{1,2}[sm]$/.test(age), `${label}: age "${age}" on row "${r.id}" is not like 12s or 3m`);
  }
}
function spotNumbers(rows, label) {
  for (const r of rows) {
    for (const c of r.cells) {
      if (/spot-freq/.test(c.cls)) assert.ok(/^(\d+\.\d{3}\.\d{2})?$/.test(c.text), `${label}: freq "${c.text}" on "${r.id}" is not written the VFO way (14.074.00)`);
      if (/spot-dist/.test(c.cls)) assert.ok(/^(\d+(mi|km)|\d+(\.\d)?k)?$/.test(c.text), `${label}: distance "${c.text}" on "${r.id}"`);
      if (/spot-zone/.test(c.cls)) assert.ok(/^(\d{1,2}|—)$/.test(c.text), `${label}: zone "${c.text}" on "${r.id}"`);
    }
  }
}
function spotModesFit(rows, label) {
  for (const r of rows) {
    const c = cellByPrefix(r, 'spot', 'mode');
    if (!c) continue;
    const available = c.cw - c.paddingX;
    assert.ok(c.textWidth <= available + PX,
      `${label}: mode label "${c.text}" on "${r.id}" is clipped (${c.textWidth}px of text in ${available}px)`);
  }
}

if (!data) {
  const msg = 'rendered checks not run: ' + skipReason;
  if (required) { failures.push('rendered layout'); console.log('  FAIL ' + msg); }
  else console.log('  SKIP ' + msg);
} else {
  const keys = Object.keys(data);
  test('every surface was rendered', () => {
    for (const want of ['spots', 'decodes', 'band', 'mine', 'stations']) assert.ok(keys.some(k => k.endsWith('-' + want)), 'missing ' + want);
  });
  // Each render names its width in its key ("jtcat-900-"). The page must really
  // have been that wide: on a display narrower than the width, a window alone is
  // cut down to the display and the columns below are measured at the wrong size.
  test('every page was measured at the viewport its name states, 900 px tall', () => {
    const views = keys.filter(k => k.endsWith('-viewport'));
    assert.ok(views.length >= 10, 'a viewport is reported for every render (' + views.length + ' found)');
    for (const k of views) {
      const want = Number((/-(\d+)-/.exec(k) || [])[1]);
      assert.ok(want > 0, k + ': no width in the name');
      assert.deepStrictEqual(data[k], { width: want, height: 900 }, `${k}: laid out at ${data[k].width}x${data[k].height}, not ${want}x900`);
    }
  });
  for (const k of keys.filter(k => k.endsWith('-spots'))) {
    test(`${k}: one cell per column, same x on every row, one line, formatted numbers`, () => {
      columnsAligned(data[k], k); oneLine(data[k], k); spotNumbers(data[k], k); spotModesFit(data[k], k);
    });
  }
  for (const k of keys.filter(k => k.endsWith('-decodes'))) {
    test(`${k}: dB/DT/DF/message line up (TX rows too), one line, formatted numbers`, () => {
      decodeColumns(data[k], 'ft8', k); oneLine(data[k], k); decodeNumbers(data[k], 'ft8', k);
    });
  }
  // Stations view (#557): the header is the first row, so every title must sit
  // over its column; one line each; whole dB and Hz; ages like 12s or 3m.
  for (const k of keys.filter(k => k.endsWith('-stations'))) {
    test(`${k}: header and station rows, same x for every column, one line, formatted numbers`, () => {
      const rows = data[k];
      assert.strictEqual(rows[0].id, 'header', 'the header row is drawn first');
      assert.strictEqual(rows[0].cells.length, 10, 'ten columns (Need and Park, #557 part 2)');
      columnsAligned(rows, k); oneLine(rows, k); stationNumbers(rows.slice(1), k);
      // The Need marks and the park are never clipped: the widest Need cell
      // holds all four marks, the longest reference is a SOTA summit.
      for (const r of rows) {
        for (const key of ['st-need', 'st-park']) {
          const c = cellByPrefix(r, 'jp', key);
          assert.ok(c && c.width > 0, `${k}: row "${r.id}" shows no ${key} cell`);
          if (r.id !== 'header') assert.ok(c.sw <= c.cw + PX, `${k}: ${key} on "${r.id}" is cut off (${c.sw}px of content in ${c.cw}px)`);
        }
      }
      // A half-width pane (520) lets Grid, State and Hz step aside; a wide one (900) shows every column.
      const hidden = ['st-grid', 'st-state', 'st-df'].filter(key => cellByPrefix(rows[1], 'jp', key).width === 0);
      if (/-520-/.test(k)) assert.deepStrictEqual(hidden, ['st-grid', 'st-state', 'st-df'], `${k}: Grid, State and Hz step aside at 520`);
      if (/-900-/.test(k)) assert.deepStrictEqual(hidden, [], `${k}: every column shows at 900`);
      // Room to spare (CI's Linux monospace is about 10% wider than Windows'): Country is
      // the one flexible column, so it must keep well over its 4ch floor (about 40px) on
      // every row, the sorted header included, or a wider font pushes Age off the edge.
      for (const r of rows) {
        const country = cellByPrefix(r, 'jp', 'st-country');
        assert.ok(country.width >= 64, `${k}: Country is only ${country.width}px wide on "${r.id}" - too little room left for a wider font`);
      }
      for (const r of rows) {
        for (const c of r.cells) assert.ok(c.left + c.width <= r.box.left + r.box.width + PX, `${k}: cell "${c.cls}" on "${r.id}" runs past the row's right edge`);
      }
    });
  }
  for (const k of keys.filter(k => /-(band|mine)$/.test(k))) {
    test(`${k}: dB/DT/DF/message line up (TX rows too), formatted numbers`, () => {
      decodeColumns(data[k], 'jp', k); decodeNumbers(data[k], 'jp', k);
    });
  }
  // MSK144 pings (#685): T, dB, DF and the message start at the same x on every
  // row (our TX row too), one line each, T one decimal, DF signed whole Hz
  // from 1500, and the marks after the message are never cut off.
  for (const k of keys.filter(k => /-msk(band|mine|decodes)$/.test(k))) {
    const prefix = /^web-/.test(k) ? 'ft8' : 'jp';
    test(`${k}: MSK144 T/dB/DF/message line up, one line, formatted numbers, marks whole`, () => {
      const rows = data[k];
      assert.ok(rows.length >= 5, `${k}: the MSK144 fixtures were rendered`);
      for (const key of ['tp', 'db', 'df', 'msg']) {
        const xs = rows.map(r => ({ id: r.id, c: cellByPrefix(r, prefix, key) }));
        for (const { id, c } of xs) assert.ok(c, `${k}: row "${id}" has no ${prefix}-${key} cell`);
        for (const { id, c } of xs) assert.ok(Math.abs(c.left - xs[0].c.left) <= PX, `${k}: ${prefix}-${key} starts at x=${c.left} on "${id}" but x=${xs[0].c.left} on "${xs[0].id}"`);
      }
      for (const r of rows) {
        assert.ok(!cellByPrefix(r, prefix, 'dt'), `${k}: row "${r.id}" shows a DT cell; a ping has none`);
        const tp = cellByPrefix(r, prefix, 'tp').text, db = cellByPrefix(r, prefix, 'db').text, df = cellByPrefix(r, prefix, 'df').text;
        assert.ok(/^(\d{1,2}\.\d)?$/.test(tp), `${k}: T "${tp}" on "${r.id}" is not one decimal`);
        assert.ok(/^([+-]\d{1,2}|TX)$/.test(db), `${k}: dB "${db}" on "${r.id}" is not a whole signed number`);
        assert.ok(/^[+-]\d{1,3}$/.test(df), `${k}: DF "${df}" on "${r.id}" is not signed whole Hz from 1500`);
        const msg = cellByPrefix(r, prefix, 'msg');
        assert.ok(!/\bms\b/.test(msg.text), `${k}: "${msg.text}" on "${r.id}" says ms; a ping's length is in frames`);
      }
      // One line on the web and in a full-width JTCAT window. In a half-width
      // JTCAT pane the longest message may wrap, as FT8's may (#1200 above).
      if (prefix === 'ft8' || /-900-/.test(k)) oneLine(rows, k);
      const all = rows.find(r => r.id === 'msk-sh-late-all');
      assert.ok(/5 fr/.test(cellByPrefix(all, prefix, 'msg').text) && /Sh/.test(cellByPrefix(all, prefix, 'msg').text) && /late/.test(cellByPrefix(all, prefix, 'msg').text), `${k}: frames, Sh and late marks show`);
      const plain = rows.find(r => r.id === 'msk-plain');
      assert.ok(!/fr|Sh|late/.test(cellByPrefix(plain, prefix, 'msg').text.replace(plain.id, '')), `${k}: a plain ping has no marks`);
    });
  }
  // #1200: the country after a Band Activity decode shows in full whenever the row
  // has room for it ("Republic of the Congo" was cut at a fixed 120 px with half
  // the row empty). It is cut short only when the message needs the room, and the
  // message never wraps to make room for the country.
  for (const k of keys.filter(k => /-band$/.test(k))) {
    test(`${k}: a country is cut short only when the row has no room for it (#1200)`, () => {
      let withCountry = 0;
      for (const r of data[k]) {
        const ent = cellByPrefix(r, 'jp', 'entity');
        if (!ent) continue;
        withCountry++;
        const msg = cellByPrefix(r, 'jp', 'msg');
        const db = cellByPrefix(r, 'jp', 'db');
        const slack = msg.width - msg.textWidth;
        if (ent.sw > ent.cw + PX) {
          assert.ok(slack <= 2, `${k}: country "${ent.text}" on "${r.id}" is cut off (${ent.sw}px in ${ent.cw}px) while the message has ${slack}px to spare`);
        }
        if (msg.height > db.height + PX) {
          assert.ok(ent.width <= PX, `${k}: the message on "${r.id}" wraps while the country "${ent.text}" still takes ${ent.width}px`);
        }
        assert.ok(ent.left + ent.width <= r.box.left + r.box.width + PX, `${k}: country on "${r.id}" runs past the row's right edge`);
      }
      assert.ok(withCountry >= 3, `${k}: the fixtures include rows with a country`);
      if (/-900-/.test(k)) {
        const r = data[k].find(x => x.id === 'long-country');
        const ent = cellByPrefix(r, 'jp', 'entity');
        assert.ok(ent.sw <= ent.cw + PX, `${k}: "Republic of the Congo" is cut off at 900 px (${ent.sw}px in ${ent.cw}px)`);
      }
    });
  }
}

console.log(`\nlayout alignment: ${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
