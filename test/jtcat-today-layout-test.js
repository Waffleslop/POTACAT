#!/usr/bin/env node
'use strict';
// #1421: the TODAY counter and its panel in the JTCAT window, the same as the
// main window's (#1239), shared through renderer/qsos-today-widget.js. Both
// real pages are rendered with their real preloads (test/layout/today-harness.js).
// Needs Electron; CI's layout-tests job runs it with LAYOUT_REQUIRED=1.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { readSrc } = require('./_src');

const ROOT = path.join(__dirname, '..');
const required = process.env.LAYOUT_REQUIRED === '1';
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}
const src = (f) => readSrc(path.join(ROOT, f));

test('one counter, one panel: both windows use the shared widget and neither builds its own', () => {
  for (const f of ['renderer/app.js', 'renderer/jtcat-popout.js']) {
    const s = src(f);
    assert.strictEqual((s.match(/QsosTodayWidget\.create\(/g) || []).length, 1, f);
    assert.ok(!/qtp-(row|chip|total)/.test(s), f + ' builds panel rows itself');
  }
  for (const f of ['renderer/index.html', 'renderer/jtcat-popout.html']) {
    const s = src(f);
    assert.ok(s.indexOf('../lib/qsos-today.js') < s.indexOf('src="qsos-today-widget.js"'), f);
  }
});

test('main sends JTCAT the count wherever the main window gets the worked list, and follows its switch', () => {
  const main = src('main.js');
  assert.strictEqual((main.match(/webContents\.send\('worked-qsos'/g) || []).length, 1, 'only publishWorkedQsos sends the list');
  const pub = main.slice(main.indexOf('function publishWorkedQsos()'), main.indexOf('function loadWorkedQsos()'));
  assert.ok(/send\('worked-qsos'[\s\S]*sendJtcatToday\(\);/.test(pub));
  assert.ok(/settings\.showQsosToday !== false/.test(pub) && /QsosToday\.countWorked\(workedQsos, day\)/.test(pub));
  assert.ok(/setTimeout\(sendJtcatToday, QsosToday\.msUntilUtcMidnight\(now\) \+ 1000\)/.test(pub), 'starts over at 0000z');
  assert.ok(/'showQsosToday' in newSettings\) setImmediate\(sendJtcatToday\)/.test(main), 'the switch acts at once');
  const load = main.slice(main.indexOf("jtcatPopoutWin.webContents.on('did-finish-load'"));
  assert.ok(load.slice(0, 600).includes('sendJtcatToday();'), 'a window just opened gets it');
});

let electronPath = null;
try { electronPath = require('electron'); } catch { electronPath = null; }
let d = null, skip = '';
if (!electronPath || typeof electronPath !== 'string' || !fs.existsSync(electronPath)) skip = 'Electron binary not installed';
else {
  const env = { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  const res = spawnSync(electronPath, [path.join(__dirname, 'layout', 'today-harness.js'), '--no-sandbox'], { cwd: ROOT, encoding: 'utf8', timeout: 120000, env, maxBuffer: 1 << 26 });
  const lines = String(res.stdout || '').split(/\r?\n/);
  const line = lines.find((l) => l.startsWith('TODAY_JSON:'));
  if (line) d = JSON.parse(line.slice('TODAY_JSON:'.length));
  else skip = (lines.find((l) => l.startsWith('TODAY_ERROR:')) || ('no result; exit ' + res.status + ' ' + String(res.stderr || '').slice(-400))).trim();
}
if (!d) {
  console.log((required ? 'FAIL' : 'SKIP') + ': not rendered: ' + skip);
  process.exit(required || failed ? 1 : 0);
}

test('hidden until main says so', () => assert.strictEqual(d.before.today.shown, false));

test('left of the clock at 1400 and 1100 px, in a slot that never changes width: 1, 42, 142, 999+', () => {
  for (const width of [1400, 1100]) {
    const at = [1, 42, 142, 1000].map((n) => d.jtcat[`${width}-${n}`]);
    assert.deepStrictEqual(at.map((m) => m.text), ['1', '42', '142', '999+']);
    for (const m of at) {
      assert.strictEqual(m.inner, width);
      assert.ok(m.today.shown && m.over <= 0, `${width}: shown ${m.today.shown}, ${m.over} px too wide`);
      const gap = m.clock.left - m.today.right;
      assert.ok(gap >= 0 && gap <= 20, `${width}: ${gap} px from the clock`);
      assert.ok(Math.abs(m.today.left - at[0].today.left) < 1 && Math.abs(m.clock.left - at[0].clock.left) < 1, `${width}: the bar moved`);
      assert.strictEqual(m.barH, d.before.barH, 'the bar grew');
    }
  }
});

test('at every width TODAY shows exactly when it fits; the frequency and clock stay; wider brings it back', () => {
  for (const [key, m] of Object.entries(d.jtcat)) {
    assert.strictEqual(m.inner, Number(key.split('-')[0]));
    assert.strictEqual(m.today.shown, m.need <= m.inner, `${key}: shown ${m.today.shown}, needs ${m.need} px`);
    assert.ok(m.freq.shown && m.clock.shown, key);
  }
  assert.strictEqual(d.jtcat['760-42'].today.shown, false, 'the full bar was rendered');
  assert.ok(d.backWide.today.shown);
});

test('TODAY gives way before the WebSDR chip is squeezed', () => {
  const at = Object.values(d.chip);
  assert.ok(at.some((c) => c.today > 0) && at.some((c) => c.today === 0), 'both cases were rendered: ' + JSON.stringify(d.chip));
  for (const c of at) if (c.today > 0) assert.strictEqual(c.chip, d.chip[1400].chip, JSON.stringify(d.chip));
});

test('one more contact flashes it; the switch off hides it', () => {
  assert.strictEqual(d.flash, true);
  assert.strictEqual(d.off.today.shown, false);
});

for (const [name, p] of [['JTCAT', d.panel], ['main window', d.mainPanel]]) {
  test(`${name}: a click opens the panel, in the window and on top, with the last four contacts`, () => {
    assert.strictEqual(p.inner, 1400, 'the window has the size the test set');
    assert.ok(p.shown && p.left >= 0 && p.right <= p.inner && p.onTop, JSON.stringify(p));
    assert.strictEqual(p.rows, 4);
    assert.strictEqual(p.total, '42');
    assert.strictEqual(p.expanded, 'true');
  });
}

test('its Logbook link opens today from both windows and closes the panel', () => {
  assert.deepStrictEqual(d.opened, [{ from: d.day, to: d.day }, { from: d.day, to: d.day }]);
  assert.strictEqual(d.afterLink, true);
});

test('#1453: ALC shows only for a radio that reports it; another radio starts from the dash', () => {
  assert.strictEqual(d.alcBefore.alc, 0);
  assert.ok(d.alcDash.alc > 0 && d.alcDash.alcText === '\u2014', JSON.stringify(d.alcDash));
  assert.strictEqual(d.audioRow[1440].alcText, '20%');
  assert.strictEqual(d.alcSameRadio.alcText, '20%', 'a power change is not another radio');
  assert.ok(d.alcOtherRadio.alc > 0 && d.alcOtherRadio.alcText === '\u2014', JSON.stringify(d.alcOtherRadio));
});

test('#1453: with every meter on, no slider is under 100 px and nothing runs off the side, 760 to 1920 px', () => {
  for (const [width, r] of Object.entries(d.audioRow)) {
    assert.ok(Math.min(...r.sliders) >= 100, `${width}: ${r.sliders}`);
    assert.ok(r.over <= 0 && r.h <= 80, `${width}: ${JSON.stringify(r)}`);
  }
});

test('the main window still counts 42 from the worked list', () => assert.deepStrictEqual(d.main, { text: '42', hidden: false }));

function luminance(rgb) {
  const [r, g, b] = rgb.match(/[\d.]+/g).map(Number).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
test('the number reads against the bar in all six themes (4.5 to 1 or better)', () => {
  assert.strictEqual(Object.keys(d.themes).length, 6);
  for (const [id, c] of Object.entries(d.themes)) {
    const [a, b] = [luminance(c.text), luminance(c.bar)].sort((x, y) => y - x);
    const ratio = (a + 0.05) / (b + 0.05);
    assert.ok(ratio >= 4.5, `${id}: ${ratio.toFixed(1)}`);
  }
});

console.log(`\nTODAY in the JTCAT window: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
