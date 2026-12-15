'use strict';
// #685 MSK144 in the JTCAT window and ECHOCAT Web: the mode entry, the
// settings strip, the ping cells, the channels the window listens on, Hunt /
// Run / mode hop out of the way, the fixed 1500 Hz, and the web's log mode
// and dB report. The rendered layout of the rows is test/layout-alignment-test.js.
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const DecodeRow = require('../lib/decode-row');

const ROOT = path.join(__dirname, '..');
const popHtml = readSrc(path.join(ROOT, 'renderer', 'jtcat-popout.html'));
const pop = readSrc(path.join(ROOT, 'renderer', 'jtcat-popout.js'));
const preload = readSrc(path.join(ROOT, 'preload-jtcat-popout.js'));
const webHtml = readSrc(path.join(ROOT, 'renderer', 'remote.html'));
const web = readSrc(path.join(ROOT, 'renderer', 'remote.js'));
const webCss = readSrc(path.join(ROOT, 'renderer', 'remote.css'));

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failures.push(name); console.log('  FAIL ' + name + '\n       ' + e.message); }
}
const EMOJI = /[\u{1F300}-\u{1FAFF}☀-➿]/u;

// --- the row cells (lib/decode-row.js) ---
test('a ping row: T one decimal, dB whole, DF signed from 1500, no DT', () => {
  const html = DecodeRow.popoutRowInner({ mode: 'MSK144', tPing: 7.44, db: 3.4, dt: 0, df: 1488, text: 'CQ K1ABC FN42' }, {});
  assert.ok(html.includes('<span class="jp-tp">7.4</span><span class="jp-db">+3</span><span class="jp-df">-12</span>'), html);
  assert.ok(!/jp-dt/.test(html), 'no DT cell for a ping');
  assert.strictEqual(DecodeRow.formatMskDf(1500), '+0');
  assert.strictEqual(DecodeRow.formatMskDf(1700.4), '+200');
  assert.strictEqual(DecodeRow.formatT(0.04), '0.0');
  assert.strictEqual(DecodeRow.formatT(null), '');
});
test('a ping is known by mode or by its ping time; an FT8 decode is unchanged', () => {
  assert.ok(DecodeRow.isMsk({ tPing: 1.2 }) && DecodeRow.isMsk({ mode: 'MSK144' }));
  assert.ok(!DecodeRow.isMsk({ db: -3, dt: 0.1, df: 1200 }));
  assert.ok(DecodeRow.numberCells({ db: -3, dt: 0.1, df: 1200 }, 'jp').includes('jp-dt'));
});
test('marks: frames only when averaged (in frames, never ms), Sh, late; each explains itself', () => {
  const none = DecodeRow.mskTagsHtml({ mode: 'MSK144', frames: 2, averaged: false });
  assert.strictEqual(none, '');
  const all = DecodeRow.mskTagsHtml({ mode: 'MSK144', frames: 5, averaged: true, sh: true, late: true }, 'jp');
  assert.ok(/>5 fr</.test(all) && />Sh</.test(all) && />late</.test(all), all);
  assert.ok(!/\bms\b/.test(all), 'frames, never ms');
  assert.strictEqual((all.match(/title="/g) || []).length, 3, 'every mark has a tooltip');
  assert.ok(DecodeRow.webRowInner({ mode: 'MSK144', tPing: 1, db: 1, df: 1500, sh: true, text: '<A B> R+03' }).includes('ft8-msk-sh'));
  assert.ok(DecodeRow.webRowInner({ mode: 'MSK144', text: '<K1ABC W9XYZ> RRR' }).includes('&lt;K1ABC W9XYZ&gt; RRR'), 'Sh calls are escaped');
});
test('our MSK144 transmission in the list: T empty, TX, +0', () => {
  assert.strictEqual(DecodeRow.mskTxRowInner('CQ K1ABC FN42', 'jp'),
    '<span class="jp-tp"></span><span class="jp-db">TX</span><span class="jp-df">+0</span><span class="jp-msg">CQ K1ABC FN42</span>');
});

// --- JTCAT window ---
test('the mode picker lists "MSK144 (Beta)" with a Beta title, always', () => {
  const m = /<option value="MSK144"([^>]*)>([^<]*)<\/option>/.exec(popHtml);
  assert.ok(m, 'MSK144 in #jp-mode');
  assert.strictEqual(m[2], 'MSK144 (Beta)');
  assert.ok(/title="[^"]*Beta\.?"/.test(m[1]) && !/\bhidden\b/.test(m[1]) && /data-beta/.test(m[1]));
  assert.ok(/<option class="jp-band-opt" value="4m" data-band="4m"/.test(popHtml), '4 m, for Region 1');
});
test('the window loads the dial table and the ping list before its own script', () => {
  const i = (s) => popHtml.indexOf(s);
  assert.ok(i('../lib/msk144-dials.js') > 0 && i('../lib/msk144-pings.js') > 0);
  assert.ok(i('../lib/msk144-pings.js') < i('src="jtcat-popout.js"') && i('../lib/msk144-dials.js') < i('src="jtcat-popout.js"'));
});
test('the preload carries the three MSK144 channels', () => {
  assert.ok(/jtcatMsk144Options: \(opts\) => ipcRenderer\.send\('jtcat-msk144-options', opts\)/.test(preload));
  assert.ok(/onJtcatMsk144State: \(cb\) => ipcRenderer\.on\('jtcat-msk144-state'/.test(preload));
  assert.ok(/onJtcatMsk144Ping: \(cb\) => ipcRenderer\.on\('jtcat-msk144-ping'/.test(preload));
  assert.ok(/window\.api\.onJtcatMsk144State\(mskOnState\)/.test(pop) && /window\.api\.onJtcatMsk144Ping\(mskOnPing\)/.test(pop));
});
test('the strip: period 15/30 with Auto, region, Sh, Tx until 73, the decoder behind a disclosure', () => {
  for (const id of ['jp-msk', 'jp-msk-tr', 'jp-msk-tr-auto', 'jp-msk-region', 'jp-msk-sh', 'jp-msk-tx73', 'jp-msk-decoder-btn', 'jp-msk-decoder', 'jp-msk-depth', 'jp-msk-ntol', 'jp-msk-status', 'jp-msk-count', 'jp-msk-note']) {
    assert.ok(popHtml.includes('id="' + id + '"'), id);
  }
  assert.ok(/<div id="jp-msk" class="jp-msk" hidden>/.test(popHtml), 'hidden until MSK144');
  assert.ok(/data-tr="15"[^>]*>15 s</.test(popHtml) && /data-tr="30"[^>]*>30 s</.test(popHtml));
  assert.ok(/id="jp-msk-sh"[^>]*hidden/.test(popHtml), 'Sh shows only where it is offered');
  assert.ok(/id="jp-msk-tx73"[^>]*aria-pressed="false"[^>]*title="[^"]*at most ten times[^"]*"/.test(popHtml), 'Tx until 73 off, says ten');
  assert.ok(/data-depth="3"[^>]*>Deep</.test(popHtml) && /data-ntol="200"[^>]*>200 Hz</.test(popHtml));
  assert.ok(/mskSt = \{ trSec: 15, trSetting: 'auto', region: '', regionSetting: 'auto', sh: false, shOffered: false,\s*txUntil73: false, depth: 3, ntol: 200/.test(pop), 'defaults: Auto, Sh off, Tx until 73 off, Deep, 200 Hz');
  assert.ok(/mskShBtn\.hidden = !mskSt\.shOffered/.test(pop));
  assert.ok(/window\.api\.jtcatMsk144Options\(opts\)/.test(pop));
});
test('the Beta note: once per session, plain words, power and the 300-2700 Hz filter, no emoji', () => {
  const note = /<div id="jp-msk-note"[\s\S]*?<\/div>/.exec(popHtml)[0];
  assert.ok(/Beta/.test(note) && /300 to 2700 Hz/.test(note) && /power/.test(note));
  assert.ok(!EMOJI.test(note) && !/warning|danger|!/i.test(note.replace(/<!--[\s\S]*?-->/g, '')), 'nothing alarming');
  assert.ok(/sessionStorage\.getItem\(MSK_NOTE_KEY\)/.test(pop));
});
test('Hunt, Run, mode hop, Hound and multi-slice are out of the way in MSK144', () => {
  const css = /body\.jp-msk144 \.jp-hunt-box[\s\S]*?\{ display: none !important; \}/.exec(popHtml);
  assert.ok(css, 'one hide rule');
  for (const sel of ['.jp-hunt-box', '#jp-full-auto-cq', '#jp-hound-chip', '#jp-multi-btn', '#jp-mode-hop', '#jp-hunt-cq-fallback']) assert.ok(css[0].includes(sel), sel);
  assert.ok(/document\.body\.classList\.toggle\('jp-msk144', !!on\)/.test(pop));
  assert.ok(!/body\.jp-msk144 #jp-(cq|halt-tx|enable-tx)\b/.test(popHtml), 'CQ, Halt and TX stay');
});
test('MSK144 is fixed at 1500 Hz: the waterfall, the TX label and a ping click move nothing', () => {
  assert.ok(/jpWaterfall\.addEventListener\('click', function\(e\) \{\n\s*\/\/[^\n]*\n\s*if \(isMskMode\(\)\) \{ mskFixedFreqNotice\(\); return; \}/.test(pop));
  assert.ok(/txFreqLabel\.addEventListener\('click', function\(\) \{\n\s*if \(isMskMode\(\)\) \{ mskFixedFreqNotice\(\); return; \}/.test(pop));
  assert.ok(/if \(isMskMode\(\) && !action\) return;/.test(pop));
});
test('the period batch and the live pings both go through the ping list, the cycle shows 15 s or 30 s', () => {
  assert.ok(/if \(data && data\.mode === 'MSK144'\) \{ mskOnBatch\(data\); return; \}/.test(pop));
  assert.ok(/Msk144Pings\.addPing\(mskPings, msg\)/.test(pop) && /Msk144Pings\.applyBatch\(mskPings, data\)/.test(pop));
  assert.ok(/if \(data\.mode === 'MSK144'\) \{ mskOnCycle\(data\); return; \}/.test(pop));
  assert.ok(/mode === 'MSK144' \? mskSt\.trSec :/.test(pop), 'countdown on the MSK144 period');
  assert.ok(/mode === 'MSK144' \? mskSt\.trSec \* 1000 :/.test(pop), 'row times on the MSK144 period');
});
test('MSK144 band choices come from lib/msk144-dials.js, only the bands the region lists', () => {
  assert.ok(/if \(m === 'MSK144'\) return mskBandTable\(\);/.test(pop));
  assert.ok(/Msk144Dials\.dialsFor\(mskRegion\(\)\)/.test(pop));
  assert.ok(/if \(!khz && \(pk\.mode === 'MSK144' \|\| band === '4m'\)\) return;/.test(pop));
});
test('a new ping glows with a colour fade only (nothing moves)', () => {
  const kf = /@keyframes jp-ping-glow \{([\s\S]*?)\n    \}/.exec(popHtml);
  assert.ok(kf && /background-color/.test(kf[1]) && !/transform|translate|scale|opacity/.test(kf[1]));
});
test('MSK144 styles use theme variables, never a hard-coded colour of their own', () => {
  const block = /\/\* MSK144 \(#685\): the settings strip[\s\S]*?\.jp-pk-mode\.on \.jp-pk-beta \{[^}]*\}/.exec(popHtml)[0];
  const bare = block.replace(/\/\*[\s\S]*?\*\//g, '').replace(/var\(--[\w-]+(, #[0-9a-f]{3,6})?\)/gi, '').match(/#[0-9a-f]{3,6}\b/gi);
  assert.strictEqual(bare, null, 'bare colours: ' + bare);
  const wb = /\/\* MSK144 \(#685\): a ping row[\s\S]*?#ft8-msk-status\[hidden\] \{[^}]*\}/.exec(webCss)[0];
  assert.strictEqual(wb.replace(/\/\*[\s\S]*?\*\//g, '').replace(/var\(--[\w-]+\)/g, '').match(/#[0-9a-f]{3,6}\b/gi), null);
  assert.ok(!/yellow|#ff[cd]/i.test(block + wb), 'never yellow');
});
test('no emoji in any MSK144 text of the window', () => {
  const strip = /<div id="jp-msk" class="jp-msk" hidden>[\s\S]*?<!-- Band and mode picker/.exec(popHtml)[0];
  assert.ok(!EMOJI.test(strip));
  const js = /\/\/ =+ MSK144 \(#685, meteor scatter\)[\s\S]*?\/\/ =+ end MSK144/.exec(pop)[0];
  assert.ok(!EMOJI.test(js));
});

// --- ECHOCAT Web ---
test('ECHOCAT Web: the mode entry, the dial and ping modules inlined, the status line', () => {
  assert.ok(/<option value="MSK144"[^>]*>MSK144 \(Beta\)<\/option>/.test(webHtml));
  assert.ok(/<!-- msk144-dials-js -->/.test(webHtml) && /<!-- msk144-pings-js -->/.test(webHtml));
  assert.ok(webHtml.indexOf('<!-- decode-row-js -->') < webHtml.indexOf('<!-- msk144-pings-js -->'));
  assert.ok(/id="ft8-msk-status"/.test(webHtml));
  assert.ok(/<option value="4m" hidden>4m<\/option>/.test(webHtml));
});
test('ECHOCAT Web: live pings and the period batch, never doubled; the cycle on the MSK144 period', () => {
  assert.ok(/case 'jtcat-msk144-ping':\n\s*ft8MskOnPing\(msg\);/.test(web));
  assert.ok(/case 'jtcat-msk144-state':\n\s*ft8MskOnState\(msg\);/.test(web));
  assert.ok(/if \(data && data\.mode === 'MSK144'\) \{ ft8MskOnBatch\(data\); return; \}/.test(web));
  assert.ok(/ft8Mode === 'MSK144' \? ft8MskSt\.trSec :/.test(web));
  assert.ok(/Msk144Dials\.dialsFor\(ft8MskSt\.region \|\| 'R2'\)/.test(web));
  assert.ok(/if \(ft8Mode === 'MSK144'\) \{ ft8MskHint\(/.test(web), 'a waterfall tap moves nothing');
});
test('ECHOCAT Web: MSK144 in the log mode lists, reported in dB', () => {
  assert.ok(/LOG_MODE_OPTIONS = \[[^\]]*'MSK144'/.test(web));
  for (const id of ['log-mode', 'lt-mode', 'ql-mode']) {
    const sel = new RegExp('<select id="' + id + '"[^>]*>[\\s\\S]*?</select>').exec(webHtml)[0];
    assert.ok(/<option value="MSK144">MSK144<\/option>/.test(sel), id);
  }
  const fn = /function defaultRst\(mode\) \{[\s\S]*?\n  \}/.exec(web)[0];
  const defaultRst = new Function('return ' + fn)();
  assert.strictEqual(defaultRst('MSK144'), '-00');
  assert.strictEqual(defaultRst('FT8'), '599');
  assert.strictEqual(defaultRst('SSB'), '59');
});

console.log(`\nmsk144-ui: ${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
